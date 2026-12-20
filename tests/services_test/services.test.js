process.env.GH_TOKEN = process.env.GH_TOKEN || "test-token";

jest.mock("../../src/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const services = require("../../src/services/services");

const MARKER = "<!-- ai-code-review -->";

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
    };
}

describe("GithubService review comments", () => {
    let octokit;

    beforeEach(() => {
        octokit = createOctokitMock();
        services.octokit = octokit;
        services.authenticatedLogin = undefined;
        services.authenticatedLoginResolved = false;
        octokit.users.getAuthenticated.mockResolvedValue({ data: { login: "review-bot" } });
        octokit.issues.listComments.mockResolvedValue({ data: [] });
        octokit.issues.createComment.mockResolvedValue({ data: { id: 11, body: "created" } });
        octokit.issues.updateComment.mockResolvedValue({ data: { id: 22, body: "updated" } });
        octokit.issues.deleteComment.mockResolvedValue({});
        services.commentLocks = new Map();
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

    it("caches a failed authenticated-user lookup", async () => {
        octokit.users.getAuthenticated.mockRejectedValue(new Error("Resource not accessible by integration"));

        await expect(services.getAuthenticatedLogin()).resolves.toBeNull();
        await expect(services.getAuthenticatedLogin()).resolves.toBeNull();

        expect(octokit.users.getAuthenticated).toHaveBeenCalledTimes(1);
    });
});
