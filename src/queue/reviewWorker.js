const { Worker } = require("bullmq");
const { config } = require("../config");
const logger = require("../utils/logger");

const services = require("../services/services");
const diffParser = require("../services/diffParser");
const aiReviewer = require("../services/aiReviewer");
const { formatReviewsAsMarkdown } = require("../utils/commentFormatter");
const MAX_COMMENT_LENGTH = 60000;
const NO_ISSUES_COMMENT = "## 🤖 AI Code Review\n\nNo issues found in the latest review.";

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

/**
 * @param {import("../types").PRFile} file
 * @returns {file is import("../types").PRFile & {patch: string}}
 */
function isReviewableFile(file) {
    return Boolean(
        file &&
        typeof file.filename === "string" && file.filename.trim() &&
        typeof file.patch === "string" && file.patch.length > 0
    );
}

function limitCommentLength(commentBody) {
    if (commentBody.length <= MAX_COMMENT_LENGTH) {
        return commentBody;
    }

    const notice = "\n\n---\n⚠️ Review truncated because it exceeded the GitHub comment size limit.";
    return commentBody.slice(0, MAX_COMMENT_LENGTH - notice.length) + notice;
}

async function processReview(job) {
    validateJobData(job && job.data);
    const { owner, repo, prNumber } = job.data;

    logger.info("Processing review job", { jobId: job.id, owner, repo, prNumber });

    const pullRequest = await services.getPullRequest(owner, repo, prNumber);
    const reviewedHeadSha = pullRequest && pullRequest.headSha;

    // Phase 1: Fetch and filter files.
    const files = await services.getPRFiles(owner, repo, prNumber);

    if (!Array.isArray(files)) {
        throw new Error("GitHub returned an invalid PR files response.");
    }

    const validFiles = files.filter(isReviewableFile);
    const filesToReview = validFiles.filter(file => aiReviewer.shouldReviewFile(file));

    logger.info("Files selected for review", {
        jobId: job.id,
        pr: prNumber,
        repo,
        total: files.length,
        toReview: filesToReview.length,
        skippedInvalid: files.length - validFiles.length,
    });

    let commentBody = "";

    if (filesToReview.length === 0) {
        logger.info("No files eligible for review", { jobId: job.id, pr: prNumber, repo });
    } else {
        // Phase 2: Analyze and review each file in parallel.
        const reviewPromises = filesToReview.map(async (file) => {
            const analysis = diffParser.analyzeDiff(file.patch, file.filename);
            return aiReviewer.reviewCode(file, analysis);
        });

        const results = await Promise.allSettled(reviewPromises);
        const reviews = results.flatMap(result => (
            result.status === "fulfilled" && !result.value.reviewFailed ? [result.value] : []
        ));
        const failedCount = results.length - reviews.length;

        logger.info("Reviews completed", {
            jobId: job.id,
            total: filesToReview.length,
            succeeded: reviews.length,
            failed: failedCount,
        });

        // Phase 3: Format and post PR comment if issues found.
        commentBody = formatReviewsAsMarkdown(reviews);

        if (failedCount > 0) {
            const failureNotice = `⚠️ **${failedCount} file(s) could not be reviewed** due to processing errors.`;
            commentBody = commentBody
                ? `${commentBody}\n\n---\n${failureNotice}`
                : `## 🤖 AI Code Review\n\n${failureNotice}`;
        }
    }

    if (!commentBody) {
        const existingComment = await services.findExistingReviewComment(owner, repo, prNumber);
        if (!existingComment) {
            logger.info("No issues found; PR comment not posted", { jobId: job.id, pr: prNumber, repo });
            return;
        }

        commentBody = NO_ISSUES_COMMENT;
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

    await services.postPRComment(owner, repo, prNumber, limitCommentLength(commentBody));
    logger.info("PR comment posted successfully", { jobId: job.id, pr: prNumber, repo });
}

const worker = new Worker("pr-review", processReview, {
    connection: config.redis,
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
        jobId: job?.id,
        pr: job?.data.prNumber,
        attempt: job?.attemptsMade,
        error: error.message,
    });
});

module.exports = { worker, processReview };
