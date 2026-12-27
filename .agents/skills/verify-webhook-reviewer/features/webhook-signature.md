# Webhook signature rejection

Signature rejection keeps unsigned or forged deliveries from being processed. GitHub always sends `X-Hub-Signature-256`; this server rejects a missing or invalid value.

## Sub-features

- `sig-missing` returns HTTP 400 and `Missing signature header` when `X-Hub-Signature-256` is absent.
- `sig-invalid` returns HTTP 401 and `Invalid signature, not processing` when the HMAC does not match.
- `sig-no-enqueue` leaves the review queue without a new job for the rejected delivery.

## How to get to it (user POV)

- POST to `/api/webhooks` without a signature header.
- POST to `/api/webhooks` with a wrong `X-Hub-Signature-256` value.

## Driving it with control-webhook-reviewer

Preconditions:

- The server is launched for this `VERIFY_RUN_ID`.
- `control-webhook-reviewer doctor` reports `doctor ok`.
- Record `control-webhook-reviewer redis-keys` before the rejected posts.

- **Omit signature.** POST a ping body with no signature. Run `.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http POST /api/webhooks --event ping --omit-signature --delivery verify-missing-sig --body '{"zen":"Keep it logically awesome."}' --evidence missing-signature.txt`. Status is `400`. The body is `{"message":"Missing signature header"}`.
- **Bad signature.** POST the same body with a forged signature. Run `.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer http POST /api/webhooks --event pull_request --bad-signature --delivery verify-bad-sig --body '{"action":"opened","pull_request":{"number":1,"title":"Verify","body":"probe"},"repository":{"name":"demo","full_name":"owner/demo","owner":{"login":"owner"}}}' --evidence bad-signature.txt`. Status is `401`. The body is `{"message":"Invalid signature, not processing"}`.
- **Confirm no enqueue.** Read Redis keys and logs. Run `.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer redis-keys` and `.agents/skills/verify-webhook-reviewer/scripts/control-webhook-reviewer logs`. Logs contain `Missing signature header` and `Invalid webhook signature`. There is no `PR review job enqueued` line for these deliveries.
- **Proof.** Keep `missing-signature.txt`, `bad-signature.txt`, and the log excerpt under `/tmp/verify-webhook-reviewer-evidence/$VERIFY_RUN_ID/`.

## Gotchas

- `--bad-signature` sends `sha256=deadbeef`, which is intentionally invalid.
- A rejected `pull_request` must not create a `bull:pr-review:<owner>/<repo>#<number>@<head sha>` job key. Compare Redis keys before and after.
- Do not treat a 401 as success unless the body says the signature was invalid and the log shows the request was not processed.
