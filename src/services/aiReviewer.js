const logger = require("../utils/logger");
const { OpenAI } = require("openai");
const { config } = require("../config");
const { getCommentableLines } = require("./diffParser");
const { buildReviewPrompt } = require("./reviewPrompt");

/** @typedef {import("../types").AIReviewResult} AIReviewResult */
/** @typedef {import("../types").ReviewSeverity} ReviewSeverity */
/** @typedef {import("../types").ReviewSuggestion} ReviewSuggestion */
/** @typedef {import("../types").PRFile} PRFile */
/** @typedef {import("../types").PreviousFinding} PreviousFinding */
/** @typedef {import("../types").ResolvedFinding} ResolvedFinding */
/** @typedef {import("../types").FindingStatus} FindingStatus */

/** @type {readonly string[]} */
const SEVERITIES = ["none", "low", "medium", "high"];

/**
 * @param {string} value
 * @returns {value is ReviewSeverity}
 */
function isSeverity(value) {
    return SEVERITIES.includes(value);
}

/**
 * @param {unknown} value
 * @returns {value is FindingStatus}
 */
function isFindingStatus(value) {
    return value === "fixed" || value === "still_present";
}

const client = new OpenAI({ apiKey: config.openaiApiKey });
logger.info("AIReviewer initialized.", { model: config.reviewModel });

/**
 * Reviews a file using OpenAI. Passing the file's previous findings asks the
 * model to mark each one fixed or still present.
 * @param {PRFile & {patch: string}} file
 * @param {object} analysis
 * @param {PreviousFinding[]} [previousFindings]
 * @param {import("../types").ReviewIntent} [intent]
 * @returns {Promise<AIReviewResult>}
 */
async function reviewCode(file, analysis, previousFindings = [], intent) {
    try {
        const prompt = buildReviewPrompt(file, analysis, previousFindings, intent);

        const response = await client.responses.create({
            model: config.reviewModel,
            input: prompt,
        })

        if (!response.output_text) {
            logger.warn("Empty response from OpenAI", { filename: file.filename });
            return fallbackReview(file.filename, previousFindings);
        }

        return parseReview(response.output_text, file.filename, previousFindings, getCommentableLines(file.patch));

    } catch (error) {
        logger.error("Error during AI review", { error: error });
        return fallbackReview(file.filename, previousFindings);
    }
}

/**
 * Safe fallback review object when OpenAI fails or returns empty.
 * Previous findings stay open, since nothing showed they were fixed.
 * @param {string} filename
 * @param {PreviousFinding[]} [previousFindings]
 * @returns {AIReviewResult}
 */
function fallbackReview(filename, previousFindings = []) {
    /** @type {AIReviewResult} */
    const fallback = {
        filename,
        severity: "none",
        summary: "Review could not be generated for this file.",
        suggestions: [],
        securityFlags: [],
        approved: false,
        reviewFailed: true,
    };

    if (previousFindings.length > 0) {
        fallback.isReReview = true;
        fallback.fixedFindings = [];
        fallback.stillOpenFindings = previousFindings.map((finding) => ({ ...finding, status: "still_present" }));
    }

    return fallback;
}

/**
 * Drops any suggestion entries that don't match the expected { text, blocking } shape
 * rather than trusting the model's output as-is.
 * @param {*} suggestions
 * @param {string} filename
 * @param {Set<number>} commentableLines
 * @returns {ReviewSuggestion[]}
 */
function normalizeSuggestions(suggestions, filename, commentableLines) {
    if (!Array.isArray(suggestions)) return [];

    return suggestions.filter((s) => {
        const valid = s && typeof s === "object" && typeof s.text === "string" && typeof s.blocking === "boolean";
        if (!valid) {
            logger.warn("Dropping malformed suggestion from AI review", { filename, suggestion: s });
        }
        return valid;
    }).map(({ line, ...suggestion }) => {
        if (commentableLines.has(line)) return { ...suggestion, line };
        if (line !== undefined && line !== null) {
            logger.warn("Dropping invalid suggestion line from AI review", { filename, line });
        }
        return suggestion;
    });
}

/**
 * Normalizes finding text so trivial rewording does not duplicate a still-open item.
 * @param {string} text
 * @returns {string}
 */
function normalizeFindingText(text) {
    return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Marks each previous finding with the status the model gave its 1-based id.
 * Unmentioned findings stay open so a partial model response cannot hide them.
 * @param {unknown} modelResults
 * @param {PreviousFinding[]} previousFindings
 * @returns {ResolvedFinding[]}
 */
function resolvePreviousFindings(modelResults, previousFindings) {
    /** @type {Map<number, FindingStatus>} */
    const statusById = new Map();

    if (Array.isArray(modelResults)) {
        modelResults.forEach((item) => {
            if (item && typeof item === "object" && Number.isInteger(item.id) && isFindingStatus(item.status)) {
                statusById.set(item.id, item.status);
            }
        });
    }

    return previousFindings.map((finding, index) => ({
        ...finding,
        status: statusById.get(index + 1) || "still_present",
    }));
}

/**
 * Parses the AI review response into a structured format.
 * @param {string} reviewText
 * @param {string} filename
 * @param {PreviousFinding[]} [previousFindings]
 * @param {Set<number>} [commentableLines]
 * @returns {AIReviewResult}
 */
function parseReview(reviewText, filename, previousFindings = [], commentableLines = new Set()) {
    try {
        // Removing markdown fencing if it is present.
        const parsed = JSON.parse(reviewText.replace(/```json|```/g, "").trim());
        /** @type {Record<string, unknown>} */
        const review = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
        const severity = typeof review.severity === "string" ? review.severity.trim().toLowerCase() : "";
        const summary = typeof review.summary === "string" ? review.summary.trim() : "";

        if (!isSeverity(severity) || !summary) {
            logger.warn("Invalid reviewText format from OpenAI", { filename, reviewText });
            return fallbackReview(filename, previousFindings);
        }

        // A re-review reports only new issues; drop any that restate a previous finding.
        const previousTexts = new Set(previousFindings.map((finding) => normalizeFindingText(finding.text)));
        const isNew = (/** @type {string} */ text) => !previousTexts.has(normalizeFindingText(text));

        const suggestions = normalizeSuggestions(review.suggestions, filename, commentableLines)
            .filter((s) => isNew(s.text));
        const securityFlags = Array.isArray(review.securityFlags)
            ? review.securityFlags.filter((flag) => typeof flag === "string" && flag.trim() && isNew(flag))
            : [];
        const hasBlockingSuggestion = suggestions.some(s => s.blocking === true);

        const resolved = resolvePreviousFindings(review.previousFindings, previousFindings);
        const stillOpenFindings = resolved.filter((finding) => finding.status === "still_present");
        // Security findings are never blocking, so an open one does not reject the file.
        const hasStillOpenBlocking = stillOpenFindings.some((finding) => finding.blocking);

        /** @type {AIReviewResult} */
        const result = {
            filename,
            severity,
            summary,
            suggestions,
            securityFlags,
            // Fail closed: a "high" severity review is never auto-approved, even if the
            // model forgot to mark any individual suggestion as blocking.
            approved: severity !== "high" && !hasBlockingSuggestion && !hasStillOpenBlocking
        };

        if (previousFindings.length > 0) {
            result.isReReview = true;
            result.fixedFindings = resolved.filter((finding) => finding.status === "fixed");
            result.stillOpenFindings = stillOpenFindings;
        }

        return result;

    } catch (error) {
        logger.error("Failed to parse AI reviewText response", { error: error.message, filename });
        return fallbackReview(filename, previousFindings);
    }
}

/**
 * Decides which files from getPRFiles() should be reviewed by the AI.
 * @param {PRFile} file
 * @returns {boolean}
 */
function shouldReviewFile(file) {
    const skipFiles = ["package-lock.json", "yarn.lock"];
    const skipExtensions = [".min.js", ".map", ".lock"];

    if (!file.patch) return false;
    if (file.additions === 0) return false;
    if (skipFiles.includes(file.filename)) return false;
    if (skipExtensions.some(ext => file.filename.endsWith(ext))) return false;

    return true;
}

module.exports = {
    reviewCode,
    parseReview,
    shouldReviewFile,
};
