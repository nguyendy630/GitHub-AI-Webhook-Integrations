# Stats stub

Stats lets an operator call `GET /stats`. The current server returns a stub JSON message rather than event counts.

## Sub-features

- `stats-get` returns HTTP 200 from `GET /stats`.
- `stats-stub-body` returns `"Stats Endpoint not implemented yet!"`.

## How to get to it (user POV)

- Send `GET /stats` to the running server.

## Driving it with control-webhook-reviewer

Preconditions:

- The server is launched for this `VERIFY_RUN_ID`.
- `control-webhook-reviewer doctor` reports `doctor ok`.

- **Request stats.** Call the stats route. Run `.cursor/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http GET /stats --evidence stats.txt`. Status is `200`. The body is `{"message":"Stats Endpoint not implemented yet!"}`.
- **Proof.** Keep `/tmp/verify-webhook-reviewer-evidence/$VERIFY_RUN_ID/stats.txt`. The artifact shows `GET`, `/stats`, status `200`, and the stub message.

## Gotchas

- `src/webhooks/handler.js` keeps in-memory `eventStats`, but `/stats` does not read them. Do not expect ping or pull_request counts in this response.
- A future stats implementation should change this feature file in the same change.
