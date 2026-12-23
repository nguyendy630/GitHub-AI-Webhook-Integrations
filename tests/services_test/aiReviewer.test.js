const mockConfig = { openaiApiKey: "test-key", reviewModel: "gpt-5.4-nano" };

const mockCreate = jest.fn();

jest.mock("../../src/config", () => ({ config: mockConfig }));
jest.mock("openai", () => ({ OpenAI: jest.fn(() => ({ responses: { create: mockCreate } })) }));

const reviewer = require("../../src/services/aiReviewer");

describe("AIReviewer.parseReview", () => {
    it("marks a high severity review as not approved even with no suggestions", () => {
        const raw = JSON.stringify({
            severity: "high",
            summary: "Introduces a SQL injection vulnerability",
            suggestions: [],
            securityFlags: ["SQL injection"],
        });

        const result = reviewer.parseReview(raw, "src/db.js");

        expect(result.approved).toBe(false);
    });

    it("marks a high severity review as not approved when suggestions are missing entirely", () => {
        const raw = JSON.stringify({
            severity: "high",
            summary: "Introduces a SQL injection vulnerability",
        });

        const result = reviewer.parseReview(raw, "src/db.js");

        expect(result.approved).toBe(false);
        expect(result.suggestions).toEqual([]);
    });

    it("approves a low severity review with only non-blocking suggestions", () => {
        const raw = JSON.stringify({
            severity: "low",
            summary: "Minor style nit",
            suggestions: [{ text: "Use const instead of let", blocking: false }],
        });

        const result = reviewer.parseReview(raw, "src/utils.js");

        expect(result.approved).toBe(true);
    });

    it("does not approve when any suggestion is marked blocking, regardless of severity", () => {
        const raw = JSON.stringify({
            severity: "medium",
            summary: "Missing test coverage",
            suggestions: [{ text: "Add a test for the empty-input case", blocking: true }],
        });

        const result = reviewer.parseReview(raw, "src/parser.js");

        expect(result.approved).toBe(false);
    });

    it("drops malformed suggestion entries instead of trusting them", () => {
        const raw = JSON.stringify({
            severity: "medium",
            summary: "Mixed suggestion quality",
            suggestions: [
                { text: "Valid suggestion", blocking: true },
                { text: "Missing blocking flag" },
                "a bare string suggestion",
                null,
            ],
        });

        const result = reviewer.parseReview(raw, "src/mixed.js");

        expect(result.suggestions).toEqual([{ text: "Valid suggestion", blocking: true }]);
        expect(result.approved).toBe(false);
    });

    it("falls back to a safe unapproved review on invalid JSON", () => {
        const result = reviewer.parseReview("not json", "src/broken.js");

        expect(result.severity).toBe("none");
        expect(result.approved).toBe(false);
    });

    it("falls back to a safe unapproved review when required fields are missing", () => {
        const raw = JSON.stringify({ summary: "No severity field" });

        const result = reviewer.parseReview(raw, "src/incomplete.js");

        expect(result.severity).toBe("none");
        expect(result.approved).toBe(false);
    });
});

describe("AIReviewer fallback", () => {
    it("marks reviews that could not be generated as failed", async () => {
        mockCreate.mockRejectedValueOnce(new Error("OpenAI unavailable"));
        const review = await reviewer.reviewCode({ filename: "src/app.js", patch: "+x" }, {});

        expect(review).toMatchObject({
            filename: "src/app.js",
            severity: "none",
            reviewFailed: true,
        });
    });
});

describe("AIReviewer model selection", () => {
    afterEach(() => {
        mockConfig.reviewModel = "gpt-5.4-nano";
    });

    async function modelSent() {
        mockCreate.mockClear();
        mockCreate.mockResolvedValue({ output_text: "{}" });
        await reviewer.reviewCode(
            { filename: "a.js", patch: "+x" },
            { addedLines: [], deletedLines: [], language: "javascript" }
        );
        return mockCreate.mock.calls[0][0].model;
    }

    it("sends the configured review model to responses.create", async () => {
        mockConfig.reviewModel = "custom-model";
        expect(await modelSent()).toBe("custom-model");
    });
});
