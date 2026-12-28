const mockWorkerConstructor = jest.fn();
const mockGetPRFiles = jest.fn();
const mockGetPRCommits = jest.fn();
const mockGetPullRequest = jest.fn();
const mockPostPRComment = jest.fn();
const mockFindExistingReviewComment = jest.fn();
const mockAnalyzeDiff = jest.fn();
const mockShouldReviewFile = jest.fn();
const mockReviewCode = jest.fn();
const mockFormatReviewsAsMarkdown = jest.fn();

jest.mock("bullmq", () => ({
    Worker: function Worker(...args) {
        mockWorkerConstructor(...args);
        return { on: jest.fn() };
    },
}));
jest.mock("../../src/config", () => ({ config: { redis: { host: "localhost", port: 6379 } } }));
jest.mock("../../src/services/services", () => ({
    getPRFiles: mockGetPRFiles,
    getPRCommits: mockGetPRCommits,
    getPullRequest: mockGetPullRequest,
    postPRComment: mockPostPRComment,
    findExistingReviewComment: mockFindExistingReviewComment,
}));
jest.mock("../../src/services/diffParser", () => ({ analyzeDiff: mockAnalyzeDiff }));
jest.mock("../../src/services/aiReviewer", () => ({
    shouldReviewFile: mockShouldReviewFile,
    reviewCode: mockReviewCode,
}));
jest.mock("../../src/utils/commentFormatter", () => {
    const actual = jest.requireActual("../../src/utils/commentFormatter");
    return {
        formatReviewsAsMarkdown: mockFormatReviewsAsMarkdown,
        formatInlineComments: () => [],
        parsePreviousFindings: actual.parsePreviousFindings,
        parseReviewedHeadSha: actual.parseReviewedHeadSha,
        withReviewedHeadSha: actual.withReviewedHeadSha,
    };
});
jest.mock("../../src/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

describe("reviewWorker", () => {
    let processReview;
    let workerOptions;

    beforeAll(() => {
        const worker = require("../../src/queue/reviewWorker");
        processReview = worker.processReview;
        workerOptions = mockWorkerConstructor.mock.calls[0][2];
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockGetPRCommits.mockResolvedValue(["feat: x"]);
        mockShouldReviewFile.mockReturnValue(true);
        mockAnalyzeDiff.mockReturnValue({});
        mockFindExistingReviewComment.mockResolvedValue(null);
        mockGetPullRequest.mockResolvedValue({ headSha: "sha-current" });
    });

    it("configures concurrency and rate limiting on the Worker", () => {
        expect(workerOptions).toMatchObject({
            connection: { host: "localhost", port: 6379 },
            concurrency: 2,
            limiter: { max: 100, duration: 60000 },
        });
    });

    it("rejects invalid job data before calling GitHub", async () => {
        await expect(processReview({ id: "1", data: { owner: "me" } })).rejects.toThrow("Invalid review job data");
        expect(mockGetPRFiles).not.toHaveBeenCalled();
        expect(mockGetPullRequest).not.toHaveBeenCalled();
    });

    it("reviews without commit context when fetching commits fails", async () => {
        mockGetPRCommits.mockRejectedValue(new Error("boom"));
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "good.js", severity: "high" });
        mockFormatReviewsAsMarkdown.mockReturnValue("## 🤖 AI Code Review");

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockReviewCode).toHaveBeenCalledWith(expect.anything(), {}, [], undefined);
        expect(mockPostPRComment).toHaveBeenCalled();
    });

    it("does not post when no valid files are selected", async () => {
        mockGetPRFiles.mockResolvedValue([{ filename: "missing-patch.js", additions: 1 }]);

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockShouldReviewFile).not.toHaveBeenCalled();
        expect(mockFindExistingReviewComment).toHaveBeenCalledWith("me", "project", 2);
        expect(mockPostPRComment).not.toHaveBeenCalled();
    });

    it("updates the existing review comment when a later push has no reviewable files", async () => {
        mockGetPRFiles.mockResolvedValue([{ filename: "README.md", patch: "+docs", additions: 1 }]);
        mockShouldReviewFile.mockReturnValue(false);
        mockFindExistingReviewComment.mockResolvedValue({ id: 44, body: "<!-- ai-code-review -->\nold findings" });

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockPostPRComment).toHaveBeenCalledWith(
            "me",
            "project",
            2,
            expect.stringContaining("No issues found in the latest review."),
        );
    });

    it("posts successful reviews and reports per-file failures", async () => {
        const files = [
            { filename: "good.js", patch: "+ok", additions: 1 },
            { filename: "bad.js", patch: "+bad", additions: 1 },
        ];
        mockGetPRFiles.mockResolvedValue(files);
        mockReviewCode
            .mockResolvedValueOnce({ filename: "good.js", severity: "high" })
            .mockRejectedValueOnce(new Error("AI unavailable"));
        mockFormatReviewsAsMarkdown.mockReturnValue("review body");

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockReviewCode).toHaveBeenCalledWith(
            files[0],
            {},
            [],
            { commitSubjects: ["feat: x"] },
        );
        expect(mockFormatReviewsAsMarkdown).toHaveBeenCalledWith(
            [{ filename: "good.js", severity: "high" }],
            { headSha: "sha-current" },
        );
        expect(mockPostPRComment).toHaveBeenCalledWith(
            "me",
            "project",
            2,
            expect.stringContaining("1 file(s) could not be reviewed"),
        );
    });

    it("does not post when formatting is empty and no file failed", async () => {
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "good.js", severity: "none" });
        mockFormatReviewsAsMarkdown.mockReturnValue("");

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockFindExistingReviewComment).toHaveBeenCalledWith("me", "project", 2);
        expect(mockPostPRComment).not.toHaveBeenCalled();
    });

    it("updates the existing review comment when a re-review finds no issues", async () => {
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "good.js", severity: "none" });
        mockFormatReviewsAsMarkdown.mockReturnValue("");
        mockFindExistingReviewComment.mockResolvedValue({ id: 44, body: "<!-- ai-code-review -->\nold findings" });

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockPostPRComment).toHaveBeenCalledWith(
            "me",
            "project",
            2,
            expect.stringContaining("No issues found in the latest review."),
        );
    });

    it("reports AI fallback reviews as failures", async () => {
        mockGetPRFiles.mockResolvedValue([{ filename: "failed.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({
            filename: "failed.js",
            severity: "none",
            reviewFailed: true,
        });
        mockFormatReviewsAsMarkdown.mockReturnValue("");

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockFormatReviewsAsMarkdown).toHaveBeenCalledWith([], { headSha: "sha-current" });
        expect(mockPostPRComment).toHaveBeenCalledWith(
            "me",
            "project",
            2,
            expect.stringContaining("1 file(s) could not be reviewed"),
        );
    });

    it("caps comments below GitHub's maximum body size", async () => {
        mockGetPRFiles.mockResolvedValue([{ filename: "large.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "large.js", severity: "high" });
        mockFormatReviewsAsMarkdown.mockReturnValue("x".repeat(70000));

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        const postedBody = mockPostPRComment.mock.calls[0][3];
        expect(postedBody.length).toBeLessThanOrEqual(60000);
        expect(postedBody).toContain("Review truncated");
    });

    it("passes previous findings into the re-review prompt for files reviewed before", async () => {
        const previousComment = [
            "<!-- ai-code-review -->",
            "## 🤖 AI Code Review",
            "",
            "<details>",
            "<summary><strong>🔴 src/auth.js</strong> — HIGH (❌ Rejected)</summary>",
            "",
            "**Summary:** Security vulnerability detected",
            "",
            "**Suggestions:**",
            " - 🚫 Blocking: Use bcrypt for password hashing",
            "",
            "**🔒 Security Flags:**",
            "- ⚠️ Hardcoded credentials",
            "",
            "</details>",
        ].join("\n");

        mockFindExistingReviewComment.mockResolvedValue({ id: 44, body: previousComment });
        mockGetPRFiles.mockResolvedValue([{ filename: "src/auth.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({
            filename: "src/auth.js",
            severity: "medium",
            isReReview: true,
        });
        mockFormatReviewsAsMarkdown.mockReturnValue("re-review body");

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockReviewCode).toHaveBeenCalledWith(
            { filename: "src/auth.js", patch: "+ok", additions: 1 },
            {},
            [
                { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true },
                { text: "Hardcoded credentials", kind: "security", blocking: false },
            ],
            { commitSubjects: ["feat: x"] },
        );
        expect(mockFormatReviewsAsMarkdown).toHaveBeenCalledWith(
            [{ filename: "src/auth.js", severity: "medium", isReReview: true }],
            { headSha: "sha-current" },
        );
    });

    it("re-reviews a skipped file that still has previous findings", async () => {
        const previousComment = [
            "<!-- ai-code-review -->",
            "<details>",
            "<summary><strong>🔴 src/auth.js</strong> — HIGH (❌ Rejected)</summary>",
            "**Suggestions:**",
            " - 🚫 Blocking: Use bcrypt for password hashing",
            "</details>",
        ].join("\n");

        mockFindExistingReviewComment.mockResolvedValue({ id: 44, body: previousComment, updated_at: "t1" });
        mockGetPRFiles.mockResolvedValue([{ filename: "src/auth.js", patch: "-old", additions: 0 }]);
        mockShouldReviewFile.mockReturnValue(false);
        mockReviewCode.mockResolvedValue({ filename: "src/auth.js", severity: "none", isReReview: true, fixedFindings: [] });
        mockFormatReviewsAsMarkdown.mockReturnValue("re-review body");

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockReviewCode).toHaveBeenCalledWith(
            { filename: "src/auth.js", patch: "-old", additions: 0 },
            {},
            [{ text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true }],
            { commitSubjects: ["feat: x"] },
        );
    });

    it("carries previous findings across a renamed file", async () => {
        const previousComment = [
            "<!-- ai-code-review -->",
            "<details>",
            "<summary><strong>🔴 src/old-auth.js</strong> — HIGH (❌ Rejected)</summary>",
            "**Suggestions:**",
            " - 🚫 Blocking: Use bcrypt for password hashing",
            "</details>",
        ].join("\n");

        mockFindExistingReviewComment.mockResolvedValue({ id: 44, body: previousComment, updated_at: "t1" });
        mockGetPRFiles.mockResolvedValue([{
            filename: "src/auth.js",
            previousFilename: "src/old-auth.js",
            patch: "+ok",
            additions: 1,
        }]);
        mockReviewCode.mockResolvedValue({ filename: "src/auth.js", severity: "medium", isReReview: true });
        mockFormatReviewsAsMarkdown.mockReturnValue("re-review body");

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockReviewCode).toHaveBeenCalledWith(
            expect.objectContaining({ filename: "src/auth.js", previousFilename: "src/old-auth.js" }),
            {},
            [{ text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true }],
            { commitSubjects: ["feat: x"] },
        );
        expect(mockFormatReviewsAsMarkdown).toHaveBeenCalledWith(
            [{ filename: "src/auth.js", severity: "medium", isReReview: true }],
            { headSha: "sha-current" },
        );
    });

    it("keeps findings open when a listed file has no reviewable patch", async () => {
        const previousComment = [
            "<!-- ai-code-review -->",
            "<details>",
            "<summary><strong>🔴 src/auth.js</strong> — HIGH (❌ Rejected)</summary>",
            "**Suggestions:**",
            " - 🚫 Blocking: Use bcrypt for password hashing",
            "</details>",
        ].join("\n");

        mockFindExistingReviewComment.mockResolvedValue({ id: 44, body: previousComment, updated_at: "t1" });
        mockGetPRFiles.mockResolvedValue([{ filename: "src/auth.js", additions: 1 }]);
        mockFormatReviewsAsMarkdown.mockReturnValue("still open");

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockReviewCode).not.toHaveBeenCalled();
        expect(mockFormatReviewsAsMarkdown).toHaveBeenCalledWith([
            expect.objectContaining({
                filename: "src/auth.js",
                isReReview: true,
                stillOpenFindings: [
                    expect.objectContaining({ text: "Use bcrypt for password hashing" }),
                ],
            }),
        ], { headSha: "sha-current" });
    });

    it("marks findings fixed when the file is no longer in the pull request", async () => {
        const previousComment = [
            "<!-- ai-code-review -->",
            "<details>",
            "<summary><strong>🔴 src/removed.js</strong> — HIGH (❌ Rejected)</summary>",
            "**Suggestions:**",
            " - 🚫 Blocking: Use bcrypt for password hashing",
            "</details>",
        ].join("\n");

        mockFindExistingReviewComment.mockResolvedValue({ id: 44, body: previousComment, updated_at: "t1" });
        mockGetPRFiles.mockResolvedValue([{ filename: "src/auth.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "src/auth.js", severity: "none" });
        mockFormatReviewsAsMarkdown.mockReturnValue("fixed removed file");

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockFormatReviewsAsMarkdown).toHaveBeenCalledWith([
            { filename: "src/auth.js", severity: "none" },
            expect.objectContaining({
                filename: "src/removed.js",
                isReReview: true,
                stillOpenFindings: [],
                fixedFindings: [
                    expect.objectContaining({
                        text: "Use bcrypt for password hashing",
                        status: "fixed",
                    }),
                ],
            }),
        ], { headSha: "sha-current" });
    });

    it("serializes overlapping review jobs for the same pull request", async () => {
        let releaseFirstReview;
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode
            .mockImplementationOnce(() => new Promise((resolve) => {
                releaseFirstReview = () => resolve({ filename: "good.js", severity: "high" });
            }))
            .mockResolvedValueOnce({ filename: "good.js", severity: "low" });
        mockFormatReviewsAsMarkdown
            .mockReturnValueOnce("first review")
            .mockReturnValueOnce("second review");

        const firstJob = processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });
        while (mockReviewCode.mock.calls.length === 0) {
            await Promise.resolve();
        }
        const secondJob = processReview({ id: "2", data: { owner: "me", repo: "project", prNumber: 2 } });
        await Promise.resolve();
        await Promise.resolve();

        expect(mockGetPRFiles).toHaveBeenCalledTimes(1);
        releaseFirstReview();
        await firstJob;
        await secondJob;

        expect(mockGetPRFiles).toHaveBeenCalledTimes(2);
        expect(mockPostPRComment.mock.calls.map((call) => call[3])).toEqual(["first review", "second review"]);
    });

    it("recreates the review comment if it was deleted during processing", async () => {
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "good.js", severity: "high" });
        mockFormatReviewsAsMarkdown.mockReturnValue("completed review");
        mockFindExistingReviewComment
            .mockResolvedValueOnce({ id: 44, body: "<!-- ai-code-review -->\nold", updated_at: "t1" })
            .mockResolvedValueOnce(null);

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockPostPRComment).toHaveBeenCalledWith("me", "project", 2, "completed review");
    });

    it("does not overwrite a review comment that changed during processing", async () => {
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "good.js", severity: "high" });
        mockFormatReviewsAsMarkdown.mockReturnValue("older review");
        mockFindExistingReviewComment
            .mockResolvedValueOnce({ id: 44, body: "<!-- ai-code-review -->\nold", updated_at: "t1" })
            .mockResolvedValueOnce({ id: 44, body: "<!-- ai-code-review -->\nnew", updated_at: "t2" });

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockPostPRComment).not.toHaveBeenCalled();
    });

    it("replaces a changed comment that was written for an older head", async () => {
        const { withReviewedHeadSha } = jest.requireActual("../../src/utils/commentFormatter");
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "good.js", severity: "high" });
        mockFormatReviewsAsMarkdown.mockReturnValue("current review");
        mockFindExistingReviewComment
            .mockResolvedValueOnce({ id: 44, body: "<!-- ai-code-review -->\nold", updated_at: "t1" })
            .mockResolvedValueOnce({
                id: 44,
                body: `<!-- ai-code-review -->\n${withReviewedHeadSha("stale review", "sha-old")}`,
                updated_at: "t2",
            });

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockPostPRComment).toHaveBeenCalledWith("me", "project", 2, "current review");
    });

    it("does not replace a comment written for a newer head", async () => {
        const { withReviewedHeadSha } = jest.requireActual("../../src/utils/commentFormatter");
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "good.js", severity: "high" });
        mockFormatReviewsAsMarkdown.mockReturnValue("older review");
        mockGetPullRequest
            .mockResolvedValueOnce({ headSha: "sha-old" })
            .mockResolvedValueOnce({ headSha: "sha-old" })
            .mockResolvedValueOnce({ headSha: "sha-new" });
        mockFindExistingReviewComment
            .mockResolvedValueOnce({ id: 44, body: "<!-- ai-code-review -->\nold", updated_at: "t1" })
            .mockResolvedValueOnce({
                id: 44,
                body: `<!-- ai-code-review -->\n${withReviewedHeadSha("newer review", "sha-new")}`,
                updated_at: "t2",
            });

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockPostPRComment).not.toHaveBeenCalled();
    });

    it("keeps previous findings open when the re-review of that file fails", async () => {
        const previousComment = [
            "<!-- ai-code-review -->",
            "<details>",
            "<summary><strong>🔴 src/auth.js</strong> — HIGH (❌ Rejected)</summary>",
            " - 🚫 Blocking: Use bcrypt for password hashing",
            "</details>",
        ].join("\n");
        mockFindExistingReviewComment.mockResolvedValue({ id: 44, body: previousComment, updated_at: "t1" });
        mockGetPRFiles.mockResolvedValue([{ filename: "src/auth.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockRejectedValue(new Error("AI unavailable"));
        mockFormatReviewsAsMarkdown.mockReturnValue("still open");

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockFormatReviewsAsMarkdown).toHaveBeenCalledWith([
            expect.objectContaining({
                filename: "src/auth.js",
                stillOpenFindings: [expect.objectContaining({ text: "Use bcrypt for password hashing" })],
            }),
        ], { headSha: "sha-current" });
        expect(mockPostPRComment).toHaveBeenCalledWith(
            "me", "project", 2, expect.stringContaining("1 file(s) could not be reviewed"),
        );
    });

    it("does not overwrite a comment another job created while this one ran", async () => {
        const { withReviewedHeadSha } = jest.requireActual("../../src/utils/commentFormatter");
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "good.js", severity: "high" });
        mockFormatReviewsAsMarkdown.mockReturnValue("older review");
        mockFindExistingReviewComment
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ id: 45, body: withReviewedHeadSha("same head", "sha-current") });

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockPostPRComment).not.toHaveBeenCalled();
    });

    it("replaces a recreated comment that was written for an older head", async () => {
        const { withReviewedHeadSha } = jest.requireActual("../../src/utils/commentFormatter");
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "good.js", severity: "high" });
        mockFormatReviewsAsMarkdown.mockReturnValue("current review");
        mockFindExistingReviewComment
            .mockResolvedValueOnce({ id: 44, body: "old" })
            .mockResolvedValueOnce({ id: 45, body: withReviewedHeadSha("stale", "sha-old") });

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockPostPRComment).toHaveBeenCalledWith("me", "project", 2, "current review");
    });

    it("does not overwrite a newer review when the PR head moved", async () => {
        mockGetPRFiles.mockResolvedValue([{ filename: "good.js", patch: "+ok", additions: 1 }]);
        mockReviewCode.mockResolvedValue({ filename: "good.js", severity: "high" });
        mockFormatReviewsAsMarkdown.mockReturnValue("stale review");
        mockGetPullRequest
            .mockResolvedValueOnce({ headSha: "sha-old" })
            .mockResolvedValueOnce({ headSha: "sha-new" });

        await processReview({ id: "1", data: { owner: "me", repo: "project", prNumber: 2 } });

        expect(mockPostPRComment).not.toHaveBeenCalled();
    });
});
