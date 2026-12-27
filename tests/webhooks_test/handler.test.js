const mockAdd = jest.fn();
const mockError = jest.fn();

jest.mock("../../src/queue/reviewQueue", () => ({ add: mockAdd }));
jest.mock("../../src/utils/logger", () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: mockError,
}));

describe("queueReview", () => {
    const handler = require("../../src/webhooks/handler");
    const prInfo = { number: 42, repoName: "repo", repoOwner: "owner", headSha: "abc123" };

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it("enqueues the complete worker payload", async () => {
        mockAdd.mockResolvedValue({ id: "job-1" });
        await handler.queueReview(prInfo);
        expect(mockAdd).toHaveBeenCalledWith("review", {
            owner: "owner",
            repo: "repo",
            prNumber: 42,
        }, { jobId: "owner/repo#42@abc123" });
    });

    it("logs queue failures with context and rethrows", async () => {
        const failure = new Error("Redis unavailable");
        mockAdd.mockRejectedValue(failure);

        await expect(handler.queueReview(prInfo)).rejects.toBe(failure);
        expect(mockError).toHaveBeenCalledWith("Failed to enqueue PR review job", {
            owner: "owner",
            repo: "repo",
            prNumber: 42,
            error: failure,
        });
    });
});

describe("handleEvent", () => {
    const handler = require("../../src/webhooks/handler");
    const payload = {
        action: "opened",
        pull_request: { number: 42, head: { sha: "abc123" } },
        repository: { name: "repo", full_name: "owner/repo", owner: { login: "owner" } },
    };

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it("resolves and logs when the review cannot be queued", async () => {
        mockAdd.mockRejectedValue(new Error("Redis unavailable"));

        await expect(handler.handleEvent("pull_request", payload, "delivery-1")).resolves.toBeUndefined();
        expect(mockError).toHaveBeenCalledWith("Error handling webhook event", {
            eventType: "pull_request",
            deliveryId: "delivery-1",
            error: "Redis unavailable",
        });
    });

    it("resolves and logs when the payload is malformed", async () => {
        await expect(handler.handleEvent("pull_request", { action: "opened" }, "delivery-2")).resolves.toBeUndefined();
        expect(mockAdd).not.toHaveBeenCalled();
        expect(mockError).toHaveBeenCalledWith("Error handling webhook event", expect.objectContaining({
            deliveryId: "delivery-2",
        }));
    });
});
