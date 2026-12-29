# Review comment

A signed `pull_request` delivery ends with one summary comment on the pull request, and inline comments on the lines that have findings. This recipe proves the whole path without credentials: the server, the worker and Redis are real, and GitHub and OpenAI are local fakes.

## Sub-features

- `comment-create` posts one marked comment and the inline comments for a new pull request.
- `comment-update` updates that comment after a push, and marks fixed findings.
- `comment-stale` posts nothing when the head moves during the review.
- `comment-retry` leaves one comment after GitHub fails a post.

## How to get to it (user POV)

- Open, push to, or reopen a pull request on a repository whose webhook points at this server.

## Driving it with control-webhook-reviewer

Preconditions:

- `npm install` has run, and the tools that `control-webhook-reviewer` needs are installed. `run-scenario.js` calls `launch` and `cleanup` itself, with a new `VERIFY_RUN_ID` for each scenario.

- **Run the baseline.** Run `node .agents/skills/verify-webhook-reviewer/scripts/run-scenario.js .agents/skills/verify-webhook-reviewer/scripts/baseline.json`. It prints `PASS` or `FAIL` for each scenario and exits 1 if one fails.
- **Run your own scenario.** Write a JSON file in the same format as `baseline.json` and pass its path. The `Step` type in `run-scenario.js` lists the fields, and `checkExpectations` lists what `expect` can check.

## Gotchas

- The fakes accept any request that has the right shape. They don't check tokens, rate limits, or whether an inline comment's line is in the diff. Real GitHub does. Use `pr-live-comment` in [Pull request enqueue](./pull-request-enqueue.md) for those.
- A failed job retries after 5 and then 10 seconds, so a scenario with `githubErrors` is slower.
- `unsupportedRequests` in a result means the app called an endpoint that `fake-services.js` doesn't have. Add the route there.
