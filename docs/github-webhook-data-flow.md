# How a webhook becomes a pull request comment

This document follows one `pull_request` webhook from GitHub to the review comment, and explains why the work is split between the HTTP server and a queue worker.

## Flow

1. GitHub sends `POST /api/webhooks` when a pull request is opened, reopened, or synchronized.
2. `src/server.js` keeps the raw request body, and `src/webhooks/verifySignature.js` checks its HMAC-SHA256 signature against `GH_WEBHOOK`. A request without a valid signature gets a 400 or 401 response and stops there.
3. The server responds 200 to GitHub, then calls `handleEvent()` in `src/webhooks/handler.js`.
4. `handleEvent()` reads the owner, repository, pull request number, and head commit, then adds a job to the `pr-review` BullMQ queue in `src/queue/reviewQueue.js`.
5. The worker in `src/queue/reviewWorker.js` takes the job and fetches the changed files with `getPRFiles()` from `src/services/services.js`.
6. The worker drops files without a patch and files that `shouldReviewFile()` in `src/services/aiReviewer.js` rejects.
7. For each remaining file, in parallel, `analyzeDiff()` in `src/services/diffParser.js` summarizes the patch, and `reviewCode()` in `src/services/aiReviewer.js` sends the file and the summary to OpenAI.
8. `formatReviewsAsMarkdown()` in `src/utils/commentFormatter.js` renders the results.
9. `postPRComment()` in `src/services/services.js` creates the review comment, or updates the existing one.

## Why the work is split

GitHub expects a fast response to a webhook delivery. A review calls GitHub and OpenAI once per file and can take longer than GitHub waits. The server therefore responds first and gives the work to a queue. Redis keeps the job if the process restarts, and BullMQ retries a failed job up to 3 times with exponential backoff.

Because a job can run more than once, each step is safe to repeat:

- The job ID includes the head commit, so a redelivered webhook for the same commit does not start a second review.
- The worker checks the head commit again before it posts. If the pull request moved on during the review, the worker drops the stale comment.
- The review comment carries a hidden marker. A later review updates that comment instead of adding a new one.

## Configuration

`src/config.js` reads and validates every environment variable once, at startup. It is the list of variables, their defaults, and which ones are required.
