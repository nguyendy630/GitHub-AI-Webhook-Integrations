# Pull request enqueue

Pull request enqueue lets GitHub notify the server that a PR was opened, synchronized, or reopened. The server verifies the signature, acknowledges immediately, and puts a review job on the Redis queue.

## Sub-features

- `pr-ack` returns HTTP 200 with `"received":true` for a signed relevant `pull_request` action.
- `pr-enqueue` records a `pr-review` job with `owner`, `repo`, and `prNumber`.
- `pr-ignore-action` acknowledges a signed irrelevant action such as `closed` without enqueueing a review.
- `pr-live-comment` posts or updates the AI review comment on a real GitHub pull request when real credentials and a real PR are available.

## How to get to it (user POV)

- Open, push to, or reopen a pull request on a repository whose webhook points at this server.
- POST a signed `pull_request` payload to `/api/webhooks`.

## Driving it with control-webhook-reviewer

Preconditions:

- The server is launched for this `VERIFY_RUN_ID`.
- `control-webhook-reviewer doctor` reports `doctor ok`.
- For `pr-live-comment` only: launch with `VERIFY_USE_REAL_CREDENTIALS=1`, real `GH_TOKEN`, real `OPENAI_API_KEY`, and a real owner/repo/PR number. If those are missing, run the enqueue checks and report `pr-live-comment` as failed for the unmet precondition.

- **Send opened pull_request.** POST a signed payload. Run `.cursor/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http POST /api/webhooks --event pull_request --sign --delivery verify-pr-opened --body '{"action":"opened","number":1,"pull_request":{"number":1,"title":"Verify","body":"probe","head":{"sha":"abc123"}},"repository":{"name":"demo","full_name":"owner/demo","owner":{"login":"owner"}}}' --evidence pr-opened.txt`. Status is `200`. The body is `{"message":"Webhook received","received":true}`.
- **Confirm enqueue.** Read logs and Redis. Run `.cursor/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer logs` and `.cursor/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer redis-keys`. Logs contain `PR review job enqueued` for repo `demo` and PR `1`. Redis lists `bull:pr-review:` keys.
- **Ignore closed.** POST a signed `closed` action. Run `.cursor/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http POST /api/webhooks --event pull_request --sign --delivery verify-pr-closed --body '{"action":"closed","number":1,"pull_request":{"number":1,"title":"Verify","body":"probe"},"repository":{"name":"demo","full_name":"owner/demo","owner":{"login":"owner"}}}' --evidence pr-closed.txt`. Status is `200`. Logs contain `Ignoring PR action` with action `closed`.
- **Live comment.** Only after launching with `VERIFY_USE_REAL_CREDENTIALS=1` and a real PR, send a signed payload for that PR, wait for `PR comment posted successfully` or a GitHub comment containing `<!-- ai-code-review -->`, and capture the comment URL. If credentials are dummy, doctor reports `dummy_github=1` and this sub-feature fails with that reason.
- **Proof.** Keep `pr-opened.txt`, the enqueue log lines, and Redis keys under `/tmp/verify-webhook-reviewer-evidence/$VERIFY_RUN_ID/`.

## Gotchas

- The HTTP 200 is sent before enqueue finishes. Wait briefly, then read logs. Do not treat the ack alone as enqueue proof.
- Dummy `GH_TOKEN` still enqueues, then the worker fails with `Bad credentials`. That is expected without real GitHub access.
- Queue retries use 3 attempts and exponential backoff. A failed dummy-token job can remain in Redis as delayed. That does not mean enqueue failed.
- `pull_request.head.sha` is required. The job id is built from it, so sending the same sha again does not add a second job.
- `closed` must not enqueue. Check the log for `Ignoring PR action` rather than assuming Redis is empty, because an earlier opened delivery may already have created keys.
