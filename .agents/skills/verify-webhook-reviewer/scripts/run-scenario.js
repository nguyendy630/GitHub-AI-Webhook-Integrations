#!/usr/bin/env node
// Runs the checked-out app end to end: the real server, worker and Redis, with
// GitHub and OpenAI replaced by fake-services.js. No credentials are needed.
//   run-scenario.js <scenarios.json>   runs each scenario, exits 1 if an `expect` fails
// See ../features/review-comment.md for the scenario format.

const { execFile } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { promisify, stripVTControlCharacters } = require("node:util");
const { Queue } = require("bullmq");
const { createState, startFakeServices } = require("./fake-services");

const run = promisify(execFile);
const CONTROL = path.join(__dirname, "control-webhook-reviewer");
const SETTLE_TIMEOUT_MS = 40_000;
const QUIET_MS = 1_000;
const POLL_MS = 100;
const UNFINISHED = ["active", "waiting", "delayed", "prioritized"];
const PR_STATE = ["headSha", "files", "modelReply", "headShaAfterReview", "githubErrors"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sum = (counts) => Object.values(counts).reduce((total, n) => total + n, 0);

/**
 * @typedef {object} Step One webhook delivery. Pull request state carries over from the step before.
 * @property {string} [event] Default "pull_request"
 * @property {string} [action] Default "opened"
 * @property {object} [payload] Replaces the generated payload
 * @property {"valid" | "bad" | "missing"} [signature] Default "valid"
 * @property {string} [headSha]
 * @property {{filename: string, patch?: string, status?: string, previousFilename?: string}[]} [files]
 * @property {object | string} [modelReply] What OpenAI answers for every file
 * @property {string} [headShaAfterReview] Moves the head while the review runs
 * @property {{method: string, pathIncludes: string, status: number, times: number}[]} [githubErrors]
 * @property {object} [expect] See checkExpectations
 *
 * @typedef {{name: string, steps: Step[]}} Scenario
 */

function buildPayload(step, state) {
  return step.payload ?? {
    action: step.action ?? "opened",
    pull_request: { number: 7, title: "Scenario", body: "", head: { sha: state.headSha } },
    repository: { name: "repo", full_name: "acme/repo", owner: { login: "acme" } },
  };
}

const SIGNATURE_FLAG = { valid: "--sign", bad: "--bad-signature", missing: "--omit-signature" };

/** The ack comes before the job is queued, so idle only counts once it has lasted. */
async function waitForQueue(queue) {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let idleSince = null;
  while (Date.now() < deadline) {
    const idle = sum(await queue.getJobCounts(...UNFINISHED)) === 0;
    if (!idle) idleSince = null;
    else if (idleSince === null) idleSince = Date.now();
    else if (Date.now() - idleSince >= QUIET_MS) return true;
    await sleep(POLL_MS);
  }
  return false;
}

async function runStep(step, state, control, queue) {
  for (const key of PR_STATE) {
    if (step[key] !== undefined) state[key] = structuredClone(step[key]);
  }
  if (step.headShaAfterReview === undefined) state.headShaAfterReview = null;
  state.githubWrites = [];
  state.modelPrompts = [];

  const { stdout } = await control(
    "http", "POST", "/api/webhooks",
    "--event", step.event ?? "pull_request",
    "--delivery", randomUUID(),
    "--body", JSON.stringify(buildPayload(step, state)),
    SIGNATURE_FLAG[step.signature ?? "valid"],
  );
  const finished = await waitForQueue(queue);
  return {
    httpStatus: Number(/^STATUS (\d+)$/m.exec(stdout)?.[1]),
    allJobsFinished: finished,
    failedJobs: await queue.getFailedCount(),
    modelPrompts: state.modelPrompts,
    githubWrites: state.githubWrites,
    comments: state.comments.map((comment) => comment.body),
    inlineComments: state.inlineReviews.flatMap((review) => (
      review.comments.map(({ path: file, line, body }) => ({ path: file, line, body }))
    )),
  };
}

/**
 * Boots a fresh app and Redis, delivers each step, and reports what GitHub ended up with.
 * An app that does not start is a result, not an exception.
 * @param {Scenario} scenario
 */
async function runScenario(scenario) {
  const state = createState();
  const fakes = await startFakeServices(state);
  // `env` adds to the inherited environment, so nothing here reads process.env.
  const env = [
    `VERIFY_RUN_ID=scenario-${randomUUID()}`,
    `GH_API_URL=${fakes.githubUrl}`,
    `OPENAI_BASE_URL=${fakes.openaiUrl}`,
    "VERIFY_USE_REAL_CREDENTIALS=0",
  ];
  const control = (...args) => run("env", [...env, CONTROL, ...args], { maxBuffer: 50 * 1024 * 1024 });
  let queue;
  try {
    const launched = await control("launch").catch((error) => ({ error: error.stderr || error.message }));
    if (launched.error) return { name: scenario.name, launchError: launched.error.slice(-3000), steps: [] };

    const port = Number(/redis=127\.0\.0\.1:(\d+)/.exec(launched.stdout)[1]);
    queue = new Queue("pr-review", { connection: { host: "127.0.0.1", port } });
    const steps = [];
    for (const step of scenario.steps) steps.push(await runStep(step, state, control, queue));

    const log = stripVTControlCharacters((await control("logs")).stdout);
    return {
      name: scenario.name,
      steps,
      problemsLogged: log.split("\n").filter((line) => /^(error|warn):/.test(line)).slice(-20),
      unsupportedRequests: state.unsupportedRequests,
    };
  } finally {
    await queue?.close();
    await control("cleanup");
    fakes.close();
  }
}

/** Compares only the keys that `expect` names. */
function checkExpectations(expect, seen) {
  const actual = {
    httpStatus: seen.httpStatus,
    comments: seen.comments.length,
    modelCalls: seen.modelPrompts.length,
    githubWrites: seen.githubWrites.length,
    failedJobs: seen.failedJobs,
    inlineLines: seen.inlineComments.map((c) => `${c.path}:${c.line}`),
  };
  const text = seen.comments.join("\n");
  const failures = seen.allJobsFinished ? [] : ["jobs were still unfinished at the time limit"];
  for (const [key, wanted] of Object.entries(expect)) {
    if (key === "commentIncludes") {
      failures.push(...wanted.filter((s) => !text.includes(s)).map((s) => `no comment includes "${s}"`));
    } else if (key === "commentOmits") {
      failures.push(...wanted.filter((s) => text.includes(s)).map((s) => `a comment includes "${s}"`));
    } else if (!(key in actual)) {
      throw new Error(`Unknown expectation: ${key}`);
    } else if (JSON.stringify(actual[key]) !== JSON.stringify(wanted)) {
      failures.push(`${key}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual[key])}`);
    }
  }
  return failures;
}

async function main([file]) {
  const scenarios = JSON.parse(fs.readFileSync(file, "utf8"));
  let failed = 0;
  for (const scenario of scenarios) {
    const result = await runScenario(scenario);
    const failures = result.launchError
      ? [`the app did not start: ${result.launchError}`]
      : scenario.steps.flatMap((step, i) => (
        checkExpectations(step.expect ?? {}, result.steps[i]).map((f) => `step ${i + 1}: ${f}`)
      ));
    console.log(`${failures.length ? "FAIL" : "PASS"} ${scenario.name}`);
    if (failures.length) {
      failed += 1;
      console.log([...failures, ...(result.problemsLogged ?? [])].map((f) => `  ${f}`).join("\n"));
    }
  }
  console.log(`${scenarios.length - failed} of ${scenarios.length} scenarios passed`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(error);
    process.exit(2);
  });
}

module.exports = { runScenario, checkExpectations };
