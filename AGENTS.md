# Agent guide

This server receives GitHub pull request webhooks, reviews the changed files with OpenAI, and posts one summary comment on the pull request, plus one review with inline comments per commit when findings have a line.

## Commands

- `npm install` installs dependencies.
- `npm run check` runs lint, typecheck, and tests with coverage thresholds. CI runs the same steps on every push and pull request. Run it before you commit.
- `npm test` runs Jest. Pass one file to run it alone, as in `npx jest tests/pipeline_test/reviewPipeline.test.js`.
- `npm run dev` starts the server with nodemon. It needs Redis and the variables that `src/config.js` requires.

ESLint, `tsconfig.json`, and the coverage thresholds in `package.json` enforce the code conventions. A lint error message names the fix.

## Module map

The modules are listed in request order. [docs/github-webhook-data-flow.md](docs/github-webhook-data-flow.md) explains the flow.

| Module | Role |
| --- | --- |
| `src/server.js` | Express app. Verifies the signature, responds 200, then calls `handleEvent()`. |
| `src/webhooks/verifySignature.js` | HMAC check over the raw request body. |
| `src/webhooks/handler.js` | Routes events and enqueues one review job per pull request head commit. |
| `src/queue/reviewQueue.js` | BullMQ producer and retry policy. |
| `src/queue/reviewWorker.js` | BullMQ consumer. Reads previous findings, then runs fetch, filter, analyze, review, format, and post. Posts the inline review before the summary comment. |
| `src/services/services.js` | GitHub REST calls. Creates or updates the single marked review comment, and creates one marked inline review per commit. |
| `src/services/octokitClient.js` | Loads the ESM-only `@octokit/rest` client. |
| `src/services/diffParser.js` | Parses a unified diff patch into added lines, deleted lines, and language facts. |
| `src/services/aiReviewer.js` | Calls OpenAI and parses the reply into a review result. |
| `src/services/reviewPrompt.js` | The prompt text sent to the model. |
| `src/utils/commentFormatter.js` | Renders review results as the Markdown comment and the inline comments, and reads previous findings back from it. |
| `src/config.js` | The only reader of environment variables, and the list of them. |
| `src/types.js` | JSDoc types for data that crosses a module boundary. |

## Rules that need judgment

No tool checks these rules. Apply them when you change the code.

- Validate external data where it enters, and trust it after that. The entry points are `src/config.js` for the environment, `src/webhooks/verifySignature.js` for HTTP, `validateJobData()` in `src/queue/reviewWorker.js` for queue jobs, `parseReview()` in `src/services/aiReviewer.js` for model output, `src/services/services.js` for GitHub responses, and `parsePreviousFindings()` in `src/utils/commentFormatter.js` for the posted review comment. Do not add defensive checks between these modules. Describe new shapes in `src/types.js`.
- Test pipeline behavior in `tests/pipeline_test/reviewPipeline.test.js`. That test fakes only Redis, OpenAI, and GitHub, and runs the code in `src/` between them. Assert what GitHub receives, not which internal function ran.
- Keep worker side effects safe to repeat. A job can run up to 3 times, and GitHub can redeliver a webhook. A new side effect must converge on one end state, the way `postPRComment()` updates the existing marked comment.
- Put prompt changes only in `src/services/reviewPrompt.js`. In the pull request, say how the change affects the verdict and the token cost. `.github/CODEOWNERS` sends that file, and the other high-risk paths it lists, to the owner.
- Verify behavior with the skills in `.agents/skills/`. After you change the server, webhook, or queue producer code, follow `.agents/skills/verify-webhook-reviewer/SKILL.md`. After you change `src/queue/reviewWorker.js`, `ensureInlineReview()`, or `postPRComment()`, follow `.agents/skills/verify-stale-review/SKILL.md`. Claude Code reads skills only from `.claude/skills/`, so link each new skill there.
