const { Worker } = require("bullmq");
const { connection } = require("./redisConnection");
const logger = require("../utils/logger");

const services = require("../services/services");
const diffParser = require("../services/diffParser");
const AIReviewer = require("../services/aiReviewer");

const aiReviewer = new AIReviewer();
const {
    formatReviewsAsMarkdown,
    parsePreviousFindings,
    parseReviewedHeadSha,
    withReviewedHeadSha,
} = require("../utils/commentFormatter");
const MAX_COMMENT_LENGTH = 60000;
const NO_ISSUES_COMMENT = "## 🤖 AI Code Review\n\nNo issues found in the latest review.";
const prReviewLocks = new Map();

function validateJobData(data) {
    if (
        !data ||
        typeof data.owner !== "string" || !data.owner.trim() ||
        typeof data.repo !== "string" || !data.repo.trim() ||
        !Number.isInteger(data.prNumber) || data.prNumber < 1
    ) {
        throw new Error("Invalid review job data: owner, repo, and a positive integer prNumber are required.");
    }
}

function buildStillOpenReview(filename, findings, summary) {
    return {
        filename,
        severity: "none",
        summary: summary || "Review could not be generated for this file.",
        suggestions: [],
        securityFlags: [],
        approved: false,
        isReReview: true,
        fixedFindings: [],
        stillOpenFindings: findings,
    };
}

function buildFixedReview(filename, findings, summary) {
    return {
        filename,
        severity: "none",
        summary: summary || "This file is no longer in the pull request.",
        suggestions: [],
        securityFlags: [],
        approved: true,
        isReReview: true,
        fixedFindings: findings.map((finding) => ({ ...finding, status: "fixed" })),
        stillOpenFindings: [],
    };
}

function getPreviousFindingsForFile(previousFindingsByFile, file) {
    if (!file) {
        return [];
    }

    if (Array.isArray(previousFindingsByFile[file.filename]) && previousFindingsByFile[file.filename].length > 0) {
        return previousFindingsByFile[file.filename];
    }

    if (
        typeof file.previousFilename === "string" &&
        Array.isArray(previousFindingsByFile[file.previousFilename]) &&
        previousFindingsByFile[file.previousFilename].length > 0
    ) {
        return previousFindingsByFile[file.previousFilename];
    }

    return [];
}

function fileHasPreviousFindings(previousFindingsByFile, file) {
    return getPreviousFindingsForFile(previousFindingsByFile, file).length > 0;
}

function commentSnapshotChanged(previousComment, latestComment) {
    // A deleted comment should be recreated instead of dropping the review.
    if (!latestComment) {
        return false;
    }
    if (!previousComment) {
        return true;
    }
    if (previousComment.id !== latestComment.id) {
        return true;
    }
    if (previousComment.updated_at && latestComment.updated_at && previousComment.updated_at !== latestComment.updated_at) {
        return true;
    }
    return previousComment.body !== latestComment.body;
}

function markReviewedFilenames(reviewedFilenames, file) {
    if (!file) {
        return;
    }
    if (typeof file.filename === "string") {
        reviewedFilenames.add(file.filename);
    }
    if (typeof file.previousFilename === "string") {
        reviewedFilenames.add(file.previousFilename);
    }
}

function limitCommentLength(commentBody) {
    if (commentBody.length <= MAX_COMMENT_LENGTH) {
        return commentBody;
    }

    const notice = "\n\n---\n⚠️ Review truncated because it exceeded the GitHub comment size limit.";
    return commentBody.slice(0, MAX_COMMENT_LENGTH - notice.length) + notice;
}

async function withPrReviewLock(owner, repo, prNumber, work) {
    const key = `${owner}/${repo}#${prNumber}`;
    const previous = prReviewLocks.get(key) || Promise.resolve();
    let unlock;
    const gate = new Promise((resolve) => {
        unlock = resolve;
    });
    const chained = previous.then(() => gate);
    prReviewLocks.set(key, chained);

    await previous;
    try {
        return await work();
    } finally {
        unlock();
        if (prReviewLocks.get(key) === chained) {
            prReviewLocks.delete(key);
        }
    }
}

async function processReview(job) {
    validateJobData(job && job.data);
    const { owner, repo, prNumber } = job.data;

    return withPrReviewLock(owner, repo, prNumber, async () => {
        logger.info("Processing review job", { jobId: job.id, owner, repo, prNumber });

        const pullRequest = await services.getPullRequest(owner, repo, prNumber);
        const reviewedHeadSha = pullRequest && pullRequest.headSha;
        const existingComment = await services.findExistingReviewComment(owner, repo, prNumber);
        const previousFindingsByFile = parsePreviousFindings(existingComment && existingComment.body);

        // Phase 1: Fetch and filter files.
        const files = await services.getPRFiles(owner, repo, prNumber);

        if (!Array.isArray(files)) {
            throw new Error("GitHub returned an invalid PR files response.");
        }

        const validFiles = files.filter(file => (
            file &&
            typeof file.filename === "string" && file.filename.trim() &&
            typeof file.patch === "string" && file.patch.length > 0
        ));
        const filesToReview = validFiles.filter(file => (
            aiReviewer.shouldReviewFile(file) || fileHasPreviousFindings(previousFindingsByFile, file)
        ));

        logger.info("Files selected for review", {
            jobId: job.id,
            pr: prNumber,
            repo,
            total: files.length,
            toReview: filesToReview.length,
            skippedInvalid: files.length - validFiles.length,
        });

        let commentBody = "";
        const reviews = [];
        let failedCount = 0;

        if (filesToReview.length === 0) {
            logger.info("No files eligible for review", { jobId: job.id, pr: prNumber, repo });
        } else {
            // Phase 2: Analyze and review each file in parallel.
            const reviewPromises = filesToReview.map(async (file) => {
                const analysis = diffParser.analyzeDiff(file.patch, file.filename);
                const previousFindings = getPreviousFindingsForFile(previousFindingsByFile, file);
                return aiReviewer.reviewCode(file, analysis, previousFindings);
            });

            const results = await Promise.allSettled(reviewPromises);

            results.forEach((result, index) => {
                const file = filesToReview[index];
                const previousFindings = getPreviousFindingsForFile(previousFindingsByFile, file);

                if (result.status === "fulfilled" && result.value && !result.value.reviewFailed) {
                    reviews.push(result.value);
                    return;
                }

                failedCount += 1;
                if (previousFindings.length > 0) {
                    reviews.push(buildStillOpenReview(file.filename, previousFindings));
                }
            });

            logger.info("Reviews completed", {
                jobId: job.id,
                total: filesToReview.length,
                succeeded: filesToReview.length - failedCount,
                failed: failedCount,
            });
        }

        const reviewedFilenames = new Set();
        filesToReview.forEach((file) => markReviewedFilenames(reviewedFilenames, file));
        const currentPrFilenames = new Set();
        files.forEach((file) => markReviewedFilenames(currentPrFilenames, file));

        Object.entries(previousFindingsByFile).forEach(([filename, findings]) => {
            if (reviewedFilenames.has(filename) || !Array.isArray(findings) || findings.length === 0) {
                return;
            }

            if (!currentPrFilenames.has(filename)) {
                reviews.push(buildFixedReview(filename, findings));
                return;
            }

            reviews.push(buildStillOpenReview(
                filename,
                findings,
                "This file was not re-reviewed; previous findings remain open.",
            ));
        });

        if (reviews.length > 0 || failedCount > 0) {
            // Phase 3: Format and post PR comment if issues found.
            commentBody = formatReviewsAsMarkdown(reviews, { headSha: reviewedHeadSha });

            if (failedCount > 0) {
                const failureNotice = `⚠️ **${failedCount} file(s) could not be reviewed** due to processing errors.`;
                commentBody = commentBody
                    ? `${commentBody}\n\n---\n${failureNotice}`
                    : withReviewedHeadSha(`## 🤖 AI Code Review\n\n${failureNotice}`, reviewedHeadSha);
            }
        }

        if (!commentBody) {
            if (!existingComment) {
                logger.info("No issues found; PR comment not posted", { jobId: job.id, pr: prNumber, repo });
                return;
            }

            commentBody = withReviewedHeadSha(NO_ISSUES_COMMENT, reviewedHeadSha);
            logger.info("No issues found; updating existing review comment", { jobId: job.id, pr: prNumber, repo });
        }

        if (reviewedHeadSha) {
            const latestPullRequest = await services.getPullRequest(owner, repo, prNumber);
            if (!latestPullRequest || latestPullRequest.headSha !== reviewedHeadSha) {
                logger.info("Skipping stale review comment", {
                    jobId: job.id,
                    pr: prNumber,
                    repo,
                    reviewedHeadSha,
                    currentHeadSha: latestPullRequest && latestPullRequest.headSha,
                });
                return;
            }
        }

        const latestComment = await services.findExistingReviewComment(owner, repo, prNumber);
        if (commentSnapshotChanged(existingComment, latestComment)) {
            const latestHeadSha = parseReviewedHeadSha(latestComment && latestComment.body);
            const headNow = await services.getPullRequest(owner, repo, prNumber);
            const currentHeadSha = headNow && headNow.headSha;
            const canReplaceOlderComment = Boolean(
                reviewedHeadSha &&
                currentHeadSha === reviewedHeadSha &&
                latestHeadSha &&
                latestHeadSha !== currentHeadSha
            );

            if (!canReplaceOlderComment) {
                logger.info("Skipping review comment overwrite because a newer review was posted", {
                    jobId: job.id,
                    pr: prNumber,
                    repo,
                    latestHeadSha,
                    reviewedHeadSha,
                    currentHeadSha,
                });
                return;
            }
        }

        await services.postPRComment(owner, repo, prNumber, limitCommentLength(commentBody));
        logger.info("PR comment posted successfully", { jobId: job.id, pr: prNumber, repo });
    });
}

const worker = new Worker("pr-review", processReview, {
    connection,
    concurrency: 2,
    limiter: {
        max: 100,
        duration: 60000,
    },
});

worker.on("completed", (job) => {
    logger.info("Review job completed", { jobId: job.id, pr: job.data.prNumber });
});

worker.on("failed", (job, error) => {
    logger.error("Review job failed", {
        jobId: job.id,
        pr: job.data.prNumber,
        attempt: job.attemptsMade,
        error: error.message,
    });
});

module.exports = worker;
module.exports.processReview = processReview;
