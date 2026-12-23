const logger = require("../utils/logger");
const { OpenAI } = require("openai");
const { config } = require("../config");
const { buildReviewPrompt } = require("./reviewPrompt");

const SEVERITIES = ["none", "low", "medium", "high"];

const client = new OpenAI({ apiKey: config.openaiApiKey });
logger.info("AIReviewer initialized.", { model: config.reviewModel });

/**
 * Reviews a file using OpenAI.
 * @param {object} file
 * @param {object} analysis
 * @returns {object} structured review
 */
async function reviewCode(file, analysis) {
    try {
        const prompt = buildReviewPrompt(file, analysis);

        const response = await client.responses.create({
            model: config.reviewModel,
            input: prompt,
        })

        if (!response.output_text) {
            logger.warn("Empty response from OpenAI", { filename: file.filename });
            return fallbackReview(file.filename);
        }

        return parseReview(response.output_text, file.filename);

    } catch (error) {
        logger.error("Error during AI review", { error: error });
        return fallbackReview(file.filename);
    }
}

/**
 * Safe fallback review object when OpenAI fails or returns empty.
 * @param {string} filename
 * @returns {object}
 */
function fallbackReview(filename) {
    return {
        filename,
        severity: "none",
        summary: "Review could not be generated for this file.",
        suggestions: [],
        securityFlags: [],
        approved: false,
        reviewFailed: true,
    }
}

/**
 * Drops any suggestion entries that don't match the expected { text, blocking } shape
 * rather than trusting the model's output as-is.
 * @param {*} suggestions
 * @param {string} filename
 * @returns {Array<{text: string, blocking: boolean}>}
 */
function normalizeSuggestions(suggestions, filename) {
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
 * @returns {object}
 */
function parseReview(reviewText, filename) {
    try {
        // Removing markdown fencing if it is present.
        let review = reviewText.replace(/```json|```/g, '').replace(/```/g, "").trim();
        review = JSON.parse(review);


        const isObject = review !== null && typeof review === "object" && !Array.isArray(review);
        const severity = isObject && typeof review.severity === "string"
            ? review.severity.trim().toLowerCase()
            : null;
        const summary = isObject && typeof review.summary === "string" ? review.summary.trim() : "";

        if (!SEVERITIES.includes(severity) || !summary) {
            logger.warn("Invalid reviewText format from OpenAI", { filename, reviewText });
            return fallbackReview(filename);
        }

        const suggestions = normalizeSuggestions(review.suggestions, filename);
        const hasBlockingSuggestion = suggestions.some(s => s.blocking === true);

        return {
            filename,
            severity,
            summary,
            suggestions,
            securityFlags: Array.isArray(review.securityFlags)
                ? review.securityFlags.filter(flag => typeof flag === "string")
                : [],
            // Fail closed: a "high" severity review is never auto-approved, even if the
            // model forgot to mark any individual suggestion as blocking.
            approved: severity !== "high" && !hasBlockingSuggestion
        }

    } catch (error) {
        logger.error("Failed to parse AI reviewText response", { error: error.message, filename });
        return fallbackReview(filename);
    }
}

/**
 * Decides which files from getPRFiles() should be reviewed by the AI.
 * @param {*} file from getPRFiles() method.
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
