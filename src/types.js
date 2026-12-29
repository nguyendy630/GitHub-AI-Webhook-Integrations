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
 * @property {number} [line] New-side line number, always an added or context line of the file's patch.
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
 * @property {true} [isReReview] Set when the file had findings from the previous review.
 * @property {ResolvedFinding[]} [fixedFindings] Previous findings the model marked fixed. Set with isReReview.
 * @property {ResolvedFinding[]} [stillOpenFindings] Previous findings still present. Set with isReReview.
 */

/**
 * A finding from the previous review comment, as parsePreviousFindings() returns it.
 * Security flags never block approval, so a security finding is never blocking.
 * @typedef {{text: string, kind: "suggestion", blocking: boolean} | {text: string, kind: "security", blocking: false}} PreviousFinding
 */

/** @typedef {"fixed" | "still_present"} FindingStatus */

/** @typedef {PreviousFinding & {status: FindingStatus}} ResolvedFinding */

/**
 * Previous findings keyed by the filename they were reported on.
 * @typedef {Record<string, PreviousFinding[]>} PreviousFindingsByFile
 */

/**
 * What the author says the change is for, passed to the review prompt.
 * @typedef {object} ReviewIntent
 * @property {string} [title] The pull request title.
 * @property {string[]} commitSubjects Commit subjects, oldest first. May be empty.
 */

/**
 * A changed file as returned by services getPRFiles().
 * @typedef {object} PRFile
 * @property {string} filename
 * @property {string} status
 * @property {number} additions
 * @property {number} deletions
 * @property {number} changes
 * @property {string} [patch] Absent for binary or very large diffs.
 * @property {string} blobUrl
 * @property {string} rawUrl
 * @property {string} [previousFilename]
 */

/**
 * PR details as returned by services getPullRequest().
 * @typedef {object} PullRequestInfo
 * @property {number} number
 * @property {string} title
 * @property {string | null} body
 * @property {string} state
 * @property {string} author
 * @property {string} baseBranch
 * @property {string} headBranch
 * @property {string} baseSha
 * @property {string} headSha
 * @property {number} additions
 * @property {number} deletions
 * @property {number} changedFiles
 * @property {boolean | null} mergeable
 * @property {string} url
 */

/**
 * The fields of a GitHub issue comment this app reads.
 * @typedef {object} GitHubComment
 * @property {number} id
 * @property {string} [body]
 * @property {string} [updated_at]
 * @property {{login?: string, type?: string} | null} [user]
 */

/**
 * One finding placed on a new-side line of the pull request diff.
 * @typedef {object} InlineComment
 * @property {string} path
 * @property {number} line
 * @property {string} body
 */

/**
 * The fields of a GitHub pull request review this app reads.
 * @typedef {object} GitHubReview
 * @property {number} id
 * @property {string} body
 * @property {string | null} commit_id
 * @property {{login?: string, type?: string} | null} user
 */

/**
 * One added or deleted line from a unified diff, numbered on its own side.
 * @typedef {object} DiffLine
 * @property {number} lineNumber
 * @property {string} content
 */

/**
 * The fields of a GitHub `pull_request` webhook payload this app reads.
 * Signed by GitHub but not shape-checked; handleEvent logs any TypeError.
 * @typedef {object} PullRequestEventPayload
 * @property {string} action
 * @property {{number: number, title: string, body: string | null, head: {sha: string}}} pull_request
 * @property {{name: string, full_name: string, owner: {login: string}}} repository
 */

/**
 * The fields of a GitHub `pull_request_review` webhook payload this app reads.
 * @typedef {object} PullRequestReviewEventPayload
 * @property {{state: string, user: {login: string}}} review
 * @property {{number: number}} pull_request
 */

module.exports = {};
