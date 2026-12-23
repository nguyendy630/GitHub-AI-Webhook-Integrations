const logger = require("../utils/logger");
const { OpenAI } = require("openai");

class AIReviewer {
    constructor() {
        if (!process.env.OPENAI_API_KEY) {
            throw new Error("OPENAI_API_KEY is required.");
        }
        this.ai = new OpenAI();
        this.apiKey = process.env.OPENAI_API_KEY;
        this.model = process.env.REVIEW_MODEL || 'gpt-5.4-nano';
        logger.info("AIReviewer initialized.", { model: this.model });
    }

    /**
     * Builds a prompt for the AI Reviewer based on the file and its diff analysis.
     * @param {object} file
     * @param {object} analysis
     * @param {Array<object>} [previousFindings]
     * @returns {string} prompt
     */
    buildReviewPrompt(file, analysis, previousFindings = []) {
        const findings = this._normalizePreviousFindings(previousFindings);
        const previousFindingsSection = findings.length > 0
            ? this._buildPreviousFindingsSection(findings)
            : "";
        const outputFormat = findings.length > 0
            ? this._reReviewOutputFormat()
            : this._firstReviewOutputFormat();

        const prompt = `
            You are a senior software engineer performing a code review. You will be provided with a CL for the files. Your task is to review the given pull request abided by the following criteria:

            ## Criteria:
            Design: Is the code well-designed and appropriate for your system?
            Functionality: Does the code behave as the author likely intended? Is the way the code behaves good for its users?
            Complexity: Could the code be made simpler? Would another developer be able to easily understand and use this code when they come across it in the future?
            Tests: Does the code have correct and well-designed automated tests?
            Naming: Did the developer choose clear names for variables, classes, methods, etc.?
            Comments: Are the comments clear and useful?
            Style: If provided does it align with the style guide? If not, is it still clear and readable?
            Documentation: Did the developer also update relevant documentation?

            ## Instructions:
            - Favour blocking false: does this change improve code health versus the current state? It does not need to be perfect.
            - Favour blocking true: if there is a correctness bug, security vulnerability, or the change actively degrades code health.
            - Style/naming/preference points are "nits" — never block on these alone.

            ## File:
            ${JSON.stringify(file, null, 2)}

            ## Diff Analysis:
            ${JSON.stringify(analysis, null, 2)}

${previousFindingsSection}            ## Output Format (IMPORTANT):
            Respond ONLY with valid JSON. No markdown, no explanation, no backticks.
            Use exactly this structure:
            ${outputFormat}
        `
        return prompt;
    }

    /**
     * Output schema used on a first review, kept identical to the original prompt.
     * @returns {string}
     */
    _firstReviewOutputFormat() {
        return `{
                "severity": "low" | "medium" | "high" | "none",
                "summary": "A brief summary that follows the criteria",
                "patch" : "Optional: If you have a suggested patch, include it here. Otherwise, leave this field empty.",
                "securityFlags": ["...", "..."],
                "suggestions": [
                    {
                        "text": "...",
                        "blocking": true | false,
                    }
                ]
            }`;
    }

    /**
     * Output schema used when previous findings must be marked fixed or still present.
     * @returns {string}
     */
    _reReviewOutputFormat() {
        return `{
                "severity": "low" | "medium" | "high" | "none",
                "summary": "A brief summary that follows the criteria",
                "patch" : "Optional: If you have a suggested patch, include it here. Otherwise, leave this field empty.",
                "securityFlags": ["...", "..."],
                "suggestions": [
                    {
                        "text": "...",
                        "blocking": true | false,
                    }
                ],
                "previousFindings": [
                    {
                        "id": 1,
                        "status": "fixed" | "still_present"
                    }
                ]
            }`;
    }

    /**
     * Builds the previous-findings section included only on re-review prompts.
     * @param {Array<object>} findings
     * @returns {string}
     */
    _buildPreviousFindingsSection(findings) {
        const listedFindings = findings.map((finding, index) => {
            const kind = finding.kind === "security" ? "security" : "suggestion";
            const blocking = finding.blocking ? "blocking" : "nit";
            return `${index + 1}. [${kind}, ${blocking}] ${finding.text}`;
        }).join("\n            ");

        return `
            ## Previous findings:
            These findings were reported for this file in the last review. For each one, decide whether it is fixed or still present in the current code.
            ${listedFindings}

            ## Re-review instructions:
            - Mark every previous finding as "fixed" or "still_present".
            - Put only newly discovered issues in suggestions and securityFlags.
            - Do not repeat a previous finding as a new suggestion.
`;
    }

    /**
     * Keeps previous findings in a predictable { text, kind, blocking } shape.
     * @param {*} previousFindings
     * @returns {Array<{text: string, kind: string, blocking: boolean}>}
     */
    _normalizePreviousFindings(previousFindings) {
        if (!Array.isArray(previousFindings)) {
            return [];
        }

        return previousFindings.map((finding) => {
            if (typeof finding === "string" && finding.trim()) {
                return { text: finding.trim(), kind: "suggestion", blocking: false };
            }
            if (!finding || typeof finding !== "object" || typeof finding.text !== "string" || !finding.text.trim()) {
                return null;
            }
            const kind = finding.kind === "security" ? "security" : "suggestion";
            return {
                text: finding.text.trim(),
                kind,
                // Security flags do not affect first-review approval, so they stay
                // non-blocking on re-review as well.
                blocking: kind === "security" ? false : Boolean(finding.blocking),
            };
        }).filter(Boolean);
    }

    /**
     * Reviews a file using OpenAI.
     * @param {object} file
     * @param {object} analysis
     * @param {Array<object>} [previousFindings]
     * @returns {object} structured review
     */
    async reviewCode(file, analysis, previousFindings = []) {
        try {
            const prompt = this.buildReviewPrompt(file, analysis, previousFindings);

            const response = await this.ai.responses.create({
                model: this.model,
                input: prompt,
            })

            if (!response.output_text) {
                logger.warn("Empty response from OpenAI", { filename: file.filename });
                return this._fallbackReview(file.filename, previousFindings);
            }

            return this.parseReview(response.output_text, file.filename, previousFindings);

        } catch (error) {
            logger.error("Error during AI review", { error: error });
            return this._fallbackReview(file.filename, previousFindings);
        }
    }

    /**
     * Safe fallback review object when Gemini fails or returns empty.
     * @param {string} filename
     * @param {Array<object>} [previousFindings]
     * @returns {object}
     */
    _fallbackReview(filename, previousFindings = []) {
        const findings = this._normalizePreviousFindings(previousFindings);
        const fallback = {
            filename,
            severity: "none",
            summary: "Review could not be generated for this file.",
            suggestions: [],
            securityFlags: [],
            approved: false,
            reviewFailed: true,
        };

        if (findings.length > 0) {
            fallback.isReReview = true;
            fallback.fixedFindings = [];
            fallback.stillOpenFindings = findings;
        }

        return fallback;
    }

    /**
     * Drops any suggestion entries that don't match the expected { text, blocking } shape
     * rather than trusting the model's output as-is.
     * @param {*} suggestions
     * @param {string} filename
     * @returns {Array<{text: string, blocking: boolean}>}
     */
    _normalizeSuggestions(suggestions, filename) {
        if (!Array.isArray(suggestions)) return [];

        return suggestions.filter((s) => {
            const valid = s && typeof s === "object" && typeof s.text === "string" && typeof s.blocking === "boolean";
            if (!valid) {
                logger.warn("Dropping malformed suggestion from AI review", { filename, suggestion: s });
            }
            return valid;
        });
    }

    /**
     * Parses the AI review response into a structured format.
     * @param {string} reviewText
     * @param {string} filename
     * @param {Array<object>} [previousFindings]
     * @returns {object}
     */
    parseReview(reviewText, filename, previousFindings = []) {
        const findings = this._normalizePreviousFindings(previousFindings);

        try {
            // Removing markdown fencing if it is present.
            let review = reviewText.replace(/```json|```/g, '').replace(/```/g, "").trim();
            review = JSON.parse(review);


            // Basic validation of the reviewText structure (Severity and Summary are required)
            if (!review || typeof review !== "object" || !review.severity || !review.summary) {
                logger.warn("Invalid reviewText format from OpenAI", { filename, reviewText });
                return this._fallbackReview(filename, findings);
            }

            const suggestions = this._dedupeNewSuggestions(
                this._normalizeSuggestions(review.suggestions, filename),
                findings
            );
            const rawSecurityFlags = Array.isArray(review.securityFlags) ? review.securityFlags : [];
            const securityFlags = findings.length > 0
                ? this._dedupeNewSecurityFlags(rawSecurityFlags, findings)
                : rawSecurityFlags;
            const previousResults = this._resolvePreviousFindingResults(review.previousFindings, findings);
            const stillOpenFindings = previousResults.filter((finding) => finding.status === "still_present");
            const fixedFindings = previousResults.filter((finding) => finding.status === "fixed");
            const hasBlockingSuggestion = suggestions.some(s => s.blocking === true);
            const hasStillOpenBlocking = stillOpenFindings.some(
                (finding) => finding.kind !== "security" && finding.blocking === true
            );

            const parsed = {
                filename,
                severity: review.severity,
                summary: review.summary,
                suggestions,
                securityFlags,
                // Fail closed: a "high" severity review is never auto-approved, even if the
                // model forgot to mark any individual suggestion as blocking.
                approved: review.severity !== "high" && !hasBlockingSuggestion && !hasStillOpenBlocking
            };

            if (findings.length > 0) {
                parsed.isReReview = true;
                parsed.fixedFindings = fixedFindings;
                parsed.stillOpenFindings = stillOpenFindings;
            }

            return parsed;

        } catch (error) {
            logger.error("Failed to parse AI reviewText response", { error: error.message, filename });
            return this._fallbackReview(filename, findings);
        }
    }

    /**
     * Marks each previous finding as fixed or still present.
     * Unmentioned findings stay open so a partial model response cannot hide them.
     * @param {*} modelResults
     * @param {Array<object>} previousFindings
     * @returns {Array<object>}
     */
    _resolvePreviousFindingResults(modelResults, previousFindings) {
        const statusById = new Map();

        if (Array.isArray(modelResults)) {
            modelResults.forEach((item) => {
                if (!item || typeof item !== "object") {
                    return;
                }
                if (item.status !== "fixed" && item.status !== "still_present") {
                    return;
                }
                if (Number.isInteger(item.id)) {
                    statusById.set(item.id, item.status);
                }
            });
        }

        return previousFindings.map((finding, index) => {
            const status = statusById.get(index + 1) || "still_present";
            return { ...finding, status };
        });
    }

    /**
     * Drops new suggestions that simply restate a previous finding.
     * @param {Array<object>} suggestions
     * @param {Array<object>} previousFindings
     * @returns {Array<object>}
     */
    _dedupeNewSuggestions(suggestions, previousFindings) {
        if (previousFindings.length === 0) {
            return suggestions;
        }

        const previousTexts = new Set(previousFindings.map((finding) => this.normalizeFindingText(finding.text)));
        return suggestions.filter((suggestion) => !previousTexts.has(this.normalizeFindingText(suggestion.text)));
    }

    /**
     * Drops new security flags that simply restate a previous finding.
     * @param {Array<*>} securityFlags
     * @param {Array<object>} previousFindings
     * @returns {Array<string>}
     */
    _dedupeNewSecurityFlags(securityFlags, previousFindings) {
        const flags = securityFlags.filter((flag) => typeof flag === "string" && flag.trim());
        if (previousFindings.length === 0) {
            return flags;
        }

        const previousTexts = new Set(previousFindings.map((finding) => this.normalizeFindingText(finding.text)));
        return flags.filter((flag) => !previousTexts.has(this.normalizeFindingText(flag)));
    }

    /**
     * Normalizes finding text so trivial rewording does not duplicate a still-open item.
     * @param {string} text
     * @returns {string}
     */
    normalizeFindingText(text) {
        return typeof text === "string" ? text.trim().replace(/\s+/g, " ").toLowerCase() : "";
    }

    /**
     * Decides which files from getPRFiles() should be reviewed by the AI.
     * @param {*} file from getPRFiles() method.
     * @returns {boolean}
     */
    shouldReviewFile(file) {
        const skipFiles = ["package-lock.json", "yarn.lock"];
        const skipExtensions = [".min.js", ".map", ".lock"];

        if (!file.patch) return false;
        if (file.additions === 0) return false;
        if (skipFiles.includes(file.filename)) return false;
        if (skipExtensions.some(ext => file.filename.endsWith(ext))) return false;

        return true;
    }
}

module.exports = AIReviewer;
