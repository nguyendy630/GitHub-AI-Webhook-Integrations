#!/usr/bin/env bash
# Confirm processReview still fetches the PR head, rechecks it, then posts.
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
fn = re.search(r"async function processReview\(job\) \{([\s\S]*?)\n\}", text)
if not fn:
    print("SYNC_FAIL: processReview not found")
    sys.exit(1)
body = fn.group(1)
needles = [
    ("fetch-head", "services.getPullRequest"),
    ("remember-sha", "reviewedHeadSha"),
    ("recheck-call", "latestPullRequest"),
    ("recheck-compare", "latestPullRequest.headSha !== reviewedHeadSha"),
    ("post", "services.postPRComment"),
]
missing = [name for name, needle in needles if needle not in body]
fetch_at = body.find("const pullRequest = await services.getPullRequest")
recheck_at = body.find("latestPullRequest.headSha !== reviewedHeadSha")
post_at = body.find("await services.postPRComment")
order_ok = fetch_at != -1 and recheck_at != -1 and post_at != -1 and fetch_at < recheck_at < post_at
if missing or not order_ok:
    print("SYNC_FAIL: processReview no longer matches the stale-review model")
    if missing:
        print("missing:", ", ".join(missing))
    if not order_ok:
        print("order: expected getPullRequest, then headSha recheck, then postPRComment")
    sys.exit(1)
print("SYNC_OK: processReview fetches head, rechecks headSha, then posts")
PY
