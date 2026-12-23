const mockRoutes = {};
const mockApp = {
    use: jest.fn(),
    get: jest.fn(),
    post: jest.fn((path, handler) => { mockRoutes[path] = handler; }),
    listen: jest.fn(() => ({ close: jest.fn() })),
};
const mockVerify = jest.fn();
const mockHandleEvent = jest.fn();

jest.mock("dotenv", () => ({ config: jest.fn() }));
jest.mock("express", () => {
    const express = jest.fn(() => mockApp);
    express.json = jest.fn(() => jest.fn());
    return express;
});
jest.mock("@octokit/webhooks", () => ({
    Webhooks: jest.fn().mockImplementation(() => ({ verify: mockVerify })),
}));
jest.mock("../../src/webhooks/handler", () => ({ handleEvent: mockHandleEvent }));
jest.mock("../../src/queue/reviewWorker", () => ({ close: jest.fn() }));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("../../src/utils/logger", () => mockLogger);

describe("webhook endpoint", () => {
    let processOnSpy;

    beforeAll(() => {
        processOnSpy = jest.spyOn(process, "on").mockImplementation(() => process);
        require("../../src/server");
    });

    afterAll(() => {
        processOnSpy.mockRestore();
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockVerify.mockResolvedValue(true);
    });

    it("finishes the request handler without waiting for asynchronous event handling", async () => {
        let finishHandling;
        mockHandleEvent.mockReturnValue(new Promise(resolve => { finishHandling = resolve; }));
        const req = {
            headers: {
                "x-hub-signature-256": "sha256=valid",
                "x-github-event": "pull_request",
                "x-github-delivery": "delivery-1",
            },
            rawBody: "{}",
            body: {},
        };
        const res = {
            headersSent: false,
            status: jest.fn().mockReturnThis(),
            json: jest.fn().mockReturnThis(),
        };

        let routeFinished = false;
        const routePromise = mockRoutes["/api/webhooks"](req, res).then(() => { routeFinished = true; });
        await new Promise(resolve => setImmediate(resolve));

        expect(res.status).toHaveBeenCalledWith(200);
        expect(routeFinished).toBe(true);

        finishHandling();
        await routePromise;
    });
    function signedRequest(overrides = {}) {
        return {
            headers: {
                "x-hub-signature-256": "sha256=valid",
                "x-github-event": "pull_request",
                "x-github-delivery": "delivery-2",
            },
            rawBody: "{}",
            body: {},
            ...overrides,
        };
    }

    // Mirrors Express: once a body is sent, headersSent is true and a second send throws.
    function expressLikeResponse() {
        const res = { headersSent: false, statusCodes: [] };
        res.status = jest.fn((code) => { res.statusCodes.push(code); return res; });
        res.json = jest.fn(() => {
            if (res.headersSent) throw new Error("ERR_HTTP_HEADERS_SENT");
            res.headersSent = true;
            return res;
        });
        return res;
    }

    const flush = () => new Promise(resolve => setImmediate(resolve));

    it("logs an async processing failure without sending a second response", async () => {
        mockHandleEvent.mockRejectedValue(new Error("queue down"));
        const res = expressLikeResponse();

        await mockRoutes["/api/webhooks"](signedRequest(), res);
        await flush();

        expect(res.statusCodes).toEqual([200]);
        expect(res.json).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).toHaveBeenCalledWith(
            "Error processing review job",
            expect.objectContaining({ error: "queue down" }),
        );
    });

    it("does not send a second response when event handling throws synchronously after the 200", async () => {
        mockHandleEvent.mockImplementation(() => { throw new Error("sync boom"); });
        const res = expressLikeResponse();

        await expect(mockRoutes["/api/webhooks"](signedRequest(), res)).resolves.toBeUndefined();

        expect(res.statusCodes).toEqual([200]);
        expect(res.json).toHaveBeenCalledTimes(1);
    });

    it("rejects an invalid signature with 401 and never handles the event", async () => {
        mockVerify.mockResolvedValue(false);
        const res = expressLikeResponse();

        await mockRoutes["/api/webhooks"](signedRequest(), res);
        await flush();

        expect(res.statusCodes).toEqual([401]);
        expect(mockHandleEvent).not.toHaveBeenCalled();
    });

    it("rejects a missing signature with 400 before verifying or handling", async () => {
        const res = expressLikeResponse();
        const req = signedRequest();
        delete req.headers["x-hub-signature-256"];

        await mockRoutes["/api/webhooks"](req, res);

        expect(res.statusCodes).toEqual([400]);
        expect(mockVerify).not.toHaveBeenCalled();
        expect(mockHandleEvent).not.toHaveBeenCalled();
    });

    it("verifies the raw request body, not the re-serialized JSON", async () => {
        const res = expressLikeResponse();
        const rawBody = '{"action":"opened",  "number":1}';

        await mockRoutes["/api/webhooks"](signedRequest({ rawBody, body: JSON.parse(rawBody) }), res);

        expect(mockVerify).toHaveBeenCalledWith(rawBody, "sha256=valid");
    });
});
