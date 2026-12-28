const logger = require("../utils/logger");
const { config } = require("../config");
const { getOctokit } = require("./octokitClient");

/** @typedef {import("../types").GitHubComment} GitHubComment */
/** @typedef {import("../types").GitHubReview} GitHubReview */
/** @typedef {import("../types").InlineComment} InlineComment */

const REVIEW_COMMENT_MARKER = "<!-- ai-code-review -->";
const INLINE_REVIEW_MARKER = "<!-- ai-inline-review -->";
const INLINE_REVIEW_BODY = `${INLINE_REVIEW_MARKER}\nAI review findings on specific lines. The summary comment lists every finding.`;
const ITEMS_PER_PAGE = 100;
const FILES_PER_PAGE = 100;

// Comment writes in flight, keyed by PR, so one process never races itself.
const commentLocks = new Map();

// The bot's GitHub login and where it came from: "github", "config", or "comment".
/** @type {string | null} */
let authenticatedLogin = null;
/** @type {"github" | "config" | "comment" | null} */
let authenticatedLoginSource = null;
/** @type {Promise<string | null> | null} */
let authenticatedLoginPromise = null;

/**
 *  Fetches detailed pull request information from GitHub.
 * @param {string} owner
 * @param {string} repo
 * @param {number} prNumber
 * @returns {Promise<import("../types").PullRequestInfo>}
 */
async function getPullRequest(owner, repo, prNumber) {
    const octokit = await getOctokit();
    try {
        logger.info("Fetching PR details", { owner, repo, prNumber });

        const { data } = await octokit.pulls.get({
            owner,
            repo,
            pull_number: prNumber,
        });

        return {
            number: data.number,
            title: data.title,
            body: data.body,
            state: data.state,
            author: data.user.login,
            baseBranch: data.base.ref,
            headBranch: data.head.ref,
            baseSha: data.base.sha,
            headSha: data.head.sha,
            additions: data.additions,
            deletions: data.deletions,
            changedFiles: data.changed_files,
            mergeable: data.mergeable,
            url: data.html_url,
        };
    } catch (error) {
        logger.error("Error fetching PR details", { error: error.message });
        throw error;
    }
}
/**
 * Gets the commit subjects (first message line) of a pull request, oldest first.
 * @param {string} owner
 * @param {string} repo
 * @param {number} prNumber
 * @returns {Promise<string[]>}
 */
async function getPRCommits(owner, repo, prNumber) {
    const octokit = await getOctokit();
    try {
        const subjects = [];
        let page = 1;

        while (true) {
            const { data } = await octokit.rest.pulls.listCommits({
                owner,
                repo,
                pull_number: prNumber,
                per_page: ITEMS_PER_PAGE,
                page,
            });

            if (!Array.isArray(data) || data.length === 0) {
                break;
            }

            data.forEach((entry) => {
                const subject = String(entry.commit.message).split("\n")[0].trim();
                if (subject) {
                    subjects.push(subject);
                }
            });

            if (data.length < ITEMS_PER_PAGE) {
                break;
            }
            page += 1;
        }

        return subjects;
    } catch (error) {
        logger.error("Error fetching PR commits", { error: error.message, owner, repo, prNumber });
        throw error;
    }
}

/**
 * Gets file changes for given pull request.
 * @param {String} owner
 * @param {String} repo
 * @param {number} prNumber
 * @returns {Promise<import("../types").PRFile[]>}
 */
async function getPRFiles(owner, repo, prNumber) {
    const octokit = await getOctokit();
    try {
        logger.info("Fetching PR files", { owner, repo, prNumber });

        const files = [];
        let page = 1;
        let status;

        while (true) {
            const response = await octokit.rest.pulls.listFiles({
                owner,
                repo,
                pull_number: prNumber, // ensure it's a number
                per_page: FILES_PER_PAGE,
                page,
            });

            const { data } = response;
            status = response.status;

            if (!Array.isArray(data) || data.length === 0) {
                break;
            }

            files.push(...data);

            if (data.length < FILES_PER_PAGE) {
                break;
            }

            page += 1;
        }

        logger.info("PR Files received", {
            owner,
            repo,
            prNumber,
            fileCount: files.length,
            status,
        });

        return files.map((file) => ({
            filename: file.filename,
            status: file.status,
            additions: file.additions,
            deletions: file.deletions,
            changes: file.changes,
            patch: file.patch,
            blobUrl: file.blob_url,
            rawUrl: file.raw_url,
            previousFilename: file.previous_filename,
        }));

    } catch (error) {
        logger.error("Error fetching PR files", {
            error: error.message,
            owner,
            repo,
            prNumber,
        });

        throw error;
    }
}


/**
 * Ensures a review comment body includes the hidden marker used to find it later.
 * @param {string} commentBody
 * @returns {string}
 */
function withReviewMarker(commentBody) {
    const body = typeof commentBody === "string" ? commentBody : "";
    if (body.includes(REVIEW_COMMENT_MARKER)) {
        return body;
    }
    return `${REVIEW_COMMENT_MARKER}\n${body}`;
}

/**
 * @template T
 * @param {(paging: {per_page: number, page: number}) => Promise<{data: T[]}>} listPage
 * @returns {Promise<T[]>}
 */
async function listAllPages(listPage) {
    const items = [];
    let page = 1;

    while (true) {
        const { data } = await listPage({ per_page: ITEMS_PER_PAGE, page });

        if (!Array.isArray(data) || data.length === 0) {
            break;
        }

        items.push(...data);

        if (data.length < ITEMS_PER_PAGE) {
            break;
        }

        page += 1;
    }

    return items;
}

/**
 * Resolves the login of the authenticated GitHub user or app.
 * @returns {Promise<string|null>}
 */
async function getAuthenticatedLogin() {
    if (authenticatedLogin && authenticatedLoginSource === "github") {
        return authenticatedLogin;
    }

    if (!authenticatedLoginPromise) {
        authenticatedLoginPromise = fetchAuthenticatedLogin()
            .finally(() => {
                authenticatedLoginPromise = null;
            });
    }

    return authenticatedLoginPromise;
}

/**
 * Fetches the authenticated login and caches only a successful result.
 * Transient failures are retried on the next call.
 * @returns {Promise<string|null>}
 */
async function fetchAuthenticatedLogin() {
    const octokit = await getOctokit();

    for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
            const { data } = await octokit.users.getAuthenticated();
            const login = data && data.login ? data.login : null;
            if (login) {
                authenticatedLogin = login;
                authenticatedLoginSource = "github";
            }
            return login;
        } catch (error) {
            logger.warn("Could not resolve authenticated GitHub user", {
                error: error.message,
                attempt,
            });
        }
    }

    if (authenticatedLogin) {
        return authenticatedLogin;
    }

    const configuredLogin = config.githubBotLogin;
    if (configuredLogin) {
        authenticatedLogin = configuredLogin;
        authenticatedLoginSource = "config";
        return configuredLogin;
    }

    return null;
}

/**
 * Remembers the bot login from a comment the API just created or updated.
 * @param {GitHubComment} comment
 */
function rememberAuthenticatedLogin(comment) {
    const login = comment && comment.user && comment.user.login;
    if (!login || authenticatedLoginSource === "github") {
        return;
    }

    authenticatedLogin = login;
    authenticatedLoginSource = "comment";
}

/**
 * Compares GitHub logins case-insensitively and accepts a bare app slug
 * for Bot comments that use the `[bot]` suffix.
 * @param {GitHubComment} comment
 * @param {string} botLogin
 * @returns {boolean}
 */
function loginsMatch(comment, botLogin) {
    const commentLogin = comment && comment.user && comment.user.login;
    if (typeof commentLogin !== "string" || typeof botLogin !== "string") {
        return false;
    }

    const actual = commentLogin.trim().toLowerCase();
    const expected = botLogin.trim().toLowerCase();
    if (!actual || !expected) {
        return false;
    }

    if (actual === expected) {
        const commentIsBot = comment.user?.type === "Bot" || actual.endsWith("[bot]");
        // A bare configured slug must not match a human account of the same name.
        if (!expected.endsWith("[bot]") && !commentIsBot && authenticatedLoginSource === "config") {
            return false;
        }
        return true;
    }

    const commentIsBot = comment.user?.type === "Bot" || actual.endsWith("[bot]");
    return commentIsBot && !expected.endsWith("[bot]") && actual === `${expected}[bot]`;
}

/**
 * @param {GitHubComment | GitHubReview} comment
 * @param {string} marker
 * @param {string|null} botLogin
 * @returns {boolean}
 */
function isMarkedByBot(comment, marker, botLogin) {
    if (!comment || typeof comment.body !== "string" || !comment.body.includes(marker)) {
        return false;
    }

    return Boolean(botLogin && loginsMatch(comment, botLogin));
}

/**
 * Finds every marked AI review comment authored by this bot, oldest first.
 * @param {string} owner
 * @param {string} repo
 * @param {number} prNumber
 * @returns {Promise<GitHubComment[]>}
 */
async function findBotReviewComments(owner, repo, prNumber) {
    const octokit = await getOctokit();
    const comments = await listAllPages((paging) => (
        octokit.issues.listComments({ owner, repo, issue_number: prNumber, ...paging })
    ));
    const botLogin = await getAuthenticatedLogin();
    return comments.filter((comment) => isMarkedByBot(comment, REVIEW_COMMENT_MARKER, botLogin));
}

/**
 * Finds the original marked AI review comment authored by this bot.
 * @param {string} owner
 * @param {string} repo
 * @param {number} prNumber
 * @returns {Promise<GitHubComment | null>}
 */
async function findExistingReviewComment(owner, repo, prNumber) {
    const matches = await findBotReviewComments(owner, repo, prNumber);
    return matches.length ? matches[0] : null;
}

/**
 * Serializes comment writes for a single pull request in this process.
 * Multiple worker processes are not covered by this lock; duplicate cleanup
 * in reconcileReviewComments is the remaining guard in that case.
 * @param {string} owner
 * @param {string} repo
 * @param {number} prNumber
 * @param {Function} work
 * @returns {Promise<*>}
 */
async function withPrCommentLock(owner, repo, prNumber, work) {
    const key = `${owner}/${repo}#${prNumber}`;
    const previous = commentLocks.get(key) || Promise.resolve();
    let unlock;
    const gate = new Promise((resolve) => {
        unlock = resolve;
    });
    const chained = previous.then(() => gate);
    commentLocks.set(key, chained);

    await previous;
    try {
        return await work();
    } finally {
        unlock();
        if (commentLocks.get(key) === chained) {
            commentLocks.delete(key);
        }
    }
}

/**
 * Keeps the oldest marked review comment and deletes later duplicates.
 * @param {string} owner
 * @param {string} repo
 * @param {number} prNumber
 * @param {string} body
 * @param {number} writtenId
 * @returns {Promise<GitHubComment | null>}
 */
async function reconcileReviewComments(owner, repo, prNumber, body, writtenId) {
    const octokit = await getOctokit();
    const matches = await findBotReviewComments(owner, repo, prNumber);
    if (matches.length === 0) {
        return null;
    }

    const keeper = matches[0];
    let kept = keeper;
    if (keeper.id !== writtenId) {
        const { data } = await octokit.issues.updateComment({
            owner,
            repo,
            comment_id: keeper.id,
            body,
        });
        kept = data;
    }

    if (authenticatedLogin) {
        for (const extra of matches.slice(1)) {
            try {
                await octokit.issues.deleteComment({
                    owner,
                    repo,
                    comment_id: extra.id,
                });
            } catch (error) {
                logger.warn("Failed to delete duplicate AI review comment", {
                    owner,
                    repo,
                    prNumber,
                    commentId: extra.id,
                    error: error.message,
                });
            }
        }
    }

    return kept;
}

/**
 * Posts a summary comment on a pull request, or updates the existing AI review comment.
 * @param {string} owner
 * @param {string} repo
 * @param {number} prNumber
 * @param {string} commentBody
 * @returns {Promise<GitHubComment>} The review comment as GitHub stored it
 */
async function postPRComment(owner, repo, prNumber, commentBody) {
    const octokit = await getOctokit();
    const body = withReviewMarker(commentBody);

    return withPrCommentLock(owner, repo, prNumber, async () => {
        try {
            const existing = await findExistingReviewComment(owner, repo, prNumber);

            if (existing) {
                logger.info("Updating existing PR review comment", {
                    owner,
                    repo,
                    prNumber,
                    commentId: existing.id,
                });

                const { data } = await octokit.issues.updateComment({
                    owner,
                    repo,
                    comment_id: existing.id,
                    body,
                });

                rememberAuthenticatedLogin(data);
                const reconciled = await reconcileReviewComments(owner, repo, prNumber, body, existing.id);
                return reconciled && reconciled.id !== existing.id ? reconciled : data;
            }

            logger.info("Posting PR comment", { owner, repo, prNumber });

            const { data } = await octokit.issues.createComment({
                owner,
                repo,
                issue_number: prNumber,
                body,
            });

            rememberAuthenticatedLogin(data);
            const reconciled = await reconcileReviewComments(owner, repo, prNumber, body, data.id);
            return reconciled && reconciled.id !== data.id ? reconciled : data;
        } catch (error) {
            logger.error("Error posting PR comment", {
                error: error.message,
            });
            throw error;
        }
    });
}

/**
 * Ensures this bot has one review with inline comments on a commit.
 * GitHub cannot delete a submitted review, so an existing one is left as it is.
 * Two processes that run this at the same time can each create one.
 * @param {string} owner
 * @param {string} repo
 * @param {number} prNumber
 * @param {string} commitSha
 * @param {InlineComment[]} comments
 * @returns {Promise<void>}
 */
async function ensureInlineReview(owner, repo, prNumber, commitSha, comments) {
    const octokit = await getOctokit();
    try {
        /** @type {GitHubReview[]} */
        const reviews = await listAllPages((paging) => (
            octokit.pulls.listReviews({ owner, repo, pull_number: prNumber, ...paging })
        ));
        const botLogin = await getAuthenticatedLogin();
        const existing = reviews.find((review) => (
            review.commit_id === commitSha && isMarkedByBot(review, INLINE_REVIEW_MARKER, botLogin)
        ));

        if (existing) {
            logger.info("Inline review already exists for this commit", {
                owner,
                repo,
                prNumber,
                commitSha,
                reviewId: existing.id,
            });
            return;
        }

        logger.info("Creating inline review", { owner, repo, prNumber, commitSha, commentCount: comments.length });

        const { data } = await octokit.pulls.createReview({
            owner,
            repo,
            pull_number: prNumber,
            commit_id: commitSha,
            event: "COMMENT",
            body: INLINE_REVIEW_BODY,
            comments: comments.map(({ path, line, body }) => ({ path, line, side: "RIGHT", body })),
        });
        rememberAuthenticatedLogin(data);
    } catch (error) {
        logger.error("Error creating inline review", { error: error.message });
        throw error;
    }
}

module.exports = {
    getPullRequest,
    getPRFiles,
    getPRCommits,
    getAuthenticatedLogin,
    findExistingReviewComment,
    postPRComment,
    ensureInlineReview,
};
