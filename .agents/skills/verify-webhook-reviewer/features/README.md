# Webhook reviewer verification map

This directory is the maintained source for verifying the user-facing behavior of the GitHub AI webhook reviewer. Read this index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- Launch with `VERIFY_RUN_ID` set and `.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer launch`.
- Run `control-webhook-reviewer doctor` and require `doctor ok` for this run's URL.
- Use this run's private Redis and HTTP port from launch output. Both listen on `127.0.0.1`. Do not drive port 3000 or Redis 6379 unless this run started them.
- Never drive an instance that was not started by this verification run.

## Driving conventions

- Start every recipe from a healthy launched instance unless its preconditions say otherwise.
- Drive HTTP with `control-webhook-reviewer http`. Do not call internal handlers.
- Sign webhook bodies with `--sign` so `X-Hub-Signature-256` matches the exact body bytes.
- Keep JSON bodies compact and unchanged between signing and POST.
- Record the feature ID and route with every artifact under `/tmp/verify-webhook-reviewer-evidence/$VERIFY_RUN_ID/`.

## Proof and skip reporting

- Capture the request and the resulting status, body, and side effects.
- HTTP proof includes the printed exchange from `control-webhook-reviewer http`.
- Enqueue proof includes the HTTP ack plus a log line or Redis key showing the job exists.
- Report an unreachable path with the attempted command and the unmet precondition.
- Do not report a skipped live GitHub review as verified through health or ping.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with control-webhook-reviewer` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

## Features

- [Health check](./health.md) covers `GET /health`.
- [Stats stub](./stats.md) covers `GET /stats`.
- [Webhook ping](./webhook-ping.md) covers a signed GitHub ping delivery.
- [Webhook signature rejection](./webhook-signature.md) covers missing and invalid signatures.
- [Pull request enqueue](./pull-request-enqueue.md) covers a signed `pull_request` delivery and durable enqueue.
- [Review comment](./review-comment.md) covers the comment that a review leaves on the pull request, with GitHub and OpenAI faked.
