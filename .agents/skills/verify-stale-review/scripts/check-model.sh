#!/usr/bin/env bash
# Model-check StaleReview.tla and StaleReviewBroken.tla with TLC, one invariant at a time.
# Exit 0: every result matches the expected ones below. Exit 1: a result changed. Exit 2: TLC could not finish, or the model deadlocks.
set -euo pipefail

MODEL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../model" && pwd)"
INVARIANTS=(TypeOK PostOnlyCurrentHead NoOlderOverwrite SkipWhenHeadMoved CheckedOnlyWhenHeadMatched)

# Invariants that are known to break. Update these when processReview is fixed.
expected_broken() {
  case "$1" in
    StaleReview) echo "PostOnlyCurrentHead" ;;
    StaleReviewBroken) echo "PostOnlyCurrentHead CheckedOnlyWhenHeadMatched" ;;
  esac
}

JAR_URL="https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar"
JAR_SHA256="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

die() { echo "check-model: $*" >&2; exit 2; }

JAVA="${JAVA:-${JAVA_HOME:+$JAVA_HOME/bin/}java}"
"$JAVA" -version >/dev/null 2>&1 || die "Java 11 or later not found. Install it, or set JAVA to a java binary."

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

JAR="${TLA2TOOLS:-}"
if [[ -z "$JAR" ]]; then
  JAR="${XDG_CACHE_HOME:-$HOME/.cache}/tla2tools/1.7.4/tla2tools.jar"
  if [[ ! -f "$JAR" ]]; then
    echo "Downloading TLC 1.7.4 to $JAR" >&2
    curl -fsSL "$JAR_URL" -o "$WORK/download.jar" || die "download failed. Set TLA2TOOLS to a local tla2tools.jar."
    actual="$(openssl dgst -sha256 "$WORK/download.jar" | awk '{print $NF}')"
    [[ "$actual" == "$JAR_SHA256" ]] || die "checksum mismatch for $JAR_URL"
    mkdir -p "$(dirname "$JAR")"
    mv "$WORK/download.jar" "$JAR"
  fi
fi
[[ -f "$JAR" ]] || die "no jar at $JAR"

cp "$MODEL_DIR"/*.tla "$WORK/"
cd "$WORK"
changed=0

for model in StaleReview StaleReviewBroken; do
  echo "== $model"
  for invariant in "${INVARIANTS[@]}"; do
    run="$model-$invariant"
    { grep -v '^INVARIANT' "$MODEL_DIR/StaleReview.cfg"; echo "INVARIANT $invariant"; } > "$run.cfg"
    status=0
    "$JAVA" -XX:+UseParallelGC -jar "$JAR" -workers 1 -metadir "$WORK/states-$run" -config "$run.cfg" "$model.tla" \
      > "$run.out" 2>&1 || status=$?

    # TLC exits 0 when the invariant holds, 12 when it is violated, and 11 on deadlock.
    case "$status" in
      0) result=holds ;;
      12) result=broken ;;
      11) cat "$run.out" >&2; die "$model deadlocks" ;;
      *) cat "$run.out" >&2; die "TLC exited $status on $model $invariant" ;;
    esac
    expected=holds
    [[ " $(expected_broken "$model") " == *" $invariant "* ]] && expected=broken

    if [[ "$result" == "$expected" ]]; then
      echo "$invariant: $result (expected)"
    else
      echo "$invariant: $result (CHANGED, expected $expected)"
      changed=1
    fi
    if [[ "$result" == broken && "$model" == StaleReview ]]; then
      echo "  shortest path:"
      sed -n 's/^State [0-9]*: <\([A-Za-z]*\(([^)]*)\)\{0,1\}\) line.*/    \1/p' "$run.out"
    fi
  done
done

if [[ "$changed" == 1 ]]; then
  echo "MODEL_CHANGED: a result differs from the expected ones"
  exit 1
fi
echo "MODEL_UNCHANGED: PostOnlyCurrentHead is still broken in the current code. This is a known bug, not a pass."
