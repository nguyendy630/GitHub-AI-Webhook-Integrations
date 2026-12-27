// Fake GitHub and OpenAI, served over HTTP on loopback, for run-scenario.js.
// GitHub is stateful: a comment the app posts is there when the app lists comments.

const http = require("node:http");

const BOT = { login: "review-bot", type: "Bot" };
const DEFAULT_MODEL_REPLY = { severity: "none", summary: "No issues.", suggestions: [], securityFlags: [] };

/**
 * `state` is the pull request as GitHub sees it plus what the app did to it.
 * The caller changes the first group between deliveries and reads the second.
 */
function createState() {
  return {
    headSha: "",
    files: [],
    modelReply: DEFAULT_MODEL_REPLY,
    headShaAfterReview: null,
    githubErrors: [],

    comments: [],
    inlineReviews: [],
    githubWrites: [],
    modelPrompts: [],
    unsupportedRequests: [],
    nextId: 1,
  };
}

function toGitHubFile({ filename, patch, status = "modified", previousFilename }) {
  const count = (sign) => (patch ?? "").split("\n").filter((line) => line.startsWith(sign)).length;
  const additions = count("+");
  const deletions = count("-");
  return {
    filename, status, patch, additions, deletions,
    changes: additions + deletions,
    previous_filename: previousFilename,
  };
}

/** Times only need to differ between writes, because the app compares them. */
function stamp(state) {
  return new Date(Date.UTC(2026, 0, 1) + state.nextId++ * 1000).toISOString();
}

const GITHUB_ROUTES = [
  ["GET", /^\/user$/, () => BOT],
  ["GET", /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/, (state, [number]) => ({
    number: Number(number), title: "Scenario", body: "", state: "open",
    user: { login: "author" },
    base: { ref: "main", sha: "0".repeat(40) },
    head: { ref: "feature", sha: state.headSha },
  })],
  ["GET", /\/pulls\/\d+\/files$/, (state) => state.files.map(toGitHubFile)],
  ["GET", /\/pulls\/\d+\/reviews$/, (state) => state.inlineReviews],
  ["POST", /\/pulls\/\d+\/reviews$/, (state, _ids, body) => {
    const review = { id: state.nextId++, user: BOT, ...body };
    state.inlineReviews.push(review);
    return review;
  }],
  ["GET", /\/issues\/\d+\/comments$/, (state) => state.comments],
  ["POST", /\/issues\/\d+\/comments$/, (state, _ids, { body }) => {
    const comment = { id: state.nextId++, user: BOT, body, updated_at: stamp(state) };
    state.comments.push(comment);
    return comment;
  }],
  ["PATCH", /\/issues\/comments\/(\d+)$/, (state, [id], { body }) => {
    const comment = state.comments.find((c) => c.id === Number(id));
    return comment && Object.assign(comment, { body, updated_at: stamp(state) });
  }],
  ["DELETE", /\/issues\/comments\/(\d+)$/, (state, [id]) => {
    state.comments = state.comments.filter((c) => c.id !== Number(id));
    return {};
  }],
];

function answerGitHub(state, method, url, body) {
  if (method !== "GET") state.githubWrites.push(`${method} ${url.pathname}`);

  const failure = state.githubErrors.find(
    (e) => e.times > 0 && e.method === method && url.pathname.includes(e.pathIncludes),
  );
  if (failure) {
    failure.times -= 1;
    return [failure.status, { message: "Failure requested by the scenario" }];
  }

  for (const [routeMethod, pattern, handle] of GITHUB_ROUTES) {
    const match = routeMethod === method && pattern.exec(url.pathname);
    if (!match) continue;
    const answer = handle(state, match.slice(1), body);
    if (!answer) return [404, { message: "Not Found" }];
    if (!Array.isArray(answer)) return [method === "POST" ? 201 : 200, answer];
    const perPage = Number(url.searchParams.get("per_page") ?? 30);
    const page = Number(url.searchParams.get("page") ?? 1);
    return [200, answer.slice((page - 1) * perPage, page * perPage)];
  }
  return null;
}

function answerOpenAI(state, method, url, body) {
  if (method !== "POST" || url.pathname !== "/responses") return null;
  state.modelPrompts.push(typeof body.input === "string" ? body.input : JSON.stringify(body.input));
  if (state.headShaAfterReview) state.headSha = state.headShaAfterReview;
  const text = typeof state.modelReply === "string" ? state.modelReply : JSON.stringify(state.modelReply);
  return [200, {
    id: "resp_fake", object: "response", status: "completed", model: body.model,
    output: [{
      id: "msg_fake", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    }],
  }];
}

async function readBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : {};
}

/** @returns {Promise<{githubUrl: string, openaiUrl: string, close: () => void}>} */
async function startFakeServices(state) {
  const server = http.createServer(async (request, response) => {
    const [, service, rest] = /^\/(github|openai)(\/.*)$/.exec(request.url) ?? [];
    const url = new URL(rest ?? request.url, "http://fake");
    const body = await readBody(request);
    const answerFrom = service === "openai" ? answerOpenAI : answerGitHub;
    let answer = answerFrom(state, request.method, url, body);
    if (!answer) {
      state.unsupportedRequests.push(`${request.method} ${request.url}`);
      answer = [501, { message: "The fake service does not support this request" }];
    }
    response.writeHead(answer[0], { "content-type": "application/json" });
    response.end(JSON.stringify(answer[1]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    githubUrl: `${base}/github`,
    openaiUrl: `${base}/openai`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

module.exports = { createState, startFakeServices };
