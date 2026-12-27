# How a webhook becomes a pull request comment

This document follows one `pull_request` webhook from GitHub to the review comment and the inline review, and explains why the work is split between the HTTP server and a queue worker.

## Flow

1. GitHub sends `POST /api/webhooks` when a pull request is opened, reopened, or synchronized.
2. `src/server.js` keeps the raw request body, and `src/webhooks/verifySignature.js` checks its HMAC-SHA256 signature against `GH_WEBHOOK`. A request without a valid signature gets a 400 or 401 response and stops there.
3. The server responds 200 to GitHub, then calls `handleEvent()` in `src/webhooks/handler.js`.
4. `handleEvent()` reads the owner, repository, pull request number, and head commit, then adds a job to the `pr-review` BullMQ queue in `src/queue/reviewQueue.js`.
5. The worker in `src/queue/reviewWorker.js` takes the job, reads the previous findings from the existing review comment with `parsePreviousFindings()` in `src/utils/commentFormatter.js`, and fetches the changed files with `getPRFiles()` from `src/services/services.js`.
6. The worker drops files without a patch, and files that `shouldReviewFile()` in `src/services/aiReviewer.js` rejects unless they have previous findings.
7. For each remaining file, in parallel, `analyzeDiff()` in `src/services/diffParser.js` summarizes the patch, and `reviewCode()` in `src/services/aiReviewer.js` sends the file, the summary, and the file's previous findings to OpenAI. The model marks each previous finding fixed or still present, and can give a suggestion a line number. `parseReview()` removes a line number that is not an added or context line of the patch, and keeps the suggestion.
8. `formatReviewsAsMarkdown()` in `src/utils/commentFormatter.js` renders the results, with fixed, still-open, and new findings on a re-review. A hidden payload at the top of the comment records the open findings and the reviewed head commit for the next review. Findings on a file that left the pull request count as fixed.
9. `postPRComment()` in `src/services/services.js` creates the summary comment, or updates the existing one. The summary comment lists every finding, including the ones that step 10 places inline.
10. `formatInlineComments()` in `src/utils/commentFormatter.js` turns each new suggestion that has a line number into an inline comment. If there is at least one, `ensureInlineReview()` in `src/services/services.js` creates one pull request review on the reviewed commit that holds all of them. Suggestions without a line, security flags, and still-open previous findings appear only in the summary comment. If the review cannot be created, the worker logs the error and the job still completes.

## Why the work is split

GitHub expects a fast response to a webhook delivery. A review calls GitHub and OpenAI once per file and can take longer than GitHub waits. The server therefore responds first and gives the work to a queue. Redis keeps the job if the process restarts, and BullMQ retries a failed job up to 3 times with exponential backoff.

Because a job can run more than once, each step is safe to repeat:

- The job ID includes the head commit, so a redelivered webhook for the same commit does not start a second review.
- The worker checks the head commit again before it posts. If the pull request moved on during the review, the worker drops the stale review and comment.
- The review comment carries a hidden marker. A later review updates that comment instead of adding a new one.
- The inline review carries its own hidden marker. A retry that finds that review on the same commit does not create another one. GitHub cannot delete a submitted review, so there is no cleanup of duplicates.
- The inline review is created only after the summary comment is posted. A retry can get different findings from the model, so an inline review from an attempt whose summary failed could contradict the later summary. The trade-off is that if a job stops between the two posts, the inline comments can be lost, because the retry reads the findings back from the summary without line numbers. The summary comment still has every finding.
- Jobs for the same pull request run one at a time in a process. Jobs in two worker processes can each create an inline review for the same commit, so run one worker process. A job does not overwrite a review comment that changed while it ran, unless that comment was written for an older head commit.

## Configuration

`src/config.js` reads and validates every environment variable once, at startup. It is the list of variables, their defaults, and which ones are required.
