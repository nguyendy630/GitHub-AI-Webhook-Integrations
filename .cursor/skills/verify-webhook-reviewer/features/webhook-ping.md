# Webhook ping

Webhook ping lets GitHub confirm the delivery URL and secret. A signed `ping` event is acknowledged immediately and logged as handled.

## Sub-features

- `ping-ack` returns HTTP 200 with `"received":true` for a signed ping.
- `ping-handled` writes `Ping event received from GitHub` to the server log.

## How to get to it (user POV)

- Configure a GitHub webhook for this server and send a ping, or POST a signed ping payload to `/api/webhooks`.

## Driving it with control-webhook-reviewer

Preconditions:

- The server is launched for this `VERIFY_RUN_ID`.
- `control-webhook-reviewer doctor` reports `doctor ok`.

- **Send signed ping.** POST the ping body with a valid signature. Run `.cursor/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http POST /api/webhooks --event ping --sign --delivery verify-ping-1 --body '{"zen":"Keep it logically awesome."}' --evidence ping.txt`. Status is `200`. The body is `{"message":"Webhook received","received":true}`.
- **Confirm handling.** Read the server log. Run `.cursor/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer logs`. The log contains `Webhook verified` for event `ping` and `Ping event received from GitHub`.
- **Proof.** Keep `ping.txt` and a copy of the matching log lines under `/tmp/verify-webhook-reviewer-evidence/$VERIFY_RUN_ID/`.

## Gotchas

- The signature must cover the exact `--body` bytes. Pretty-printing the JSON after signing invalidates it.
- `--event ping` is required. A missing `X-GitHub-Event` header returns 400 before signature verification succeeds as a ping.
- Ping does not enqueue a review job. Redis review keys are not required for this feature.
