// Text handling for .github/workflows/ai-review.yaml, which runs git, Claude and gh.
//   node review.js request <event.json> <baseline.txt>  prints the message for Claude
//   node review.js comment <event.json> <result.json>   prints the pull request comment

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const MAX_DIFF_CHARS = 200_000;
const MAX_BASELINE_CHARS = 10_000;
const MAX_REVIEW_CHARS = 60_000;
const REVIEW_START = "**TL;DR:**";
const HTML_COMMENT = /<!--[\s\S]*?(-->|$)/g;
const ANTHROPIC_TOKEN = /sk-ant-[\w-]{20,}/;

function buildRequest(pullRequest, diff, baseline) {
  const shownDiff =
    diff.length > MAX_DIFF_CHARS
      ? `${diff.slice(0, MAX_DIFF_CHARS)}\n\n(The diff was cut short here because it is too long.)`
      : diff;
  return [
    `Pull request #${pullRequest.number}: ${pullRequest.title}`,
    `Description:\n${pullRequest.body || "(none)"}`,
    `End-to-end baseline on this head commit:\n${baseline.trim() || "(did not run)"}`,
    `Diff:\n${shownDiff}`,
  ].join("\n\n");
}

/**
 * The fixer agent finds reviews by the marker on the last line, so only this
 * function may write one: HTML comments in Claude's reply are removed, and any
 * that removal pieces together is escaped. The comment is public, so a reply holding an Anthropic token is never posted.
 */
function buildComment(claudeResult, headSha) {
  const reply = claudeResult.result ?? "";
  const start = reply.indexOf(REVIEW_START);
  if (claudeResult.is_error || start === -1) {
    throw new Error(`Claude returned no usable review: ${reply.slice(0, 300)}`);
  }
  if (ANTHROPIC_TOKEN.test(reply)) {
    throw new Error("Claude's reply contains an Anthropic token");
  }
  const review = reply
    .slice(start)
    .replace(HTML_COMMENT, "")
    .replaceAll("<!--", "&lt;!--")
    .trim()
    .slice(0, MAX_REVIEW_CHARS);
  return `${review}\n\n<!-- kit-reviewer sha=${headSha} -->\n`;
}

function readJson(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

function main([command, eventPath, inputPath]) {
  const pullRequest = readJson(eventPath).pull_request;
  const headSha = pullRequest.head.sha;
  if (command === "request") {
    const diff = execFileSync("git", ["diff", `${pullRequest.base.sha}...${headSha}`], {
      encoding: "utf8",
      maxBuffer: 100 * 1024 * 1024,
    });
    const baseline = fs.existsSync(inputPath) ? fs.readFileSync(inputPath, "utf8") : "";
    return buildRequest(pullRequest, diff, baseline.slice(0, MAX_BASELINE_CHARS));
  }
  if (command === "comment") {
    return buildComment(readJson(inputPath), headSha);
  }
  throw new Error(`Unknown command: ${command}`);
}

if (require.main === module) {
  process.stdout.write(main(process.argv.slice(2)));
}

module.exports = { buildRequest, buildComment };
