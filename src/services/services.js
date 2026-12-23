const logger = require("../utils/logger");

const REVIEW_COMMENT_MARKER = "<!-- ai-code-review -->";
const COMMENTS_PER_PAGE = 100;
const FILES_PER_PAGE = 100;

/**
 * GithubService class provides methods to interact with GitHub API.
 */
class GithubService {
    // Initilaze Octokit with auth token.
    constructor() {
        if (!process.env.GH_TOKEN) {
            throw new Error("Github Token is required.");
        }

        this.commentLocks = new Map();
        this.authenticatedLogin = null;
        this.authenticatedLoginSource = null;
        this.authenticatedLoginPromise = null;
        logger.info("GitHub Service Initialized");
    }

    // Initialize the Octokit lazily
    async getOctoKit() {
        if (!this.octokit) {
            const { Octokit } = await import("@octokit/rest");
            this.octokit = new Octokit({
                auth: process.env.GH_TOKEN,
            });
        }
        return this.octokit;
    }

    /**
     *  Fetches detailed pull request information from GitHub.
     * @param {string} owner
     * @param {string} repo
     * @param {number} prNumber
     *
     * @returns {object}
     */
    async getPullRequest(owner, repo, prNumber) {
        const octokit = await this.getOctoKit();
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
     * Gets file changes for given pull request.
     * @param {String} owner
     * @param {String} repo
     * @param {number} prNumber
     *
     * @returns {Array{object}}
     */
    async getPRFiles(owner, repo, prNumber) {
        const octokit = await this.getOctoKit();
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


    // REQUIRES TESTING
    /**
     * Gets the contents of the file at given path in the repository.
     * @param {string} owner
     * @param {string} repo
     * @param {string} filePath
     * @param {string} ref
     *
     * @returns {Array{object}}
     */
    async getFileContent(owner, repo, filePath, ref) {
        const octokit = await this.getOctoKit();
        try {
            logger.info("Fetching file content", {
                owner,
                repo,
                filePath,
                ref,
            });

            const { data } = await octokit.repos.getContent({
                owner,
                repo,
                filePath,
                ref, // Branch or commit SHA
            });

            // Extract the base64 content and decode it to utf-8.
            const content = Buffer.from(data.content, "base64").toString(
                "utf-8",
            );

            return {
                content,
                size: data.size,
                sha: data.sha,
                path: data.path,
            };
        } catch (error) {
            if (error.status === 404) {
                logger.warn("File not found in repository", {
                    owner,
                    repo,
                    filePath,
                    ref,
                });
                return null;
            }

            logger.error("Error fetching file content", {
                error: error.message,
            });
        }
    }

    /**
     * Fetches detailed pull request information from GitHub.
     * @param {string} owner
     * @param {string} repo
     * @param {number} prNumber
     * @returns Array{object}
     */
    async getPRDiff(owner, repo, prNumber) {
        const octokit = await this.getOctoKit();
        try {
            logger.info("Fetching PR Diff", { owner, repo, prNumber });

            const { data } = await octokit.pulls.get({
                owner,
                repo,
                pull_number: prNumber,
                mediaType: {
                    format: "diff", // Unified Diff Format.
                },
            });

            return data;
        } catch (error) {
            logger.error("Error fetching PR Diff", { error: error.message });
            throw error;
        }
    }

    // REQUIRES TESTING
    /**
     * Posts a review comment on the given pull request.
     * @param {string} owner
     * @param {string} repo
     * @param {number} prNumber
     * @param {string} commentBody
     * @param {string} path 'src/index.ts'
     */
    async createReviewComment(owner, repo, prNumber, commentBody, path) {
        const octokit = await this.getOctoKit();
        try {
            const { data } = await octokit.pulls.createReviewComment({
                owner,
                repo,
                pull_number: prNumber,
                body: commentBody,
                path,
            });
            return data;
        } catch (error) {
            logger.error("Error creating review comment", {
                error: error.message,
            });
            throw error;
        }
    }

    /**
     * Ensures a review comment body includes the hidden marker used to find it later.
     * @param {string} commentBody
     * @returns {string}
     */
    withReviewMarker(commentBody) {
        const body = typeof commentBody === "string" ? commentBody : "";
        if (body.includes(REVIEW_COMMENT_MARKER)) {
            return body;
        }
        return `${REVIEW_COMMENT_MARKER}\n${body}`;
    }

    /**
     * Lists every issue comment on a pull request, following GitHub pagination.
     * @param {string} owner
     * @param {string} repo
     * @param {number} prNumber
     * @returns {Promise<Array<object>>}
     */
    async listPRComments(owner, repo, prNumber) {
        const octokit = await this.getOctoKit();
        const comments = [];
        let page = 1;

        while (true) {
            const { data } = await octokit.issues.listComments({
                owner,
                repo,
                issue_number: prNumber,
                per_page: COMMENTS_PER_PAGE,
                page,
            });

            if (!Array.isArray(data) || data.length === 0) {
                break;
            }

            comments.push(...data);

            if (data.length < COMMENTS_PER_PAGE) {
                break;
            }

            page += 1;
        }

        return comments;
    }

    /**
     * Resolves the login of the authenticated GitHub user or app.
     * @returns {Promise<string|null>}
     */
    async getAuthenticatedLogin() {
        if (this.authenticatedLogin && this.authenticatedLoginSource === "github") {
            return this.authenticatedLogin;
        }

        if (!this.authenticatedLoginPromise) {
            this.authenticatedLoginPromise = this.fetchAuthenticatedLogin()
                .finally(() => {
                    this.authenticatedLoginPromise = null;
                });
        }

        return this.authenticatedLoginPromise;
    }

    /**
     * Fetches the authenticated login and caches only a successful result.
     * Transient failures are retried on the next call.
     * @returns {Promise<string|null>}
     */
    async fetchAuthenticatedLogin() {
        const octokit = await this.getOctoKit();

        for (let attempt = 1; attempt <= 3; attempt += 1) {
            try {
                const { data } = await octokit.users.getAuthenticated();
                const login = data && data.login ? data.login : null;
                if (login) {
                    this.authenticatedLogin = login;
                    this.authenticatedLoginSource = "github";
                }
                return login;
            } catch (error) {
                logger.warn("Could not resolve authenticated GitHub user", {
                    error: error.message,
                    attempt,
                });
            }
        }

        if (this.authenticatedLogin) {
            return this.authenticatedLogin;
        }

        const configuredLogin = typeof process.env.GH_BOT_LOGIN === "string"
            ? process.env.GH_BOT_LOGIN.trim()
            : "";
        if (configuredLogin) {
            this.authenticatedLogin = configuredLogin;
            this.authenticatedLoginSource = "config";
            return configuredLogin;
        }

        return null;
    }

    /**
     * Remembers the bot login from a comment the API just created or updated.
     * @param {object} comment
     */
    rememberAuthenticatedLogin(comment) {
        const login = comment && comment.user && comment.user.login;
        if (!login || this.authenticatedLoginSource === "github") {
            return;
        }

        this.authenticatedLogin = login;
        this.authenticatedLoginSource = "comment";
    }

    /**
     * Compares GitHub logins case-insensitively and accepts a bare app slug
     * for Bot comments that use the `[bot]` suffix.
     * @param {object} comment
     * @param {string} authenticatedLogin
     * @returns {boolean}
     */
    loginsMatch(comment, authenticatedLogin) {
        const commentLogin = comment && comment.user && comment.user.login;
        if (typeof commentLogin !== "string" || typeof authenticatedLogin !== "string") {
            return false;
        }

        const actual = commentLogin.trim().toLowerCase();
        const expected = authenticatedLogin.trim().toLowerCase();
        if (!actual || !expected) {
            return false;
        }

        if (actual === expected) {
            const commentIsBot = comment.user.type === "Bot" || actual.endsWith("[bot]");
            // A bare configured slug must not match a human account of the same name.
            if (!expected.endsWith("[bot]") && !commentIsBot && this.authenticatedLoginSource === "config") {
                return false;
            }
            return true;
        }

        const commentIsBot = comment.user.type === "Bot" || actual.endsWith("[bot]");
        return commentIsBot && !expected.endsWith("[bot]") && actual === `${expected}[bot]`;
    }

    /**
     * Returns true when a comment is this bot's marked AI review comment.
     * @param {object} comment
     * @param {string|null} authenticatedLogin
     * @returns {boolean}
     */
    isBotReviewComment(comment, authenticatedLogin) {
        if (!comment || typeof comment.body !== "string" || !comment.body.includes(REVIEW_COMMENT_MARKER)) {
            return false;
        }

        return Boolean(authenticatedLogin && this.loginsMatch(comment, authenticatedLogin));
    }

    /**
     * Finds every marked AI review comment authored by this bot, oldest first.
     * @param {string} owner
     * @param {string} repo
     * @param {number} prNumber
     * @returns {Promise<Array<object>>}
     */
    async findBotReviewComments(owner, repo, prNumber) {
        const comments = await this.listPRComments(owner, repo, prNumber);
        const authenticatedLogin = await this.getAuthenticatedLogin();
        return comments.filter((comment) => this.isBotReviewComment(comment, authenticatedLogin));
    }

    /**
     * Finds the original marked AI review comment authored by this bot.
     * @param {string} owner
     * @param {string} repo
     * @param {number} prNumber
     * @returns {Promise<object|null>}
     */
    async findExistingReviewComment(owner, repo, prNumber) {
        const matches = await this.findBotReviewComments(owner, repo, prNumber);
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
    async withPrCommentLock(owner, repo, prNumber, work) {
        const key = `${owner}/${repo}#${prNumber}`;
        const previous = this.commentLocks.get(key) || Promise.resolve();
        let unlock;
        const gate = new Promise((resolve) => {
            unlock = resolve;
        });
        const chained = previous.then(() => gate);
        this.commentLocks.set(key, chained);

        await previous;
        try {
            return await work();
        } finally {
            unlock();
            if (this.commentLocks.get(key) === chained) {
                this.commentLocks.delete(key);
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
     * @returns {Promise<object|null>}
     */
    async reconcileReviewComments(owner, repo, prNumber, body, writtenId) {
        const octokit = await this.getOctoKit();
        const matches = await this.findBotReviewComments(owner, repo, prNumber);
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

        if (this.authenticatedLogin) {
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
     * @returns {object} comment data from GitHub API
     */
    async postPRComment(owner, repo, prNumber, commentBody) {
        const octokit = await this.getOctoKit();
        const body = this.withReviewMarker(commentBody);

        return this.withPrCommentLock(owner, repo, prNumber, async () => {
            try {
                const existing = await this.findExistingReviewComment(owner, repo, prNumber);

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

                    this.rememberAuthenticatedLogin(data);
                    const reconciled = await this.reconcileReviewComments(owner, repo, prNumber, body, existing.id);
                    return reconciled && reconciled.id !== existing.id ? reconciled : data;
                }

                logger.info("Posting PR comment", { owner, repo, prNumber });

                const { data } = await octokit.issues.createComment({
                    owner,
                    repo,
                    issue_number: prNumber,
                    body,
                });

                this.rememberAuthenticatedLogin(data);
                const reconciled = await this.reconcileReviewComments(owner, repo, prNumber, body, data.id);
                return reconciled && reconciled.id !== data.id ? reconciled : data;
            } catch (error) {
                logger.error("Error posting PR comment", {
                    error: error.message,
                });
                throw error;
            }
        });
    }

    // @TODO
    /**
     * Post inline comment on specific pull request.
     * @param {String} _owner
     * @param {String} _repo
     * @param {number} _prNumber
     * @param {String} _comment
     */
    async postInLineComment(_owner, _repo, _prNumber, _comment) {
        try {
            // not yet implemented
        } catch (error) {
            logger.info("Error posting inline comment", {
                error: error.message,
            });
        }
    }
}

module.exports = new GithubService();
