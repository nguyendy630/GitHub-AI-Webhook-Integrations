---
name: verify-webhook-reviewer
description: Drive the GitHub AI webhook reviewer HTTP server the way GitHub and an operator do. Use when proving /health, /stats, webhook signature checks, ping handling, pull_request enqueue, or the review comment that GitHub ends up with.
---

# Verify the webhook reviewer

This skill drives the real Express server in `src/server.js`. The primary surface is HTTP. There is no browser UI. GitHub is the user: it POSTs signed webhook deliveries to `/api/webhooks`. An operator uses `GET /health` and `GET /stats`.

Read [features/README.md](features/README.md) before driving, then follow the matching feature file.

## Launch

From the repo root:

```bash
export VERIFY_RUN_ID="run-$(date +%s)-$RANDOM"
.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer launch
```

Launch starts a private Redis on a free local port and `node src/server.js` on another free port, both bound to `127.0.0.1`. It waits until `GET /health` returns JSON with `"status":"Healthy"`. Ready means that health response, not merely that Node started.

Required local tools: `node`, `npm`, `curl`, `openssl`, `python3`, `redis-server`, `redis-cli`. If `node_modules` is missing, launch runs `npm install`.

Environment:

- `GH_WEBHOOK` signs verification requests. If unset, launch generates a random secret for that run and stores it in the run state file.
- Launch binds the HTTP server with `HOST=127.0.0.1`. Doctor inspects the listen addresses and fails if the verification port is not loopback-only, or if it cannot confirm that bind.
- `GH_TOKEN` and `OPENAI_API_KEY` are required for process start because `src/config.js` throws without them. Launch uses dummy values `verify-dummy-token` and `verify-dummy-key` by default, even when real credentials are present in the ambient environment. Dummy credentials can prove ingress, signature checks, ping handling, and enqueue. They cannot prove a live GitHub review comment.
- Set `VERIFY_USE_REAL_CREDENTIALS=1` only for live comment proof. That mode requires ambient `GH_TOKEN` and `OPENAI_API_KEY`.
- `REDIS_URL` is ignored during launch. Each run gets its own Redis.

Two instances can run side by side. Give each a different `VERIFY_RUN_ID`. Launch picks free ports and a private Redis directory under `/tmp/verify-webhook-reviewer/$VERIFY_RUN_ID`. Never drive an instance this run did not start. Never attach to a shared Redis on `6379` or a server already listening on `3000`.

Teardown is Cleanup below.

## Doctor

```bash
.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer doctor
```

Doctor is read-only. It checks that this run's server PID and Redis PID are alive, `GET /health` is Healthy, Redis answers `PONG`, and the HTTP port is bound only to loopback. It reads listen addresses from `/proc`, `lsof`, or `netstat`, then probes local non-loopback addresses. If it cannot confirm a loopback-only bind, doctor fails. Run doctor first whenever a drive looks wrong. If doctor reports dummy GitHub or OpenAI credentials, do not claim a live PR comment was posted.

## Drive

Put the helper on PATH or invoke it by repo-relative path. Every command needs the same `VERIFY_RUN_ID` used at launch.

```bash
# Health
.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http GET /health --evidence health.txt

# Stats
.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http GET /stats --evidence stats.txt

# Signed ping, the GitHub user path
.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http POST /api/webhooks \
  --event ping \
  --sign \
  --body '{"zen":"Keep it logically awesome."}' \
  --evidence ping.txt

# Missing signature
.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http POST /api/webhooks \
  --event ping \
  --omit-signature \
  --body '{"zen":"Keep it logically awesome."}' \
  --evidence missing-signature.txt

# Logs and queue keys after a pull_request delivery
.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer logs
.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer redis-keys
```

`http` prints the method, URL, status, headers, and body. `--sign` computes `X-Hub-Signature-256` with HMAC-SHA256 over the exact `--body` bytes and this run's `GH_WEBHOOK`. `--event` sets `X-GitHub-Event`. Stable handles are the route paths `/health`, `/stats`, and `/api/webhooks`, plus those GitHub headers.

Drive the real HTTP routes. Do not call `webhookHandler.handleEvent` or `reviewQueue.add` directly.

To prove the review comment itself, run whole scenarios against a fake GitHub and OpenAI with `scripts/run-scenario.js`. See [features/review-comment.md](features/review-comment.md).

## Evidence

Proof artifacts go in `/tmp/verify-webhook-reviewer-evidence/$VERIFY_RUN_ID/`. Pass `--evidence <filename>` on each `http` call. Also copy `logs` and `redis-keys` output into that directory when the feature depends on enqueue or rejection logs.

Proof standards:

- Exercise the HTTP path GitHub or an operator would call.
- Capture the request outcome and the resulting state: status, body, and when relevant the server log or Redis keys.
- A `200` from `/api/webhooks` only proves verify-and-ack. For `pull_request` `opened`/`synchronize`/`reopened`, also show `PR review job enqueued` in the log or `bull:pr-review:*` keys in Redis.
- Dummy GitHub credentials cause the worker to fail later with `Bad credentials`. That failure does not undo a successful enqueue proof, and it is not proof that a review comment was posted.
- Live comment proof requires `VERIFY_USE_REAL_CREDENTIALS=1`, real `GH_TOKEN`, real `OPENAI_API_KEY`, and a real pull request. If those are missing, report the unmet precondition. Do not weaken the journey.

## Cleanup

```bash
.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer cleanup
```

Cleanup kills only the server PID and Redis PID recorded for this `VERIFY_RUN_ID`. It deletes `/tmp/verify-webhook-reviewer/$VERIFY_RUN_ID`. It never deletes `/tmp/verify-webhook-reviewer-evidence/$VERIFY_RUN_ID`. After cleanup, confirm the evidence files are still there. Never `pkill node` or `pkill redis-server`.

## Helpers

`.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer` is executable. Commands: `launch`, `doctor`, `http`, `logs`, `redis-keys`, `cleanup`. `--help` prints the same list.
