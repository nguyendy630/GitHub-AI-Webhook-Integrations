#!/usr/bin/env bash
# Confirm processReview still fetches the PR head, rechecks it, creates the inline review, then posts.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
FILE="$ROOT/src/queue/reviewWorker.js"

if [[ ! -f "$FILE" ]]; then
  echo "missing $FILE" >&2
  exit 2
fi

python3 - "$FILE" <<'PY'
import pathlib, re, sys

def strip_comments(text):
    out = []
    i = 0
    n = len(text)
    while i < n:
        if text.startswith("//", i):
            nl = text.find("\n", i)
            if nl == -1:
                break
            out.append("\n")
            i = nl + 1
            continue
        if text.startswith("/*", i):
            end = text.find("*/", i + 2)
            if end == -1:
                break
            out.append(" ")
            i = end + 2
            continue
        ch = text[i]
        if ch in ("'", '"', "`"):
            quote = ch
            out.append(ch)
            i += 1
            while i < n:
                out.append(text[i])
                if text[i] == "\\" and i + 1 < n:
                    out.append(text[i + 1])
                    i += 2
                    continue
                if text[i] == quote:
                    i += 1
                    break
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)

def extract_functions(text):
    funcs = {}
    for match in re.finditer(r"(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(", text):
        name = match.group(1)
        brace = text.find("{", match.end())
        if brace == -1:
            continue
        depth = 0
        i = brace
        while i < len(text):
            if text[i] == "{":
                depth += 1
            elif text[i] == "}":
                depth -= 1
                if depth == 0:
                    funcs[name] = text[brace + 1:i]
                    break
            i += 1
    return funcs

def expand_calls(body, funcs, expanding):
    parts = []
    last = 0
    for match in re.finditer(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*\(", body):
        callee = match.group(1)
        if callee not in funcs or callee in expanding:
            continue
        parts.append(body[last:match.start()])
        expanding.add(callee)
        parts.append(expand_calls(funcs[callee], funcs, expanding))
        expanding.remove(callee)
        last = match.start()
    parts.append(body[last:])
    return "".join(parts)

def reachable_source(text):
    funcs = extract_functions(text)
    if "processReview" not in funcs:
        return None
    return expand_calls(funcs["processReview"], funcs, {"processReview"})

text = strip_comments(pathlib.Path(sys.argv[1]).read_text())
body = reachable_source(text)
if body is None:
    print("SYNC_FAIL: processReview not found")
    sys.exit(1)

needles = [
    ("fetch-head", "const pullRequest = await services.getPullRequest"),
    ("remember-sha", "reviewedHeadSha"),
    ("recheck-fetch", "const latestPullRequest = await services.getPullRequest"),
    ("recheck-compare", "latestPullRequest.headSha !== reviewedHeadSha"),
    ("recheck-skip", "Skipping stale review comment"),
    ("inline-review", "await services.ensureInlineReview"),
    ("post", "await services.postPRComment"),
]
missing = [name for name, needle in needles if needle not in body]
fetch_at = body.find("const pullRequest = await services.getPullRequest")
recheck_fetch_at = body.find("const latestPullRequest = await services.getPullRequest")
recheck_at = body.find("latestPullRequest.headSha !== reviewedHeadSha")
skip_at = body.find("Skipping stale review comment")
return_at = body.find("return;", skip_at) if skip_at != -1 else -1
inline_at = body.find("await services.ensureInlineReview")
post_at = body.find("await services.postPRComment")
pull_fetches = body.count("services.getPullRequest")
order_ok = (
    fetch_at != -1
    and recheck_fetch_at != -1
    and recheck_at != -1
    and skip_at != -1
    and return_at != -1
    and inline_at != -1
    and post_at != -1
    and fetch_at < recheck_fetch_at < recheck_at < skip_at < return_at < inline_at < post_at
    and pull_fetches >= 2
)
if missing or not order_ok:
    print("SYNC_FAIL: processReview no longer matches the stale-review model")
    if missing:
        print("missing:", ", ".join(missing))
    if not order_ok:
        print("order: expected first getPullRequest, second getPullRequest, headSha compare, skip return, ensureInlineReview, then postPRComment")
    sys.exit(1)
print("SYNC_OK: processReview fetches head, rechecks with a fresh getPullRequest, skips on mismatch, creates the inline review, then posts")
PY
