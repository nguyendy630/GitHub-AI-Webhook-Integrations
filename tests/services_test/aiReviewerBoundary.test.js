const mockCreate = jest.fn();

jest.mock("../../src/config", () => ({ config: { openaiApiKey: "test-key", reviewModel: "test-model" } }));
jest.mock("openai", () => ({ OpenAI: jest.fn(() => ({ responses: { create: mockCreate } })) }));
jest.mock("../../src/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const logger = require("../../src/utils/logger");
const reviewer = require("../../src/services/aiReviewer");

const SEVERITIES = ["none", "low", "medium", "high"];
const FILE = { filename: "src/app.js", patch: "@@ -1 +1 @@\n-a\n+b" };

function reviewerReturning(outputText) {
    mockCreate.mockResolvedValue({ output_text: outputText });
    return reviewer;
}

function expectReviewContract(review) {
    expect(review.filename).toBe(FILE.filename);
    expect(SEVERITIES).toContain(review.severity);
    expect(typeof review.summary).toBe("string");
    expect(review.summary.length).toBeGreaterThan(0);
    expect(Array.isArray(review.suggestions)).toBe(true);
    for (const s of review.suggestions) {
        expect(typeof s.text).toBe("string");
        expect(typeof s.blocking).toBe("boolean");
    }
    expect(Array.isArray(review.securityFlags)).toBe(true);
    for (const flag of review.securityFlags) {
        expect(typeof flag).toBe("string");
    }
    expect(typeof review.approved).toBe("boolean");
}

const malformedOutputs = [
    ["out-of-enum severity", JSON.stringify({ severity: "critical", summary: "SQL injection" })],
    ["numeric severity", JSON.stringify({ severity: 3, summary: "bad" })],
    ["non-string summary", JSON.stringify({ severity: "low", summary: { text: "nested" } })],
    ["whitespace-only summary", JSON.stringify({ severity: "low", summary: "   " })],
    ["JSON array root", JSON.stringify([{ severity: "low", summary: "x" }])],
    ["JSON null root", "null"],
    ["JSON number root", "42"],
    ["prose instead of JSON", "Looks good to me!"],
    ["truncated JSON", '{"severity": "high", "summary": "cut off'],
];

describe("AIReviewer.reviewCode output boundary", () => {
    it.each(malformedOutputs)("treats %s as a failed review, never an approval", async (_label, output) => {
        const review = await reviewerReturning(output).reviewCode(FILE, {});

        expectReviewContract(review);
        expect(review.reviewFailed).toBe(true);
        expect(review.approved).toBe(false);
    });

    it("normalizes severity casing and whitespace instead of approving an uppercase HIGH", async () => {
        const output = JSON.stringify({ severity: " HIGH ", summary: "Auth bypass", suggestions: [] });

        const review = await reviewerReturning(output).reviewCode(FILE, {});

        expectReviewContract(review);
        expect(review.severity).toBe("high");
        expect(review.approved).toBe(false);
        expect(review.reviewFailed).toBeUndefined();
    });

    it("keeps only string security flags", async () => {
        const output = JSON.stringify({
            severity: "medium",
            summary: "Mixed flags",
            securityFlags: ["XSS", 7, null, { kind: "csrf" }, "SSRF"],
        });

        const review = await reviewerReturning(output).reviewCode(FILE, {});

        expectReviewContract(review);
        expect(review.securityFlags).toEqual(["XSS", "SSRF"]);
    });

    it("accepts a markdown-fenced JSON reply", async () => {
        const output = "```json\n" + JSON.stringify({ severity: "low", summary: "Nit" }) + "\n```";

        const review = await reviewerReturning(output).reviewCode(FILE, {});

        expectReviewContract(review);
        expect(review).toMatchObject({ severity: "low", summary: "Nit", approved: true });
    });

    it("returns a failed review when the model returns no text", async () => {
        const review = await reviewerReturning("").reviewCode(FILE, {});

        expectReviewContract(review);
        expect(review.reviewFailed).toBe(true);
    });

    it("returns a failed review when the OpenAI call rejects", async () => {
        mockCreate.mockRejectedValue(new Error("429 rate limited"));

        const review = await reviewer.reviewCode(FILE, {});

        expectReviewContract(review);
        expect(review.reviewFailed).toBe(true);
    });
});

describe("AIReviewer.reviewCode suggestion lines", () => {
    const file = {
        filename: "src/app.js",
        patch: [
            "@@ -10,3 +20,3 @@",
            " context at new 20",
            "-removed at old 11",
            "+added at new 21",
            " context at new 22",
            "@@ -50,2 +60,2 @@",
            " context at new 60",
            "-removed at old 51",
            "+added at new 61",
        ].join("\n"),
    };

    function replyWithSuggestion(extra) {
        return JSON.stringify({
            severity: "medium",
            summary: "One issue",
            suggestions: [{ text: "Handle null", blocking: true, ...extra }],
        });
    }

    beforeEach(() => {
        logger.warn.mockClear();
    });

    it.each([
        ["an added line", 21],
        ["a context line", 22],
        ["an added line in a later hunk", 61],
        ["a context line in a later hunk", 60],
    ])("keeps %s", async (_label, line) => {
        const review = await reviewerReturning(replyWithSuggestion({ line })).reviewCode(file, {});

        expect(review.suggestions).toEqual([{ text: "Handle null", blocking: true, line }]);
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([
        ["a line past the patch", 62],
        ["a line between hunks", 40],
        ["a line deleted on the old side", 11],
        ["zero", 0],
        ["a negative number", -21],
        ["a fraction", 21.5],
        ["a numeric string", "21"],
        ["a boolean", true],
        ["an array", [21]],
        ["an object", { start: 21 }],
    ])("removes %s but keeps the suggestion and its verdict", async (_label, line) => {
        const review = await reviewerReturning(replyWithSuggestion({ line })).reviewCode(file, {});

        expect(review.suggestions).toStrictEqual([{ text: "Handle null", blocking: true }]);
        expect(review.approved).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { filename: file.filename, line });
    });

    it.each([
        ["missing", {}],
        ["null", { line: null }],
    ])("accepts a %s line without logging", async (_label, extra) => {
        const review = await reviewerReturning(replyWithSuggestion(extra)).reviewCode(file, {});

        expect(review.suggestions).toStrictEqual([{ text: "Handle null", blocking: true }]);
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it("checks each line against the patch of the file under review", async () => {
        const otherFile = { filename: "src/other.js", patch: "@@ -1 +1 @@\n-a\n+b" };
        const reply = replyWithSuggestion({ line: 21 });

        const review = await reviewerReturning(reply).reviewCode(file, {});
        const otherReview = await reviewerReturning(reply).reviewCode(otherFile, {});

        expect(review.suggestions[0].line).toBe(21);
        expect(otherReview.suggestions[0]).not.toHaveProperty("line");
    });

    it("trusts no line when parseReview gets no commentable lines", () => {
        const review = reviewer.parseReview(replyWithSuggestion({ line: 21 }), file.filename);

        expect(review.suggestions).toStrictEqual([{ text: "Handle null", blocking: true }]);
    });
});
