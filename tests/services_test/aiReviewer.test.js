const mockConfig = { openaiApiKey: "test-key", reviewModel: "gpt-5.4-nano" };

const mockCreate = jest.fn();

jest.mock("../../src/config", () => ({ config: mockConfig }));
jest.mock("openai", () => ({ OpenAI: jest.fn(() => ({ responses: { create: mockCreate } })) }));

const reviewer = require("../../src/services/aiReviewer");
const { buildReviewPrompt } = require("../../src/services/reviewPrompt");

describe("buildReviewPrompt", () => {
    const file = { filename: "src/auth.js", patch: "+hashPassword()" };
    const analysis = { addedLines: ["hashPassword()"], deletedLines: [], language: "javascript" };

    it("omits previous findings on a first review prompt", () => {
        const prompt = buildReviewPrompt(file, analysis);

        expect(prompt).toContain("## File:");
        expect(prompt).toContain("src/auth.js");
        expect(prompt).toContain("## Output Format (IMPORTANT):");
        expect(prompt).not.toContain("## Previous findings:");
        expect(prompt).not.toContain("still_present");
        expect(prompt).toContain('"suggestions":');
        expect(prompt).not.toContain('"previousFindings":');
    });

    it("includes previous findings and re-review instructions when they exist", () => {
        const prompt = buildReviewPrompt(file, analysis, [
            { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true },
            { text: "Hardcoded credentials", kind: "security", blocking: false },
        ]);

        expect(prompt).toContain("## Previous findings:");
        expect(prompt).toContain("1. [suggestion, blocking] Use bcrypt for password hashing");
        expect(prompt).toContain("2. [security, nit] Hardcoded credentials");
        expect(prompt).toContain('Mark every previous finding as "fixed" or "still_present".');
        expect(prompt).toContain('"previousFindings":');
        expect(prompt).toContain('"status": "fixed" | "still_present"');
    });
});

describe("buildReviewPrompt intent", () => {
    const file = { filename: "src/auth.js", patch: "+x" };
    const analysis = {};

    it("omits the intent block without commits or a title", () => {
        expect(buildReviewPrompt(file, analysis)).not.toContain("## Intent:");
        expect(buildReviewPrompt(file, analysis, [], { commitSubjects: [] })).not.toContain("## Intent:");
    });

    it("lists the title and commit subjects", () => {
        const prompt = buildReviewPrompt(file, analysis, [], { title: "Add login", commitSubjects: ["feat: login", "fix: typo"] });

        expect(prompt).toContain("## Intent:");
        expect(prompt).toContain("Pull request title: Add login");
        expect(prompt).toContain("- feat: login");
        expect(prompt).toContain("- fix: typo");
    });

    it("caps the block so a large PR cannot blow up the prompt", () => {
        const commitSubjects = Array.from({ length: 500 }, (_, i) => `commit number ${i}`);
        const prompt = buildReviewPrompt(file, analysis, [], { commitSubjects });

        expect(prompt).toContain("- commit number 0");
        expect(prompt).not.toContain("commit number 499");
        expect(prompt).toContain("(truncated)");
    });
});

describe("buildReviewPrompt suggestion lines", () => {
    const file = { filename: "src/auth.js", patch: "@@ -0,0 +1 @@\n+hashPassword()" };
    const analysis = { addedLines: [{ lineNumber: 1, content: "hashPassword()" }] };

    it.each([
        ["first review", []],
        ["re-review", [{ text: "Use bcrypt", kind: "suggestion", blocking: true }]],
    ])("asks for an optional line in the %s prompt", (_label, previousFindings) => {
        const prompt = buildReviewPrompt(file, analysis, previousFindings);

        expect(prompt).toContain('"line": <lineNumber, optional>');
        expect(prompt).toContain('Omit "line" when the suggestion is not about one specific line.');
    });
});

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

    it("does not attach re-review fields when previous findings are absent", () => {
        const raw = JSON.stringify({
            severity: "low",
            summary: "Minor style nit",
            suggestions: [{ text: "Use const instead of let", blocking: false }],
        });

        const result = reviewer.parseReview(raw, "src/utils.js");

        expect(result.isReReview).toBeUndefined();
        expect(result.fixedFindings).toBeUndefined();
        expect(result.stillOpenFindings).toBeUndefined();
    });

    it("splits previous findings into fixed and still-open results", () => {
        const previousFindings = [
            { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true },
            { text: "Add input validation", kind: "suggestion", blocking: false },
        ];
        const raw = JSON.stringify({
            severity: "medium",
            summary: "One issue remains",
            suggestions: [{ text: "Extract the helper", blocking: false }],
            securityFlags: [],
            previousFindings: [
                { id: 1, status: "fixed" },
                { id: 2, status: "still_present" },
            ],
        });

        const result = reviewer.parseReview(raw, "src/auth.js", previousFindings);

        expect(result.isReReview).toBe(true);
        expect(result.fixedFindings).toEqual([
            { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true, status: "fixed" },
        ]);
        expect(result.stillOpenFindings).toEqual([
            { text: "Add input validation", kind: "suggestion", blocking: false, status: "still_present" },
        ]);
        expect(result.suggestions).toEqual([{ text: "Extract the helper", blocking: false }]);
        expect(result.approved).toBe(true);
    });

    it("keeps unmentioned previous findings open and unapproved when they were blocking", () => {
        const previousFindings = [
            { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true },
        ];
        const raw = JSON.stringify({
            severity: "low",
            summary: "Looks better",
            suggestions: [],
            previousFindings: [],
        });

        const result = reviewer.parseReview(raw, "src/auth.js", previousFindings);

        expect(result.stillOpenFindings).toEqual([
            { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true, status: "still_present" },
        ]);
        expect(result.approved).toBe(false);
    });

    it("does not reject a re-review solely because a previous security flag is still open", () => {
        const previousFindings = [
            { text: "Hardcoded credentials", kind: "security", blocking: false },
        ];
        const raw = JSON.stringify({
            severity: "low",
            summary: "Security flag remains",
            suggestions: [],
            securityFlags: [],
            previousFindings: [{ id: 1, status: "still_present" }],
        });

        const result = reviewer.parseReview(raw, "src/auth.js", previousFindings);

        expect(result.stillOpenFindings).toEqual([
            { text: "Hardcoded credentials", kind: "security", blocking: false, status: "still_present" },
        ]);
        expect(result.approved).toBe(true);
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

describe("AIReviewer re-review fallback", () => {
    it("keeps every previous finding open when the re-review fails", async () => {
        mockCreate.mockResolvedValueOnce({ output_text: "" });
        const previousFindings = [{ text: "Use bcrypt", kind: "suggestion", blocking: true }];

        const review = await reviewer.reviewCode({ filename: "src/auth.js", patch: "+x" }, {}, previousFindings);

        expect(review).toMatchObject({
            reviewFailed: true,
            approved: false,
            isReReview: true,
            fixedFindings: [],
            stillOpenFindings: [{ text: "Use bcrypt", kind: "suggestion", blocking: true, status: "still_present" }],
        });
    });

    it("drops new findings that restate a previous one", () => {
        const previousFindings = [
            { text: "Use  bcrypt", kind: "suggestion", blocking: false },
            { text: "Token in log", kind: "security", blocking: false },
        ];
        const raw = JSON.stringify({
            severity: "low",
            summary: "Same issues",
            suggestions: [{ text: "use bcrypt", blocking: false }, { text: "New one", blocking: false }],
            securityFlags: ["token in LOG", "", 7, "New flag"],
            previousFindings: [{ id: 1, status: "bogus" }, null, { id: "2", status: "fixed" }],
        });

        const result = reviewer.parseReview(raw, "src/auth.js", previousFindings);

        expect(result.suggestions).toEqual([{ text: "New one", blocking: false }]);
        expect(result.securityFlags).toEqual(["New flag"]);
        expect(result.stillOpenFindings).toHaveLength(2);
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
