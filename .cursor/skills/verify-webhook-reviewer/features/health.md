# Health check

Health check lets an operator confirm the webhook server is up and ready to receive GitHub deliveries.

## Sub-features

- `health-get` returns HTTP 200 and a Healthy JSON body from `GET /health`.

## How to get to it (user POV)

- Send `GET /health` to the running server.
- Read the process log line `Server is running on port <port>` after start.

## Driving it with control-webhook-reviewer

Preconditions:

- The server is launched for this `VERIFY_RUN_ID`.
- `control-webhook-reviewer doctor` reports `doctor ok`.

- **Request health.** Call the health route. Run `.cursor/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http GET /health --evidence health.txt`. Status is `200`. The body contains `"status":"Healthy"` and `"message":"GitHub Webhooks endpoint is live"`.
- **Proof.** Keep `/tmp/verify-webhook-reviewer-evidence/$VERIFY_RUN_ID/health.txt`. The artifact shows `GET`, `/health`, status `200`, and the Healthy body.

## Gotchas

- A listening port is not enough. Wait for the Healthy body.
- Launch already polls `/health`. Still capture a separate evidence file for the proof.
