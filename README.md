# GitHub AI webhook integrations

This server reviews GitHub pull requests with OpenAI. When a pull request is opened, reopened, or updated, the server reviews each changed file and posts one summary comment on the pull request. Findings about a specific line also appear on that line, in one pull request review per commit. A later push updates the same summary comment.

## Set up

1. Clone the repository.

	```bash
	git clone https://github.com/nguyendy630/GitHub-AI-Webhook-Integrations.git
	```

2. Install dependencies.

	```bash
	npm install
	```

3. Create a `.env` file in the repository root. `src/config.js` lists every variable, marks the required ones, and gives the defaults. The server exits at startup and names each missing required variable.
4. Start Redis. The default address is `redis://localhost:6379`.
5. Start the server on port 3000, or on `PORT` when you set it.

	```bash
	npm run dev
	```

6. In the GitHub webhook settings, point the payload URL at `/api/webhooks`, set the content type to `application/json`, and use the same secret as `GH_WEBHOOK`.

## Check your changes

Run `npm run check` before you push. CI runs the same lint, typecheck, and test steps.

## Learn more

- [docs/github-webhook-data-flow.md](docs/github-webhook-data-flow.md) explains how a webhook becomes a pull request comment.
- [AGENTS.md](AGENTS.md) has the module map and the rules for AI coding agents.
- The [Octokit REST API documentation](https://octokit.github.io/rest.js/) covers the GitHub client.
