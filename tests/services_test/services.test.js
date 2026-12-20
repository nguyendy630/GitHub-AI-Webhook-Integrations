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
        octokit.users.getAuthenticated.mockResolvedValue({ data: { login: "review-bot" } });
        octokit.issues.listComments.mockResolvedValue({ data: [] });
        octokit.issues.createComment.mockResolvedValue({ data: { id: 11, body: "created" } });
        octokit.issues.updateComment.mockResolvedValue({ data: { id: 22, body: "updated" } });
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
});
