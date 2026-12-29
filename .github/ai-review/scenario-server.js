// MCP server with one tool, run_scenario, so the reviewer can run the app without a shell.
//   node scenario-server.js <port>
// It answers each JSON-RPC request with plain JSON: no sessions and no streaming.

const http = require("node:http");
const { runScenario } = require("../../.agents/skills/verify-webhook-reviewer/scripts/run-scenario");

const MAX_RUNS = 6;
const MAX_RESULT_CHARS = 20_000;

const string = { type: "string" };
const STEP = {
  type: "object",
  description: "One webhook delivery for pull request #7. Omitted pull request state carries over from the step before.",
  additionalProperties: false,
  properties: {
    event: { ...string, description: "Default pull_request" },
    action: { ...string, description: "Default opened" },
    payload: { type: "object", description: "Replaces the generated webhook payload" },
    signature: { enum: ["valid", "bad", "missing"] },
    headSha: { ...string, description: "The head commit on GitHub. Set it in the first step" },
    files: {
      type: "array",
      description: "The files GitHub lists for the pull request",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["filename"],
        properties: {
          filename: string,
          patch: { ...string, description: "Unified diff hunks, starting with @@" },
          status: { ...string, description: "Default modified" },
          previousFilename: string,
        },
      },
    },
    modelReply: {
      description: "OpenAI's answer for every file: an object is sent as JSON, a string as it is. "
        + "Shape: {severity, summary, suggestions: [{text, blocking, line}], securityFlags: [], previousFindings: [{id, status}]}",
      type: ["object", "string"],
    },
    headShaAfterReview: { ...string, description: "Moves the head once OpenAI has answered" },
    githubErrors: {
      type: "array",
      description: "GitHub answers matching requests with this status, `times` times",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["method", "pathIncludes", "status", "times"],
        properties: { method: string, pathIncludes: string, status: { type: "integer" }, times: { type: "integer" } },
      },
    },
  },
};

const TOOL = {
  name: "run_scenario",
  description: "Boots the app at the head commit with a fresh Redis, delivers the steps in order, waits for the queue "
    + "after each one, and returns the HTTP status, the comments GitHub holds, inline comments, writes to GitHub, "
    + `and logged problems. At most ${MAX_RUNS} runs for each review.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["name", "steps"],
    properties: {
      name: { ...string, description: "What this scenario checks" },
      steps: { type: "array", minItems: 1, maxItems: 6, items: STEP },
      showPrompts: { type: "boolean", description: "Return the prompts sent to OpenAI, not only their count" },
    },
  },
};

let runs = 0;

/** Prompts are long and rarely matter, so they cost tokens only on request. */
function toReport(result, showPrompts) {
  const steps = result.steps.map(({ modelPrompts, ...step }) => ({
    ...step,
    modelCalls: modelPrompts.length,
    ...(showPrompts && { modelPrompts }),
  }));
  return JSON.stringify({ ...result, steps }, null, 1).slice(0, MAX_RESULT_CHARS);
}

async function callTool({ name, arguments: scenario }) {
  if (name !== TOOL.name) throw new Error(`Unknown tool: ${name}`);
  if (runs >= MAX_RUNS) throw new Error(`The limit of ${MAX_RUNS} scenarios is used up. Write the review now.`);
  runs += 1;
  const report = toReport(await runScenario(scenario), scenario.showPrompts);
  console.log(`${JSON.stringify(scenario)}\n${report}\n`);
  return report;
}

async function answer({ method, params }) {
  if (method === "initialize") {
    return {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "e2e", version: "1.0.0" },
    };
  }
  if (method === "tools/list") return { tools: [TOOL] };
  if (method === "tools/call") {
    // Claude can read and act on a tool error, but not on a protocol error.
    const [text, isError] = await callTool(params).then((t) => [t, false], (error) => [error.message, true]);
    return { content: [{ type: "text", text }], isError };
  }
  return {};
}

const server = http.createServer(async (request, response) => {
  if (request.method !== "POST") return response.writeHead(405).end();
  let text = "";
  for await (const chunk of request) text += chunk;
  const message = JSON.parse(text);
  if (message.id === undefined) return response.writeHead(202).end();
  const result = await answer(message);
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
});

server.listen(Number(process.argv[2]), "127.0.0.1");
