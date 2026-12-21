#!/usr/bin/env node
/**
 * Replay the TLC counterexamples against processReview in src/queue/reviewWorker.js.
 * GitHub and OpenAI stay mocked. The worker's own recheck/post order is real.
 */
const Module = require("module");
const path = require("path");

const fs = require("fs");
const repoRoot = path.resolve(__dirname, "../../../..");
const workerSourcePath = path.join(repoRoot, "src/queue/reviewWorker.js");

let currentHead = "sha-old";
let pullRequestImpl = async () => ({ headSha: currentHead });
const posts = [];

const originalLoad = Module._load;
Module._load = function patchedLoad(request) {
    if (request === "bullmq") {
        return { Worker: function Worker() { return { on() {} }; } };
    }
    if (request === "./redisConnection" || request.endsWith("/queue/redisConnection")) {
        return { connection: { host: "localhost", port: 6379 } };
    }
    if (request === "../services/services" || request.endsWith("/services/services")) {
        return {
            getPRFiles: async () => [{ filename: "good.js", patch: "+ok", additions: 1 }],
            getPullRequest: async (...args) => pullRequestImpl(...args),
            postPRComment: async (_owner, _repo, _pr, body) => {
                posts.push({ body, headAtPost: currentHead });
            },
            findExistingReviewComment: async () => null,
        };
    }
    if (request === "../services/diffParser" || request.endsWith("/services/diffParser")) {
        return { analyzeDiff: () => ({}) };
    }
    if (request === "../services/aiReviewer" || request.endsWith("/services/aiReviewer")) {
        return class AIReviewer {
            shouldReviewFile() { return true; }
            async reviewCode(file) {
                return { filename: file.filename, severity: "high", reviewedHead: currentHead };
            }
        };
    }
    if (request === "../utils/commentFormatter" || request.endsWith("/utils/commentFormatter")) {
        return {
            formatReviewsAsMarkdown: (reviews) => {
                const sha = reviews[0] && reviews[0].reviewedHead ? reviews[0].reviewedHead : currentHead;
                return `review for ${sha}`;
            },
            parsePreviousFindings: () => ({}),
        };
    }
    if (request === "../utils/logger" || request.endsWith("/utils/logger")) {
        return { info() {}, warn() {}, error() {} };
    }
    return originalLoad.apply(this, arguments);
};

function loadWorker() {
    const workerPath = path.join(repoRoot, "src/queue/reviewWorker");
    delete require.cache[workerPath];
    return require(workerPath);
}

async function replayPostAfterHeadMoved() {
    currentHead = "sha-old";
    posts.length = 0;
    let calls = 0;
    pullRequestImpl = async () => {
        calls += 1;
        const sha = currentHead;
        if (calls === 2) {
            // Recheck still observes sha-old, then the PR head moves before postPRComment.
            currentHead = "sha-new";
        }
        return { headSha: sha };
    };

    const worker = loadWorker();
    await worker.processReview({
        id: "replay-1",
        data: { owner: "me", repo: "project", prNumber: 2 },
    });

    const result = {
        path: "PostOnlyCurrentHead",
        getPullRequestCalls: calls,
        posts,
        postedStaleReviewOnNewHead: posts.some((post) => post.body === "review for sha-old" && post.headAtPost === "sha-new"),
    };
    console.log(JSON.stringify(result, null, 2));
    return result.postedStaleReviewOnNewHead;
}

async function replayOverlappingOverwrite() {
    currentHead = "sha-old";
    posts.length = 0;
    let recheckCount = 0;
    let releaseOldRecheck;
    const oldRecheckGate = new Promise((resolve) => { releaseOldRecheck = resolve; });
    let oldReachedRecheck;
    const oldAtRecheck = new Promise((resolve) => { oldReachedRecheck = resolve; });

    pullRequestImpl = async () => {
        recheckCount += 1;
        if (recheckCount === 2) {
            oldReachedRecheck();
            await oldRecheckGate;
            return { headSha: "sha-old" };
        }
        return { headSha: currentHead };
    };

    const worker = loadWorker();
    const serialized = fs.readFileSync(workerSourcePath, "utf8").includes("withPrReviewLock");
    const oldJob = worker.processReview({
        id: "old",
        data: { owner: "me", repo: "project", prNumber: 2 },
    });

    await oldAtRecheck;
    currentHead = "sha-new";
    const newJob = worker.processReview({
        id: "new",
        data: { owner: "me", repo: "project", prNumber: 2 },
    });
    if (serialized) {
        // A per-PR lock makes awaiting the second job deadlock while the first
        // job is paused in recheck. Release the first job, then wait for both.
        releaseOldRecheck();
        await Promise.all([oldJob, newJob]);
    } else {
        await newJob;
        releaseOldRecheck();
        await oldJob;
    }

    const result = {
        path: "NoOlderOverwrite",
        posts,
        olderPostedLast: posts.length >= 2
            && posts[posts.length - 1].body === "review for sha-old"
            && posts.some((post) => post.body === "review for sha-new"),
    };
    console.log(JSON.stringify(result, null, 2));
    return result.olderPostedLast;
}

(async () => {
    const stalePost = await replayPostAfterHeadMoved();
    if (!stalePost) {
        console.error("REPLAY_FINDING: processReview posted without reproducing the current-head path; the recheck may be missing or the model is stale");
        process.exit(1);
    }
    const olderOverwrite = await Promise.race([
        replayOverlappingOverwrite(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("overlapping replay timed out; recheck pause never happened")), 2000)),
    ]);
    if (!olderOverwrite) {
        const serialized = fs.readFileSync(workerSourcePath, "utf8").includes("withPrReviewLock");
        if (serialized) {
            console.error("REPLAY_MISS: overlapping jobs are serialized by withPrReviewLock; update the stale-review model before treating NoOlderOverwrite as still reproducible");
        } else {
            console.error("REPLAY_MISS: the older-overwrite path did not reproduce on processReview");
        }
        process.exit(1);
    }
    console.log("REPLAY_OK: both counterexamples reproduced on processReview");
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
