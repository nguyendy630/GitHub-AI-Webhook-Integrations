// Shared JSDoc types for module boundaries. Import with
// `/** @typedef {import("../types").ReviewJobData} ReviewJobData */`.

/**
 * Payload of a `pr-review` BullMQ job, written by webhooks/handler queueReview()
 * and read by the review worker.
 * @typedef {object} ReviewJobData
 * @property {string} owner
 * @property {string} repo
 * @property {number} prNumber
 */

/** @typedef {"none" | "low" | "medium" | "high"} ReviewSeverity */

/**
 * @typedef {object} ReviewSuggestion
 * @property {string} text
 * @property {boolean} blocking
 */

/**
 * Per-file result of aiReviewer.reviewCode().
 * @typedef {object} AIReviewResult
 * @property {string} filename
 * @property {ReviewSeverity} severity
 * @property {string} summary
 * @property {ReviewSuggestion[]} suggestions
 * @property {string[]} securityFlags
 * @property {boolean} approved
 * @property {true} [reviewFailed] Set only on the fallback result when the model call or parse failed.
 */

module.exports = {};
