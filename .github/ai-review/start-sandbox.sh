#!/usr/bin/env bash
# Runs on a disposable CI runner only. Installs the checkout for a separate user, writes
# the baseline result to <out>/baseline.txt, and leaves the scenario server running.
#
# The pull request's code runs as `e2e`, with an empty environment and no sudo, so it
# can't read the runner's processes, where a later step holds the Claude token.
set -euo pipefail
out="$1"

as_e2e() { sudo -H -u e2e env -i HOME=/home/e2e PATH="$PATH" bash -c "cd ~/app && $1"; }

sudo apt-get update -qq
sudo apt-get install -y -qq redis-server >/dev/null
sudo useradd --create-home e2e
sudo cp -R . /home/e2e/app
sudo chown -R e2e: /home/e2e/app
as_e2e "npm ci --no-audit --no-fund"

scripts=.agents/skills/verify-webhook-reviewer/scripts
as_e2e "node $scripts/run-scenario.js $scripts/baseline.json" 2>&1 | tee "$out/baseline.txt" || true

as_e2e "exec node .github/ai-review/scenario-server.js 8765" >"$out/sandbox.log" 2>&1 &
curl -s --retry 20 --retry-delay 1 --retry-connrefused -o /dev/null http://127.0.0.1:8765/mcp
