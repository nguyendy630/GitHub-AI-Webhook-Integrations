---
name: verify-stale-review
description: Model-check processReview in src/queue/reviewWorker.js so a stale AI review cannot be posted after the pull request head moves. Use when changing reviewWorker.js, comment posting, worker concurrency, or the head SHA recheck.
---

# Verify stale review posting

A review comment must describe the pull request's current head. If an older review is posted after a newer push, the PR shows findings for code that is no longer under review.

This skill checks that promise for `processReview` in `src/queue/reviewWorker.js` with TLA+. Event order is the bug: two worker jobs, a moving head SHA, a recheck, and a comment post.

## Property

**PostOnlyCurrentHead.** When `processReview` calls `services.postPRComment`, the SHA it reviewed is still the PR head.

**NoOlderOverwrite.** After a review of the newer head has been posted, a review of the older head must not replace it.

Harm: a reviewer reads an AI comment for the previous commit, or a newer "no issues" / findings comment is overwritten by an older run.

## What is covered

- File: `src/queue/reviewWorker.js`
- Entry point: `processReview`, including a helper it calls for the posting path such as `runReviewJob`
- Steps modeled as indivisible actions, matching the code:
  - `FetchHead` → first `services.getPullRequest`, save `reviewedHeadSha`
  - `FinishReview` → `getPRFiles`, `shouldReviewFile`, `analyzeDiff`, `reviewCode`, `formatReviewsAsMarkdown`
  - `RecheckHead` → second `services.getPullRequest`; skip when `latestPullRequest.headSha !== reviewedHeadSha`
  - `CreateInlineReview` → `services.ensureInlineReview`, when there is at least one inline comment. A failure is logged and the job goes on to `PostComment`
  - `PostComment` → `services.postPRComment`
  - `PushHead` → the PR head moves from `sha-old` to `sha-new`
  - `withPrReviewLock` → only one worker may run a given PR from the first fetch through post or skip
- Worker count: 2, matching `concurrency: 2` on the BullMQ worker
- One head move

Sync commit: `d3fadf41b5246934f6020f1d6aa6476fa3e6aaaa`

Move that commit forward only after you confirm this model still describes `processReview` at the new commit.

## Bounds and assumptions

- SHA values are abstracted to two ranks: old then new. More than one push is out of scope.
- GitHub, Redis, and OpenAI are not modeled. `getPullRequest` is assumed to return the head at the moment of that call.
- `CreateInlineReview` is one step and always runs. A job without inline comments passes through it with no effect. The invariants cover only the summary comment, so an inline review created after a push is not reported. GitHub ties that review to the reviewed commit.
- `postPRComment` is one step. The in-process comment lock in `src/services/services.js` is not modeled.
- After the head recheck, `processReview` may call `findExistingReviewComment` and, if that comment changed, `getPullRequest` again before posting. Those calls are not separate model steps. When the existing comment is unchanged, a push after the recheck can still be posted. The replay uses that case.
- Jobs always have valid `owner`, `repo`, and `prNumber`.
- `withPrReviewLock` stores locks in a process-local `Map`. Two worker processes, or two serverless instances, are not serialized. `NoOlderOverwrite` holds only inside one process.
- A pass covers this model and these bounds, not the whole webhook server.

## Current findings

The current code **fails** `PostOnlyCurrentHead`. Inside one process, `NoOlderOverwrite` holds because `withPrReviewLock` keeps a second job for the same PR from starting until the first job finishes. That lock is an in-memory `Map`, so two worker processes or serverless instances are not covered. Do not weaken the invariants to make them pass. Do not change product code unless asked.

**PostOnlyCurrentHead.** Shortest path:

1. Worker 1 fetches `sha-old`.
2. Worker 1 finishes the review.
3. Worker 1 rechecks and still sees `sha-old`.
4. The PR head moves to `sha-new`.
5. Worker 1 creates the inline review for `sha-old`, or skips it when it has no inline comments.
6. Worker 1 posts the `sha-old` review.

The push can also land between steps 5 and 6. The recheck and the post are separate steps. A push between them is invisible to `processReview`.

**NoOlderOverwrite.** Inside one process, the lock makes the older overlapping path impossible: Worker 2 cannot fetch until Worker 1 posts or skips. Replay should print `REPLAY_SERIALIZED`. A second process can still run the same PR at the same time.

Replay both paths on the real `processReview` with:

```bash
node .agents/skills/verify-stale-review/scripts/replay-stale-post.js
```

`REPLAY_SERIALIZED` is the expected current result: the first path still posts a stale review, and the second job does not start while the first is paused. That is a model-sync result, not a product pass. `BUG_REPRODUCED` means both paths happened, so the lock is gone and the model is stale. `REPLAY_FINDING` means `processReview` posted without the modeled recheck, or a serialized run still let the older review post last. `REPLAY_MISS` means the jobs were not serialized and the older-overwrite path did not reproduce. If the sync check already failed, treat `REPLAY_FINDING` or `REPLAY_MISS` as the scratch or code break. If the sync check passed and the first path does not reproduce, treat the model as wrong until the mismatch is explained.

These findings were confirmed at the sync commit above. Unit test `does not overwrite a newer review when the PR head moved` only covers a head move *before* the recheck.

## How to run

1. Read `processReview` in `src/queue/reviewWorker.js`.
2. Run the code sync check:

```bash
.agents/skills/verify-stale-review/scripts/check-code-sync.sh
```

`SYNC_OK` means `processReview` still does the first `getPullRequest`, a second `getPullRequest` into `latestPullRequest`, skips with a return when `headSha` differs, creates the inline review, then posts. The check expands helpers at the call sites `processReview` actually uses, so a sequence left in comments or an unused function does not count, and helper order follows the calls. `SYNC_FAIL` means the model is stale or the recheck was removed. If the recheck is gone, switch the model to `model/StaleReviewBroken.tla`, which lets `RecheckHead` always proceed to post. That broken model is also how this skill shows the check can fail.

3. Run the model check:

```bash
.agents/skills/verify-stale-review/scripts/check-model.sh
```

It needs Java 11 or later. Set `JAVA` if `java` is not on the `PATH`. The first run downloads TLC 1.7.4 to `~/.cache/tla2tools` and verifies its checksum. Set `TLA2TOOLS` to use a local `tla2tools.jar` instead.

`MODEL_UNCHANGED` means every result matches the expected results below, including the known bug. `MODEL_CHANGED` means a result differs. Explain the difference before you update the script.

4. Replay any counterexample with `replay-stale-post.js`.

If your agent has the pstack `/statechart` skill, you can also use it to draw the model. Run it on a copy of the `.tla` and `.cfg` files outside the repo.

Expected current result: `PostOnlyCurrentHead` is broken, with the path above. `NoOlderOverwrite`, `TypeOK`, `SkipWhenHeadMoved`, and `CheckedOnlyWhenHeadMatched` hold for the one-process model, and TLC finds no deadlock. On `StaleReviewBroken.tla`, `CheckedOnlyWhenHeadMatched` also breaks, because a moved head can still reach `checked`.

## When the code changes

- If `processReview` adds another `await` between the recheck and `postPRComment`, add that step to the model.
- If concurrency changes, change `Workers` in `model/StaleReview.cfg`.
- If posting becomes conditional on the head SHA *inside* `postPRComment`, model that as part of `PostComment`.
- After an intended fix, both invariants should hold, the replay script should stop reproducing the paths, `expected_broken` in `scripts/check-model.sh` should change to match, and the sync commit should move forward.
- A modeling error looks like a path the real `processReview` cannot take. A real bug is a path the replay script reproduces.

## Helpers

- `scripts/check-code-sync.sh` — confirms the covered function still matches the model.
- `scripts/check-model.sh` — runs TLC on both models and compares each invariant with its expected result.
- `scripts/replay-stale-post.js` — replays the two counterexamples against `processReview`.
- `model/StaleReview.tla` and `model/StaleReview.cfg` — current code.
- `model/StaleReviewBroken.tla` — same model with the head SHA comparison removed.

After later edits, update the model, the expected results, and the sync commit together.
