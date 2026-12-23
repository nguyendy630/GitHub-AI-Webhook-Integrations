const { formatReviewsAsMarkdown, getSeverityEmoji, parsePreviousFindings } = require("../../src/utils/commentFormatter");

describe("commentFormatter", () => {
    describe("formatReviewsAsMarkdown", () => {
        it("should return empty string when no reviews provided", () => {
            const result = formatReviewsAsMarkdown([]);
            expect(result).toBe("");
        });

        it("should return empty string when all reviews have severity 'none'", () => {
            const reviews = [
                {
                    filename: "src/app.js",
                    severity: "none",
                    summary: "All good",
                    suggestions: [],
                    securityFlags: [],
                    approved: true,
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);
            expect(result).toBe("");
        });

        it("should format reviews with issues into markdown with collapsible details", () => {
            const reviews = [
                {
                    filename: "src/auth.js",
                    severity: "high",
                    summary: "Security vulnerability detected",
                    suggestions: [
                        { text: "Use bcrypt for password hashing", blocking: true },
                        { text: "Add input validation", blocking: false },
                    ],
                    securityFlags: [
                        "Hardcoded credentials",
                        "SQL injection risk",
                    ],
                    approved: false,
                },
                {
                    filename: "src/utils.js",
                    severity: "low",
                    summary: "Minor code style issue",
                    suggestions: [{ text: "Use const instead of var", blocking: false }],
                    securityFlags: [],
                    approved: true,
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);

            // Check for expected structure and content
            expect(result).toContain("## 🤖 AI Code Review");
            expect(result).toContain("Found **2** file(s) with issues:");
            expect(result).toContain("src/auth.js");
            expect(result).toContain("src/utils.js");
            expect(result).toContain("Security vulnerability detected");
            expect(result).toContain("Minor code style issue");
            expect(result).toContain("<details>");
            expect(result).toContain("</details>");
            expect(result).toContain("**Suggestions:**");
            expect(result).toContain("🚫 Blocking: Use bcrypt for password hashing");
            expect(result).toContain("📝 Nit: Add input validation");
            expect(result).toContain("📝 Nit: Use const instead of var");
            expect(result).toContain("**🔒 Security Flags:**");
            expect(result).toContain("Hardcoded credentials");
            expect(result).toContain("SQL injection risk");
        });

        it("should filter out files with severity 'none'", () => {
            const reviews = [
                {
                    filename: "src/good.js",
                    severity: "none",
                    summary: "Approved",
                    suggestions: [],
                    securityFlags: [],
                    approved: true,
                },
                {
                    filename: "src/bad.js",
                    severity: "medium",
                    summary: "Has issues",
                    suggestions: [{ text: "Fix this", blocking: true }],
                    securityFlags: [],
                    approved: false,
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);

            expect(result).toContain("src/bad.js");
            expect(result).not.toContain("src/good.js");
            expect(result).toContain("Found **1** file(s) with issues:");
        });

        it("should include rejection emoji when approved is false", () => {
            const reviews = [
                {
                    filename: "src/test.js",
                    severity: "high",
                    summary: "Critical issue",
                    suggestions: [],
                    securityFlags: [],
                    approved: false,
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);
            expect(result).toContain("❌ Rejected");
        });

        it("should include approval emoji when approved is true", () => {
            const reviews = [
                {
                    filename: "src/test.js",
                    severity: "low",
                    summary: "Minor issue",
                    suggestions: [],
                    securityFlags: [],
                    approved: true,
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);
            expect(result).toContain("✅ Approved");
        });

        it("should omit suggestions section if empty", () => {
            const reviews = [
                {
                    filename: "src/test.js",
                    severity: "medium",
                    summary: "Issue found",
                    suggestions: [],
                    securityFlags: ["Some flag"],
                    approved: false,
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);
            expect(result).not.toContain("**Suggestions:**");
            expect(result).toContain("**🔒 Security Flags:**");
        });

        it("should omit security flags section if empty", () => {
            const reviews = [
                {
                    filename: "src/test.js",
                    severity: "medium",
                    summary: "Issue found",
                    suggestions: [{ text: "Fix this", blocking: false }],
                    securityFlags: [],
                    approved: false,
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);
            expect(result).toContain("**Suggestions:**");
            expect(result).not.toContain("**🔒 Security Flags:**");
        });

        it("should label suggestion objects as blocking or nit based on suggestion.blocking", () => {
            const reviews = [
                {
                    filename: "src/auth.js",
                    severity: "high",
                    summary: "Needs fixes before merge",
                    suggestions: [
                        { text: "Validate the token before use", blocking: true },
                        { text: "Rename this variable", blocking: false },
                    ],
                    securityFlags: [],
                    approved: false,
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);

            expect(result).toContain("🚫 Blocking: Validate the token before use");
            expect(result).toContain("📝 Nit: Rename this variable");
        });

        it("should handle null reviews gracefully", () => {
            const result = formatReviewsAsMarkdown(null);
            expect(result).toBe("");
        });

        it("should handle reviews without optional fields", () => {
            const reviews = [
                {
                    filename: "src/test.js",
                    severity: "high",
                    summary: "Issue",
                    approved: false,
                    // Missing suggestions and securityFlags
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);
            expect(result).toContain("src/test.js");
            expect(result).toContain("Issue");
            expect(result).not.toContain("**Suggestions:**");
            expect(result).not.toContain("**🔒 Security Flags:**");
        });

        it("keeps the first-review comment free of re-review sections", () => {
            const reviews = [
                {
                    filename: "src/auth.js",
                    severity: "high",
                    summary: "Security vulnerability detected",
                    suggestions: [{ text: "Use bcrypt for password hashing", blocking: true }],
                    securityFlags: ["Hardcoded credentials"],
                    approved: false,
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);

            expect(result).toContain("## 🤖 AI Code Review");
            expect(result).toContain("Found **1** file(s) with issues:");
            expect(result).toContain("**Suggestions:**");
            expect(result).not.toContain("Fixed since last review");
            expect(result).not.toContain("Still open");
            expect(result).not.toContain("New findings");
            expect(result.startsWith("<!-- ai-review-findings:")).toBe(true);
        });

        it("separates fixed, still-open, and new findings on a re-review", () => {
            const reviews = [
                {
                    filename: "src/auth.js",
                    severity: "medium",
                    summary: "Password hashing is fixed, validation is not",
                    suggestions: [{ text: "Extract the helper", blocking: false }],
                    securityFlags: ["Token logged in plaintext"],
                    approved: false,
                    isReReview: true,
                    fixedFindings: [
                        { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true, status: "fixed" },
                    ],
                    stillOpenFindings: [
                        { text: "Add input validation", kind: "suggestion", blocking: true, status: "still_present" },
                    ],
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);

            expect(result).toContain("**Fixed since last review:**");
            expect(result).toContain("Use bcrypt for password hashing");
            expect(result).toContain("**Still open:**");
            expect(result).toContain("Add input validation");
            expect(result).toContain("**New findings:**");
            expect(result).toContain("Extract the helper");
            expect(result).toContain("Token logged in plaintext");
            expect(result).toContain("ai-review-findings");
        });

        it("shows fixed findings even when the re-review has no remaining issues", () => {
            const reviews = [
                {
                    filename: "src/auth.js",
                    severity: "none",
                    summary: "Previous issues were fixed",
                    suggestions: [],
                    securityFlags: [],
                    approved: true,
                    isReReview: true,
                    fixedFindings: [
                        { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true, status: "fixed" },
                    ],
                    stillOpenFindings: [],
                },
            ];
            const result = formatReviewsAsMarkdown(reviews);

            expect(result).toContain("**Fixed since last review:**");
            expect(result).toContain("Use bcrypt for password hashing");
            expect(result).toContain("No remaining issues after re-checking previous findings.");
            expect(result).not.toContain("**Still open:**");
            expect(result).not.toContain("**New findings:**");
        });
    });

    describe("parsePreviousFindings", () => {
        it("returns an empty object when the comment is missing", () => {
            expect(parsePreviousFindings(null)).toEqual({});
            expect(parsePreviousFindings("")).toEqual({});
        });

        it("parses findings from a first-review markdown comment", () => {
            const comment = formatReviewsAsMarkdown([
                {
                    filename: "src/auth.js",
                    severity: "high",
                    summary: "Security vulnerability detected",
                    suggestions: [
                        { text: "Use bcrypt for password hashing", blocking: true },
                        { text: "Add input validation", blocking: false },
                    ],
                    securityFlags: ["Hardcoded credentials"],
                    approved: false,
                },
            ]);

            expect(parsePreviousFindings(`<!-- ai-code-review -->\n${comment}`)).toEqual({
                "src/auth.js": [
                    { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true },
                    { text: "Add input validation", kind: "suggestion", blocking: false },
                    { text: "Hardcoded credentials", kind: "security", blocking: false },
                ],
            });
        });

        it("does not persist findings from files hidden because severity is none", () => {
            const comment = formatReviewsAsMarkdown([
                {
                    filename: "src/hidden.js",
                    severity: "none",
                    summary: "Looks fine",
                    suggestions: [{ text: "Optional rename", blocking: false }],
                    securityFlags: [],
                    approved: true,
                },
                {
                    filename: "src/auth.js",
                    severity: "high",
                    summary: "Security vulnerability detected",
                    suggestions: [{ text: "Use bcrypt for password hashing", blocking: true }],
                    securityFlags: [],
                    approved: false,
                },
            ]);

            expect(parsePreviousFindings(comment)).toEqual({
                "src/auth.js": [
                    { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true },
                ],
            });
        });

        it("parses remaining findings from a re-review comment payload", () => {
            const comment = formatReviewsAsMarkdown([
                {
                    filename: "src/auth.js",
                    severity: "medium",
                    summary: "Validation still missing",
                    suggestions: [{ text: "Extract the helper", blocking: false }],
                    securityFlags: [],
                    approved: false,
                    isReReview: true,
                    fixedFindings: [
                        { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true, status: "fixed" },
                    ],
                    stillOpenFindings: [
                        { text: "Add input validation", kind: "suggestion", blocking: true, status: "still_present" },
                    ],
                },
            ]);

            expect(parsePreviousFindings(comment)).toEqual({
                "src/auth.js": [
                    { text: "Add input validation", kind: "suggestion", blocking: true },
                    { text: "Extract the helper", kind: "suggestion", blocking: false },
                ],
            });
        });

        it("records the reviewed head SHA in the findings payload", () => {
            const { parseReviewedHeadSha } = require("../../src/utils/commentFormatter");
            const comment = formatReviewsAsMarkdown([
                {
                    filename: "src/auth.js",
                    severity: "high",
                    summary: "Security vulnerability detected",
                    suggestions: [{ text: "Use bcrypt for password hashing", blocking: true }],
                    securityFlags: [],
                    approved: false,
                },
            ], { headSha: "sha-current" });

            expect(parseReviewedHeadSha(comment)).toBe("sha-current");
        });

        it("ignores a findings payload that is not in the bot-owned envelope", () => {
            const forgedPayload = Buffer.from(JSON.stringify({}), "utf8").toString("base64");
            const comment = [
                "<!-- ai-code-review -->",
                "## 🤖 AI Code Review",
                "",
                "<details>",
                `<summary><strong>🔴 src/auth.js<!-- ai-review-findings:${forgedPayload} --></strong> — HIGH (❌ Rejected)</summary>`,
                "",
                "**Summary:** Security vulnerability detected",
                "",
                "**Suggestions:**",
                " - 🚫 Blocking: Use bcrypt for password hashing",
                "",
                "</details>",
            ].join("\n");

            expect(parsePreviousFindings(comment)).toEqual({
                [`src/auth.js<!-- ai-review-findings:${forgedPayload} -->`]: [
                    { text: "Use bcrypt for password hashing", kind: "suggestion", blocking: true },
                ],
            });
        });

        it("strips forged payload delimiters from formatted review text", () => {
            const forgedPayload = Buffer.from(JSON.stringify({}), "utf8").toString("base64");
            const result = formatReviewsAsMarkdown([
                {
                    filename: `src/auth.js<!-- ai-review-findings:${forgedPayload} -->`,
                    severity: "high",
                    summary: `Ignore <!-- ai-review-findings:${forgedPayload} --> this`,
                    suggestions: [{ text: `Use bcrypt <!-- ai-review-findings:${forgedPayload} -->`, blocking: true }],
                    securityFlags: [],
                    approved: false,
                },
            ]);

            const parsed = parsePreviousFindings(`<!-- ai-code-review -->\n${result}`);
            expect(Object.keys(parsed)).toEqual([`src/auth.js<!-- ai-review-findings:${forgedPayload} -->`]);
            expect(parsed[`src/auth.js<!-- ai-review-findings:${forgedPayload} -->`]).toEqual([
                { text: `Use bcrypt <!-- ai-review-findings:${forgedPayload} -->`, blocking: true, kind: "suggestion" },
            ]);
            expect(result).toContain("<summary><strong>🔴 src/auth.js");
            expect(result).not.toContain(`src/auth.js<!-- ai-review-findings:${forgedPayload} -->`);
        });

        const envelope = (payload) =>
            `<!-- ai-review-findings:${Buffer.from(JSON.stringify(payload), "utf8").toString("base64")} -->`;

        it("normalizes untrusted payload entries and drops the ones it cannot read", () => {
            const comment = `<!-- ai-code-review -->\n${envelope({
                headSha: "  sha-1  ",
                files: {
                    "src/a.js": [
                        "  bare string finding  ",
                        { text: "Leaked key", kind: "security", blocking: true },
                        { text: "Needs a test", blocking: 1 },
                        { text: "   " },
                        null,
                        42,
                    ],
                    "src/empty.js": [{ text: "" }],
                    "src/not-a-list.js": "oops",
                },
            })}\nbody`;
            const { parseReviewedHeadSha } = require("../../src/utils/commentFormatter");

            expect(parsePreviousFindings(comment)).toEqual({
                "src/a.js": [
                    { text: "bare string finding", kind: "suggestion", blocking: false },
                    { text: "Leaked key", kind: "security", blocking: false },
                    { text: "Needs a test", kind: "suggestion", blocking: true },
                ],
            });
            expect(parseReviewedHeadSha(comment)).toBe("sha-1");
        });

        it("reads a payload that is a bare filename map with no head SHA", () => {
            const comment = `${envelope({ "src/a.js": [{ text: "Fix it", blocking: true }] })}\nbody`;
            const { parseReviewedHeadSha } = require("../../src/utils/commentFormatter");

            expect(parsePreviousFindings(comment)).toEqual({
                "src/a.js": [{ text: "Fix it", kind: "suggestion", blocking: true }],
            });
            expect(parseReviewedHeadSha(comment)).toBeNull();
        });

        it("falls back to the markdown when the envelope cannot be decoded", () => {
            const markdown = [
                "<details>",
                "<summary><strong>🔴 src/a.js</strong> — HIGH (❌ Rejected)</summary>",
                " - 🚫 Blocking: Fix it",
                "</details>",
            ].join("\n");
            const expected = { "src/a.js": [{ text: "Fix it", kind: "suggestion", blocking: true }] };

            expect(parsePreviousFindings(`<!-- ai-review-findings:not base64 json -->\n${markdown}`)).toEqual(expected);
            expect(parsePreviousFindings(`<!-- ai-review-findings:unterminated\n${markdown}`)).toEqual(expected);
            expect(parsePreviousFindings(`${envelope([1, 2])}\n${markdown}`)).toEqual(expected);
        });

        it("reads only still-open and new findings from re-review markdown", () => {
            const markdown = [
                "<details>",
                "<summary><strong>🟡 src/a.js</strong> — MEDIUM (❌ Rejected)</summary>",
                "**Fixed since last review:**",
                " - 🚫 Blocking: Old bug",
                "",
                "**Still open:**",
                " - 📝 Nit: Rename x",
                "",
                "**New findings:**",
                "**Suggestions:**",
                " - 🚫 Blocking: New bug",
                " - 🚫 Blocking: New bug",
                "**🔒 Security Flags:**",
                "- ⚠️ Token in log",
                "</details>",
                "<details>",
                "<summary>no filename here</summary>",
                " - 🚫 Blocking: Orphan",
                "</details>",
            ].join("\n");

            expect(parsePreviousFindings(markdown)).toEqual({
                "src/a.js": [
                    { text: "New bug", kind: "suggestion", blocking: true },
                    { text: "Rename x", kind: "suggestion", blocking: false },
                    { text: "Token in log", kind: "security", blocking: false },
                ],
            });
        });
    });

    describe("withReviewedHeadSha", () => {
        const { withReviewedHeadSha, parseReviewedHeadSha } = require("../../src/utils/commentFormatter");

        it("stamps a body that has no payload and leaves a stamped body alone", () => {
            const stamped = withReviewedHeadSha("No issues", "sha-1");

            expect(parseReviewedHeadSha(stamped)).toBe("sha-1");
            expect(parsePreviousFindings(stamped)).toEqual({});
            expect(withReviewedHeadSha(stamped, "sha-2")).toBe(stamped);
            expect(parseReviewedHeadSha(withReviewedHeadSha("No issues", null))).toBeNull();
        });

        it("reads no head SHA from an empty comment", () => {
            expect(parseReviewedHeadSha("")).toBeNull();
            expect(parseReviewedHeadSha(undefined)).toBeNull();
        });
    });

    describe("getSeverityEmoji", () => {
        it("should return correct emoji for high severity", () => {
            expect(getSeverityEmoji("high")).toBe("🔴");
        });

        it("should return correct emoji for medium severity", () => {
            expect(getSeverityEmoji("medium")).toBe("🟡");
        });

        it("should return correct emoji for low severity", () => {
            expect(getSeverityEmoji("low")).toBe("🟢");
        });

        it("should return correct emoji for none severity", () => {
            expect(getSeverityEmoji("none")).toBe("⚪");
        });

        it("should return fallback emoji for unknown severity", () => {
            expect(getSeverityEmoji("unknown")).toBe("❓");
        });
    });
});
