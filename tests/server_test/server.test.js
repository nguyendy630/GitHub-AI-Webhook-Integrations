// Real HTTP against the Express app. Signature verification runs for real;
// only the event handler (which would reach Redis) is faked.
const crypto = require("node:crypto");

const mockHandleEvent = jest.fn();
jest.mock("../../src/webhooks/handler", () => ({ handleEvent: mockHandleEvent }));
jest.mock("../../src/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { config } = require("../../src/config");
const { app } = require("../../src/server");
const logger = require("../../src/utils/logger");

let server;
let baseUrl;

beforeAll(async () => {
    server = app.listen(0);
    await new Promise(resolve => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
    jest.clearAllMocks();
    mockHandleEvent.mockResolvedValue(undefined);
});

function sign(body, secret = config.githubWebhookSecret) {
    return "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
}

// A null header value leaves that header out of the request.
function postWebhook(body, overrides = {}) {
    const headers = {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": sign(body),
        ...overrides,
    };
    return fetch(`${baseUrl}/api/webhooks`, {
        method: "POST",
        headers: Object.entries(headers).filter(([, value]) => value !== null),
        body,
    });
}

describe("POST /api/webhooks", () => {
    it("accepts a correctly signed delivery and hands the parsed payload to the handler", async () => {
        const body = JSON.stringify({ action: "opened", number: 1 });

        const res = await postWebhook(body);

        expect(res.status).toBe(200);
        expect(mockHandleEvent).toHaveBeenCalledWith("pull_request", { action: "opened", number: 1 }, "delivery-1");
    });

    it("verifies the raw bytes GitHub signed, not re-serialized JSON", async () => {
        const body = '{"action":"opened",   "number":1}';

        const res = await postWebhook(body);

        expect(res.status).toBe(200);
    });

    it("responds 200 without waiting for event handling to finish", async () => {
        mockHandleEvent.mockReturnValue(new Promise(() => {}));

        const res = await postWebhook("{}");

        expect(res.status).toBe(200);
    });

    it("rejects a signature made with the wrong secret with 401 and never handles the event", async () => {
        const body = "{}";

        const res = await postWebhook(body, { "x-hub-signature-256": sign(body, "not-the-secret") });

        expect(res.status).toBe(401);
        expect(mockHandleEvent).not.toHaveBeenCalled();
    });

    it("rejects a body altered after signing with 401", async () => {
        const res = await postWebhook('{"action":"closed"}', { "x-hub-signature-256": sign('{"action":"opened"}') });

        expect(res.status).toBe(401);
        expect(mockHandleEvent).not.toHaveBeenCalled();
    });

    it.each([
        ["garbage", "not-a-signature"],
        ["wrong length", "sha256=abc"],
        ["sha1 prefix", "sha1=" + "0".repeat(40)],
    ])("rejects a malformed signature (%s) with 401", async (_label, signature) => {
        const res = await postWebhook("{}", { "x-hub-signature-256": signature });

        expect(res.status).toBe(401);
        expect(mockHandleEvent).not.toHaveBeenCalled();
    });

    it.each([["absent", null], ["empty", ""]])("rejects an %s signature header with 400", async (_label, signature) => {
        const res = await postWebhook("{}", { "x-hub-signature-256": signature });

        expect(res.status).toBe(400);
        expect(mockHandleEvent).not.toHaveBeenCalled();
    });

    it.each([["absent", null], ["empty", ""]])("rejects an %s event header with 400", async (_label, event) => {
        const res = await postWebhook("{}", { "x-github-event": event });

        expect(res.status).toBe(400);
        expect(mockHandleEvent).not.toHaveBeenCalled();
    });
});

describe("GET /health", () => {
    it("reports healthy with the current time", async () => {
        const before = Date.now();

        const res = await fetch(`${baseUrl}/health`);

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({ status: "Healthy" });
        expect(Date.parse(body.timestamp)).toBeGreaterThanOrEqual(before);
        expect(Date.parse(body.timestamp)).toBeLessThanOrEqual(Date.now());
    });
});

describe("GET /stats", () => {
    it("returns the placeholder body", async () => {
        const res = await fetch(`${baseUrl}/stats`);

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ message: "Stats Endpoint not implemented yet!" });
    });
});

describe("error handler", () => {
    afterEach(() => jest.restoreAllMocks());

    it("answers an error thrown in a route with one 500 that hides the error detail", async () => {
        // No route throws by design, so break the clock that /health reads.
        jest.spyOn(Date.prototype, "toISOString").mockImplementationOnce(() => {
            throw new Error("internal detail");
        });

        const res = await fetch(`${baseUrl}/health`);

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ message: "Someting Went Wrong!" });
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith("Unhandled error", { error: "internal detail" });
    });
});
