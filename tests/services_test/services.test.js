const mockConfig = { githubToken: "test-token", githubBotLogin: null };

let mockOctokit;

jest.mock("../../src/config", () => ({ config: mockConfig }));
jest.mock("../../src/services/octokitClient", () => ({ getOctokit: async () => mockOctokit }));
jest.mock("../../src/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const MARKER = "<!-- ai-code-review -->";
const INLINE_MARKER = "<!-- ai-inline-review -->";

function createOctokitMock() {
    return {
        issues: {
            listComments: jest.fn(),
            createComment: jest.fn(),
            updateComment: jest.fn(),
            deleteComment: jest.fn(),
        },
        users: {
            getAuthenticated: jest.fn(),
        },
        pulls: {
            listReviews: jest.fn(),
            createReview: jest.fn(),
        },
        rest: {
            pulls: {
                listFiles: jest.fn(),
                listCommits: jest.fn(),
            },
        },
    };
}

describe("services review comments", () => {
    let octokit;
    let services;

    beforeEach(() => {
        // Fresh module state: the cached bot login and comment locks live in the module.
        jest.resetModules();
        services = require("../../src/services/services");
        octokit = createOctokitMock();
        mockOctokit = octokit;
        octokit.users.getAuthenticated.mockResolvedValue({ data: { login: "review-bot" } });
        octokit.issues.listComments.mockResolvedValue({ data: [] });
        octokit.issues.createComment.mockResolvedValue({ data: { id: 11, body: "created" } });
        octokit.issues.updateComment.mockResolvedValue({ data: { id: 22, body: "updated" } });
        octokit.issues.deleteComment.mockResolvedValue({});
        mockConfig.githubBotLogin = null;
    });

    it("creates a marked comment when the PR has no existing AI review", async () => {
        const result = await services.postPRComment("me", "project", 2, "## 🤖 AI Code Review\n\nFound issues");

        expect(octokit.issues.createComment).toHaveBeenCalledWith({
            owner: "me",
            repo: "project",
            issue_number: 2,
            body: `${MARKER}\n## 🤖 AI Code Review\n\nFound issues`,
        });
        expect(octokit.issues.updateComment).not.toHaveBeenCalled();
        expect(result).toEqual({ id: 11, body: "created" });
    });

    it("updates the existing bot review comment instead of creating another", async () => {
        octokit.issues.listComments.mockResolvedValue({
            data: [
                { id: 1, body: "human note", user: { login: "author", type: "User" } },
                { id: 22, body: `${MARKER}\nold review`, user: { login: "review-bot", type: "User" } },
            ],
        });

        const result = await services.postPRComment("me", "project", 2, "## 🤖 AI Code Review\n\nNew findings");

        expect(octokit.issues.updateComment).toHaveBeenCalledWith({
            owner: "me",
            repo: "project",
            comment_id: 22,
            body: `${MARKER}\n## 🤖 AI Code Review\n\nNew findings`,
        });
        expect(octokit.issues.createComment).not.toHaveBeenCalled();
        expect(result).toEqual({ id: 22, body: "updated" });
    });

    it("ignores marked comments that were not authored by the bot", async () => {
        octokit.issues.listComments.mockResolvedValue({
            data: [
                { id: 9, body: `${MARKER}\nspoofed`, user: { login: "someone-else", type: "User" } },
            ],
        });

        await services.postPRComment("me", "project", 2, "fresh review");

        expect(octokit.issues.createComment).toHaveBeenCalled();
        expect(octokit.issues.updateComment).not.toHaveBeenCalled();
    });

    it("finds a marked review comment across paginated comment pages", async () => {
        const firstPage = Array.from({ length: 100 }, (_, index) => ({
            id: index + 1,
            body: `comment ${index + 1}`,
            user: { login: "author", type: "User" },
        }));
        octokit.issues.listComments
            .mockResolvedValueOnce({ data: firstPage })
            .mockResolvedValueOnce({
                data: [{ id: 150, body: `${MARKER}\nold review`, user: { login: "review-bot", type: "Bot" } }],
            });

        const existing = await services.findExistingReviewComment("me", "project", 2);

        expect(octokit.issues.listComments).toHaveBeenCalledTimes(2);
        expect(existing).toMatchObject({ id: 150 });
    });

    it("serializes concurrent first reviews so only one comment is created", async () => {
        const comments = [];
        octokit.issues.listComments.mockImplementation(async () => ({ data: [...comments] }));
        octokit.issues.createComment.mockImplementation(async ({ body }) => {
            const created = { id: comments.length + 1, body, user: { login: "review-bot", type: "User" } };
            comments.push(created);
            return { data: created };
        });
        octokit.issues.updateComment.mockImplementation(async ({ comment_id: commentId, body }) => {
            const comment = comments.find((item) => item.id === commentId);
            comment.body = body;
            return { data: comment };
        });

        await Promise.all([
            services.postPRComment("me", "project", 2, "first review"),
            services.postPRComment("me", "project", 2, "second review"),
        ]);

        expect(octokit.issues.createComment).toHaveBeenCalledTimes(1);
        expect(octokit.issues.updateComment).toHaveBeenCalledTimes(1);
        expect(comments).toHaveLength(1);
        expect(comments[0].body).toBe(`${MARKER}\nsecond review`);
    });

    it("keeps the oldest marked comment and deletes duplicates", async () => {
        octokit.issues.listComments.mockResolvedValue({
            data: [
                { id: 22, body: `${MARKER}\nold review`, user: { login: "review-bot", type: "User" } },
                { id: 23, body: `${MARKER}\nduplicate review`, user: { login: "review-bot", type: "User" } },
            ],
        });

        await services.postPRComment("me", "project", 2, "latest review");

        expect(octokit.issues.updateComment).toHaveBeenCalledWith({
            owner: "me",
            repo: "project",
            comment_id: 22,
            body: `${MARKER}\nlatest review`,
        });
        expect(octokit.issues.deleteComment).toHaveBeenCalledWith({
            owner: "me",
            repo: "project",
            comment_id: 23,
        });
        expect(octokit.issues.createComment).not.toHaveBeenCalled();
    });

    it("retries authenticated-user lookup after a transient failure", async () => {
        octokit.users.getAuthenticated
            .mockRejectedValueOnce(new Error("temporary GitHub error"))
            .mockResolvedValueOnce({ data: { login: "review-bot" } });

        await expect(services.getAuthenticatedLogin()).resolves.toBe("review-bot");
        expect(octokit.users.getAuthenticated).toHaveBeenCalledTimes(2);
    });

    it("shares one in-flight authenticated-user lookup", async () => {
        let resolveLookup;
        const lookupStarted = new Promise((resolve) => {
            octokit.users.getAuthenticated.mockImplementation(() => {
                resolve();
                return new Promise((innerResolve) => {
                    resolveLookup = innerResolve;
                });
            });
        });

        const first = services.getAuthenticatedLogin();
        const second = services.getAuthenticatedLogin();
        await lookupStarted;
        resolveLookup({ data: { login: "review-bot" } });

        await expect(Promise.all([first, second])).resolves.toEqual(["review-bot", "review-bot"]);
        expect(octokit.users.getAuthenticated).toHaveBeenCalledTimes(1);
    });

    it("does not treat another user's marked comment as this service's review", async () => {
        octokit.issues.listComments.mockResolvedValue({
            data: [
                { id: 9, body: `${MARKER}\nspoofed`, user: { login: "someone-else", type: "User" } },
            ],
        });

        await services.postPRComment("me", "project", 2, "fresh review");

        expect(octokit.issues.createComment).toHaveBeenCalled();
        expect(octokit.issues.updateComment).not.toHaveBeenCalled();
    });

    it("does not update a foreign Bot comment when identity lookup fails", async () => {
        octokit.users.getAuthenticated.mockRejectedValue(new Error("Resource not accessible by integration"));
        octokit.issues.listComments.mockResolvedValue({
            data: [
                { id: 44, body: `${MARKER}\nold findings`, user: { login: "other-bot[bot]", type: "Bot" } },
            ],
        });

        await services.postPRComment("me", "project", 2, "No issues found in the latest review.");

        expect(octokit.issues.createComment).toHaveBeenCalled();
        expect(octokit.issues.updateComment).not.toHaveBeenCalled();
        expect(octokit.issues.deleteComment).not.toHaveBeenCalled();
    });

    it("uses GH_BOT_LOGIN when GitHub identity lookup fails", async () => {
        mockConfig.githubBotLogin = "review-bot[bot]";
        octokit.users.getAuthenticated.mockRejectedValue(new Error("Resource not accessible by integration"));
        octokit.issues.listComments.mockResolvedValue({
            data: [
                { id: 44, body: `${MARKER}\nold findings`, user: { login: "review-bot[bot]", type: "Bot" } },
            ],
        });
        octokit.issues.updateComment.mockResolvedValue({
            data: { id: 44, body: `${MARKER}\nNo issues`, user: { login: "review-bot[bot]", type: "Bot" } },
        });

        await services.postPRComment("me", "project", 2, "No issues found in the latest review.");

        expect(octokit.issues.updateComment).toHaveBeenCalledWith({
            owner: "me",
            repo: "project",
            comment_id: 44,
            body: `${MARKER}\nNo issues found in the latest review.`,
        });
        expect(octokit.issues.createComment).not.toHaveBeenCalled();
    });

    it("matches GH_BOT_LOGIN case-insensitively and accepts a bare app slug", async () => {
        mockConfig.githubBotLogin = "Review-Bot";
        octokit.users.getAuthenticated.mockRejectedValue(new Error("Resource not accessible by integration"));
        octokit.issues.listComments.mockResolvedValue({
            data: [
                { id: 44, body: `${MARKER}\nold findings`, user: { login: "review-bot[bot]", type: "Bot" } },
            ],
        });
        octokit.issues.updateComment.mockResolvedValue({
            data: { id: 44, body: `${MARKER}\nNo issues`, user: { login: "review-bot[bot]", type: "Bot" } },
        });

        await services.postPRComment("me", "project", 2, "No issues found in the latest review.");

        expect(octokit.issues.updateComment).toHaveBeenCalled();
        expect(octokit.issues.createComment).not.toHaveBeenCalled();
    });

    it("does not match a human account when GH_BOT_LOGIN is a bare app slug", async () => {
        mockConfig.githubBotLogin = "review-bot";
        octokit.users.getAuthenticated.mockRejectedValue(new Error("Resource not accessible by integration"));
        octokit.issues.listComments.mockResolvedValue({
            data: [
                { id: 9, body: `${MARKER}\nspoofed`, user: { login: "review-bot", type: "User" } },
            ],
        });

        await services.postPRComment("me", "project", 2, "fresh review");

        expect(octokit.issues.createComment).toHaveBeenCalled();
        expect(octokit.issues.updateComment).not.toHaveBeenCalled();
    });

    it("replaces a fallback login after GitHub identity lookup succeeds", async () => {
        mockConfig.githubBotLogin = "Review-Bot";
        octokit.users.getAuthenticated.mockRejectedValue(new Error("temporary GitHub error"));
        await expect(services.getAuthenticatedLogin()).resolves.toBe("Review-Bot");

        octokit.users.getAuthenticated.mockReset();
        octokit.users.getAuthenticated.mockResolvedValue({ data: { login: "review-bot[bot]" } });
        await expect(services.getAuthenticatedLogin()).resolves.toBe("review-bot[bot]");
        await expect(services.getAuthenticatedLogin()).resolves.toBe("review-bot[bot]");
        expect(octokit.users.getAuthenticated).toHaveBeenCalledTimes(1);
    });

    it("keeps a login learned from this bot's comment when identity lookup fails", async () => {
        octokit.users.getAuthenticated.mockRejectedValue(new Error("Resource not accessible by integration"));
        octokit.issues.createComment.mockResolvedValue({
            data: { id: 44, body: `${MARKER}\nold findings`, user: { login: "review-bot[bot]", type: "Bot" } },
        });
        await services.postPRComment("me", "project", 2, "old findings");
        octokit.issues.createComment.mockClear();

        octokit.issues.listComments.mockResolvedValue({
            data: [
                { id: 44, body: `${MARKER}\nold findings`, user: { login: "review-bot[bot]", type: "Bot" } },
            ],
        });
        octokit.issues.updateComment.mockResolvedValue({
            data: { id: 44, body: `${MARKER}\nNo issues`, user: { login: "review-bot[bot]", type: "Bot" } },
        });

        await services.postPRComment("me", "project", 2, "No issues found in the latest review.");

        expect(octokit.issues.updateComment).toHaveBeenCalledWith({
            owner: "me",
            repo: "project",
            comment_id: 44,
            body: `${MARKER}\nNo issues found in the latest review.`,
        });
        expect(octokit.issues.createComment).not.toHaveBeenCalled();
        await expect(services.getAuthenticatedLogin()).resolves.toBe("review-bot[bot]");
    });

    it("paginates pull request files beyond the first page", async () => {
        const firstPage = Array.from({ length: 100 }, (_, index) => ({
            filename: `file-${index + 1}.js`,
            status: "modified",
            additions: 1,
            deletions: 0,
            changes: 1,
            patch: "+ok",
        }));
        octokit.rest.pulls.listFiles
            .mockResolvedValueOnce({ data: firstPage, status: 200 })
            .mockResolvedValueOnce({
                data: [{
                    filename: "later.js",
                    status: "modified",
                    additions: 1,
                    deletions: 0,
                    changes: 1,
                    patch: "+later",
                }],
                status: 200,
            });

        const files = await services.getPRFiles("me", "project", 2);

        expect(octokit.rest.pulls.listFiles).toHaveBeenCalledTimes(2);
        expect(files).toHaveLength(101);
        expect(files[100].filename).toBe("later.js");
    });

    it("returns commit subjects, dropping message bodies, across pages", async () => {
        const firstPage = Array.from({ length: 100 }, (_, index) => ({ commit: { message: `commit ${index}\n\nbody` } }));
        octokit.rest.pulls.listCommits
            .mockResolvedValueOnce({ data: firstPage })
            .mockResolvedValueOnce({ data: [{ commit: { message: "last one" } }] });

        const subjects = await services.getPRCommits("me", "project", 2);

        expect(octokit.rest.pulls.listCommits).toHaveBeenCalledWith(expect.objectContaining({ owner: "me", repo: "project", pull_number: 2, page: 2 }));
        expect(subjects).toHaveLength(101);
        expect(subjects[0]).toBe("commit 0");
        expect(subjects[100]).toBe("last one");
    });

    it("rethrows when listing commits fails", async () => {
        octokit.rest.pulls.listCommits.mockRejectedValue(new Error("boom"));

        await expect(services.getPRCommits("me", "project", 2)).rejects.toThrow("boom");
    });

    it("finds this bot's inline review for the commit beyond the first page", async () => {
        const otherCommits = Array.from({ length: 100 }, (_, index) => ({
            id: index + 1,
            body: INLINE_MARKER,
            commit_id: `sha-old-${index}`,
            user: { login: "review-bot", type: "Bot" },
        }));
        const forCommit = { id: 101, body: INLINE_MARKER, commit_id: "sha-1", user: { login: "review-bot", type: "Bot" } };
        octokit.pulls.listReviews.mockImplementation(async ({ page }) => ({ data: page === 1 ? otherCommits : [forCommit] }));

        await services.ensureInlineReview("me", "project", 2, "sha-1", [{ path: "a.js", line: 3, body: "Nit" }]);

        expect(octokit.pulls.createReview).not.toHaveBeenCalled();
    });

    it("creates an inline review when only another user's marked review is on the commit", async () => {
        octokit.pulls.listReviews.mockResolvedValue({
            data: [{ id: 1, body: INLINE_MARKER, commit_id: "sha-1", user: { login: "impostor", type: "User" } }],
        });
        octokit.pulls.createReview.mockResolvedValue({ data: { id: 2, user: { login: "review-bot", type: "Bot" } } });

        await services.ensureInlineReview("me", "project", 2, "sha-1", [{ path: "a.js", line: 3, body: "Nit" }]);

        expect(octokit.pulls.createReview).toHaveBeenCalledTimes(1);
    });

    it("recognizes its own inline review when identity lookup keeps failing", async () => {
        const reviews = [];
        octokit.users.getAuthenticated.mockRejectedValue(new Error("Forbidden"));
        octokit.pulls.listReviews.mockImplementation(async () => ({ data: reviews }));
        octokit.pulls.createReview.mockImplementation(async ({ body, commit_id }) => {
            const review = { id: 1, body, commit_id, user: { login: "review-bot[bot]", type: "Bot" } };
            reviews.push(review);
            return { data: review };
        });

        const comments = [{ path: "a.js", line: 3, body: "Nit" }];
        await services.ensureInlineReview("me", "project", 2, "sha-1", comments);
        await services.ensureInlineReview("me", "project", 2, "sha-1", comments);

        expect(reviews).toHaveLength(1);
    });
});
