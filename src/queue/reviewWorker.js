const { Worker } = require("bullmq");
const { config } = require("../config");
const logger = require("../utils/logger");

const services = require("../services/services");
const diffParser = require("../services/diffParser");
const aiReviewer = require("../services/aiReviewer");
const {
    formatReviewsAsMarkdown,
    formatInlineComments,
    parsePreviousFindings,
    parseReviewedHeadSha,
    withReviewedHeadSha,
} = require("../utils/commentFormatter");
const MAX_COMMENT_LENGTH = 60000;
const NO_ISSUES_COMMENT = "## 🤖 AI Code Review\n\nNo issues found in the latest review.";
// Review jobs in flight, keyed by PR, so overlapping jobs read the latest comment.
const prReviewLocks = new Map();

/** @typedef {import("../types").AIReviewResult} AIReviewResult */
/** @typedef {import("../types").PRFile} PRFile */
/** @typedef {import("../types").PreviousFinding} PreviousFinding */
/** @typedef {import("../types").PreviousFindingsByFile} PreviousFindingsByFile */
/** @typedef {import("../types").GitHubComment} GitHubComment */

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
 * @param {PRFile} file
 * @returns {file is PRFile & {patch: string}}
 */
function isReviewableFile(file) {
    return Boolean(
        file &&
        typeof file.filename === "string" && file.filename.trim() &&
        typeof file.patch === "string" && file.patch.length > 0
    );
}

/**
 * A file whose previous findings could not be re-checked keeps them open.
 * @param {string} filename
 * @param {PreviousFinding[]} findings
 * @param {string} [summary]
 * @returns {AIReviewResult}
 */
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
        stillOpenFindings: findings.map((finding) => ({ ...finding, status: "still_present" })),
    };
}

/**
 * A file that left the pull request takes its previous findings with it.
 * @param {string} filename
 * @param {PreviousFinding[]} findings
 * @returns {AIReviewResult}
 */
function buildFixedReview(filename, findings) {
    return {
        filename,
        severity: "none",
        summary: "This file is no longer in the pull request.",
        suggestions: [],
        securityFlags: [],
        approved: true,
        isReReview: true,
        fixedFindings: findings.map((finding) => ({ ...finding, status: "fixed" })),
        stillOpenFindings: [],
    };
}

/**
 * Looks up a file's previous findings, following a rename to its old path.
 * @param {PreviousFindingsByFile} previousFindingsByFile
 * @param {PRFile} file
 * @returns {PreviousFinding[]}
 */
function getPreviousFindingsForFile(previousFindingsByFile, file) {
    const current = previousFindingsByFile[file.filename];
    if (current && current.length > 0) {
        return current;
    }

    const renamedFrom = file.previousFilename ? previousFindingsByFile[file.previousFilename] : undefined;
    return renamedFrom && renamedFrom.length > 0 ? renamedFrom : [];
}

/**
 * @param {GitHubComment | null} previousComment
 * @param {GitHubComment | null} latestComment
 * @returns {boolean}
 */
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

/**
 * Both paths of a renamed file count as covered.
 * @param {PRFile[]} files
 * @returns {Set<string>}
 */
function filenamesOf(files) {
    const names = new Set();
    files.forEach((file) => {
        names.add(file.filename);
        if (file.previousFilename) {
            names.add(file.previousFilename);
        }
    });
    return names;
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

        const validFiles = files.filter(isReviewableFile);
        // A file with previous findings is re-checked even when it would otherwise be skipped.
        const filesToReview = validFiles.filter(file => (
            aiReviewer.shouldReviewFile(file) || getPreviousFindingsForFile(previousFindingsByFile, file).length > 0
        ));

        logger.info("Files selected for review", {
            jobId: job.id,
            pr: prNumber,
            repo,
            total: files.length,
            toReview: filesToReview.length,
            skippedInvalid: files.length - validFiles.length,
        });

        /** @type {import("../types").ReviewIntent | undefined} */
        let intent;
        if (filesToReview.length > 0) {
            try {
                const commitSubjects = await services.getPRCommits(owner, repo, prNumber);
                intent = { title: pullRequest && pullRequest.title, commitSubjects };
            } catch (error) {
                logger.warn("Could not fetch PR commits; reviewing without them", {
                    jobId: job.id,
                    pr: prNumber,
                    repo,
                    error: error.message,
                });
            }
        }

        let commentBody = "";
        /** @type {AIReviewResult[]} */
        const reviews = [];
        let failedCount = 0;

        if (filesToReview.length === 0) {
            logger.info("No files eligible for review", { jobId: job.id, pr: prNumber, repo });
        } else {
            // Phase 2: Analyze and review each file in parallel.
            const reviewPromises = filesToReview.map(async (file) => {
                const analysis = diffParser.analyzeDiff(file.patch, file.filename);
                const previousFindings = getPreviousFindingsForFile(previousFindingsByFile, file);
                return aiReviewer.reviewCode(file, analysis, previousFindings, intent);
            });

            const results = await Promise.allSettled(reviewPromises);

            results.forEach((result, index) => {
                const file = filesToReview[index];
                const previousFindings = getPreviousFindingsForFile(previousFindingsByFile, file);

                if (result.status === "fulfilled" && !result.value.reviewFailed) {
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

        // Previous findings on files not re-reviewed: fixed if the file left the PR, else still open.
        const reviewedFilenames = filenamesOf(filesToReview);
        const currentPrFilenames = filenamesOf(files);

        Object.entries(previousFindingsByFile).forEach(([filename, findings]) => {
            if (reviewedFilenames.has(filename) || findings.length === 0) {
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

        const inlineComments = formatInlineComments(reviews);
        if (inlineComments.length > 0) {
            try {
                await services.ensureInlineReview(owner, repo, prNumber, reviewedHeadSha, inlineComments);
            } catch (error) {
                logger.error("Inline review failed; the findings are only in the summary comment", {
                    jobId: job.id,
                    pr: prNumber,
                    repo,
                    commentCount: inlineComments.length,
                    error: error.message,
                });
            }
        }
    });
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
