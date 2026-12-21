#!/usr/bin/env bash
# Confirm reviewWorker.js still fetches the PR head, rechecks it, then posts.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
FILE="$ROOT/src/queue/reviewWorker.js"

if [[ ! -f "$FILE" ]]; then
  echo "missing $FILE" >&2
  exit 2
fi

python3 - "$FILE" <<'PY'
import pathlib, re, sys
text = pathlib.Path(sys.argv[1]).read_text()
if not re.search(r"async function processReview\(job\) \{", text):
    print("SYNC_FAIL: processReview not found")
    sys.exit(1)
# The posting path may live in processReview or a helper it calls, such as runReviewJob.
body = text
needles = [
    ("fetch-head", "const pullRequest = await services.getPullRequest"),
    ("remember-sha", "reviewedHeadSha"),
    ("recheck-fetch", "const latestPullRequest = await services.getPullRequest"),
    ("recheck-compare", "latestPullRequest.headSha !== reviewedHeadSha"),
    ("recheck-skip", "Skipping stale review comment"),
    ("post", "await services.postPRComment"),
]
missing = [name for name, needle in needles if needle not in body]
fetch_at = body.find("const pullRequest = await services.getPullRequest")
recheck_fetch_at = body.find("const latestPullRequest = await services.getPullRequest")
recheck_at = body.find("latestPullRequest.headSha !== reviewedHeadSha")
skip_at = body.find("Skipping stale review comment")
return_at = body.find("return;", skip_at) if skip_at != -1 else -1
post_at = body.find("await services.postPRComment")
pull_fetches = body.count("services.getPullRequest")
order_ok = (
    fetch_at != -1
    and recheck_fetch_at != -1
    and recheck_at != -1
    and skip_at != -1
    and return_at != -1
    and post_at != -1
    and fetch_at < recheck_fetch_at < recheck_at < skip_at < return_at < post_at
    and pull_fetches >= 2
)
if missing or not order_ok:
    print("SYNC_FAIL: reviewWorker.js no longer matches the stale-review model")
    if missing:
        print("missing:", ", ".join(missing))
    if not order_ok:
        print("order: expected first getPullRequest, second getPullRequest, headSha compare, skip return, then postPRComment")
    sys.exit(1)
print("SYNC_OK: reviewWorker.js fetches head, rechecks with a fresh getPullRequest, skips on mismatch, then posts")
PY
