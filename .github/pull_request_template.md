## Why

<!-- The problem or goal, in one or two sentences. Link the issue. -->

## What changed

<!-- The behavior that changed, not a file-by-file list. -->

## Blast radius

<!-- What else could break: callers, queue jobs in flight, the posted PR comment, env vars. Write "none" only if you checked. -->

## Verification

<!-- Evidence, not intent: commands run and their results, test names added, a sample webhook payload replayed. -->

## Risk

- [ ] Touches a high-risk path from `.github/CODEOWNERS` (signature verification, webhook routing, queue retry, AI prompt, dependencies, CI, lint config, agent permissions). If checked, say which and why it is safe.
- [ ] Adds or renames an environment variable in `src/config.js`. If checked, say which deployments need it set before merge.
