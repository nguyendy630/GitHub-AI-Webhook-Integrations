// End-to-end harness: webhook payload -> handler -> queue -> worker -> GitHub comment.
// Only the external systems are faked (Redis/BullMQ, OpenAI, GitHub REST).
// Everything in src/ between them runs for real.
const mockQueuedJobs = [];
const mockProcessors = [];
const mockCreateResponse = jest.fn();

jest.mock("bullmq", () => ({
    Queue: function Queue(name, opts) {
        return {
            name,
            opts,
            // Mirrors BullMQ: adding a jobId the queue still holds returns the existing job.
            add: async (jobName, data, jobOpts) => {
                const existing = jobOpts && jobOpts.jobId && mockQueuedJobs.find(j => j.opts && j.opts.jobId === jobOpts.jobId);
                if (existing) return existing;
                const job = { id: String(mockQueuedJobs.length + 1), name: jobName, data, opts: jobOpts, attemptsMade: 0 };
                mockQueuedJobs.push(job);
                return job;
            },
        };
    },
    Worker: function Worker(name, processor) {
        mockProcessors.push({ name, processor });
        return { on: jest.fn(), close: jest.fn() };
    },
}));
let mockOctokit;
jest.mock("../../src/services/octokitClient", () => ({ getOctokit: async () => mockOctokit }));
jest.mock("openai", () => ({
    OpenAI: function OpenAI() {
        return { responses: { create: mockCreateResponse } };
    },
}));
jest.mock("../../src/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

let handler;

const MARKER = "<!-- ai-code-review -->";
const BOT = { login: "review-bot", type: "Bot" };

function createFakeGitHub() {
    const state = {
        headSha: "sha-1",
        files: [],
        comments: [],
        nextId: 100,
    };
    const octokit = {
        pulls: {
            get: async ({ pull_number }) => ({
                data: {
                    number: pull_number,
                    title: "t",
                    body: "",
                    state: "open",
                    user: { login: "author" },
                    base: { ref: "main", sha: "base" },
                    head: { ref: "feature", sha: state.headSha },
                },
            }),
        },
        rest: {
            pulls: {
                listFiles: async ({ page }) => ({ status: 200, data: page === 1 ? state.files : [] }),
            },
        },
        issues: {
            listComments: async ({ page }) => ({ data: page === 1 ? state.comments.map(c => ({ ...c })) : [] }),
            createComment: async ({ body }) => {
                const comment = { id: state.nextId++, body, user: BOT };
                state.comments.push(comment);
                return { data: { ...comment } };
            },
            updateComment: async ({ comment_id, body }) => {
                const comment = state.comments.find(c => c.id === comment_id);
                comment.body = body;
                return { data: { ...comment } };
            },
            deleteComment: async ({ comment_id }) => {
                state.comments = state.comments.filter(c => c.id !== comment_id);
                return {};
            },
        },
        users: { getAuthenticated: async () => ({ data: { login: BOT.login } }) },
    };
    return { state, octokit };
}

function pullRequestEvent(action = "opened", headSha = "sha-1") {
    return {
        action,
        pull_request: { number: 7, title: "Add parser", body: "", head: { sha: headSha } },
        repository: { name: "repo", full_name: "acme/repo", owner: { login: "acme" } },
    };
}

function aiReplies(reply) {
    mockCreateResponse.mockResolvedValue({ output_text: JSON.stringify(reply) });
}

async function deliver(event, payload) {
    const before = mockQueuedJobs.length;
    await handler.handleEvent(event, payload);
    return mockQueuedJobs.slice(before);
}

async function runJob(job) {
    const { processor } = mockProcessors.find(p => p.name === "pr-review");
    return processor(job);
}

function botReviewComments(state) {
    return state.comments.filter(c => c.body.includes(MARKER));
}

describe("review pipeline (webhook -> queue -> worker -> GitHub)", () => {
    let github;

    beforeEach(() => {
        mockQueuedJobs.length = 0;
        mockCreateResponse.mockReset();
        github = createFakeGitHub();
        github.state.files = [{
            filename: "src/parser.js",
            status: "modified",
            additions: 1,
            deletions: 1,
            changes: 2,
            patch: "@@ -1,2 +1,2 @@\n const a = 1;\n-let i = 0;\n+let i = 1;",
        }];
        mockOctokit = github.octokit;
        // Fresh module state: services caches the bot login and comment locks.
        jest.resetModules();
        mockProcessors.length = 0;
        handler = require("../../src/webhooks/handler");
        require("../../src/queue/reviewWorker");
    });

    it("turns a PR opened webhook into exactly one marked review comment", async () => {
        aiReplies({ severity: "medium", summary: "Off-by-one risk", suggestions: [{ text: "Start at 0", blocking: true }] });

        const jobs = await deliver("pull_request", pullRequestEvent("opened"));
        expect(jobs).toHaveLength(1);
        expect(jobs[0].data).toEqual({ owner: "acme", repo: "repo", prNumber: 7 });

        await runJob(jobs[0]);

        const comments = botReviewComments(github.state);
        expect(comments).toHaveLength(1);
        expect(comments[0].body).toContain("src/parser.js");
        expect(comments[0].body).toContain("Off-by-one risk");
    });

    it("does not enqueue anything for ignored PR actions or other events", async () => {
        expect(await deliver("pull_request", pullRequestEvent("closed"))).toHaveLength(0);
        expect(await deliver("ping", { zen: "hi" })).toHaveLength(0);
    });

    it("a retried job updates the existing comment instead of posting a duplicate", async () => {
        aiReplies({ severity: "low", summary: "First pass" });
        const [job] = await deliver("pull_request", pullRequestEvent("opened"));
        await runJob(job);

        aiReplies({ severity: "low", summary: "Second pass" });
        await runJob({ ...job, attemptsMade: 1 });

        const comments = botReviewComments(github.state);
        expect(comments).toHaveLength(1);
        expect(comments[0].body).toContain("Second pass");
        expect(comments[0].body).not.toContain("First pass");
    });

    it("a redelivered webhook for the same head commit runs one paid AI review", async () => {
        aiReplies({ severity: "low", summary: "Once" });

        const first = await deliver("pull_request", pullRequestEvent("opened"));
        const redelivered = await deliver("pull_request", pullRequestEvent("opened"));
        expect(first).toHaveLength(1);
        expect(redelivered).toHaveLength(0);

        await runJob(first[0]);

        expect(mockCreateResponse).toHaveBeenCalledTimes(1);
        expect(botReviewComments(github.state)).toHaveLength(1);
    });

    it("a new head commit enqueues a fresh review", async () => {
        const [first] = await deliver("pull_request", pullRequestEvent("opened", "sha-1"));
        const [second] = await deliver("pull_request", pullRequestEvent("synchronize", "sha-2"));

        expect(second).toBeDefined();
        expect(second.id).not.toBe(first.id);
    });

    it("the same job run twice concurrently still yields one comment", async () => {
        aiReplies({ severity: "low", summary: "Concurrent" });
        const [job] = await deliver("pull_request", pullRequestEvent("opened"));

        await Promise.all([runJob(job), runJob({ ...job, attemptsMade: 1 })]);

        expect(botReviewComments(github.state)).toHaveLength(1);
    });

    it("a new push replaces the old review with a no-issues note once issues are fixed", async () => {
        aiReplies({ severity: "high", summary: "SQL injection" });
        await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

        github.state.headSha = "sha-2";
        aiReplies({ severity: "none", summary: "Clean" });
        await runJob((await deliver("pull_request", pullRequestEvent("synchronize", "sha-2")))[0]);

        const comments = botReviewComments(github.state);
        expect(comments).toHaveLength(1);
        expect(comments[0].body).toContain("No issues found");
        expect(comments[0].body).not.toContain("SQL injection");
    });

    it("a new push re-checks the previous findings and shows which were fixed", async () => {
        aiReplies({ severity: "medium", summary: "Off-by-one risk", suggestions: [{ text: "Start at 0", blocking: true }] });
        await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

        github.state.headSha = "sha-2";
        aiReplies({ severity: "none", summary: "Loop fixed", previousFindings: [{ id: 1, status: "fixed" }] });
        await runJob((await deliver("pull_request", pullRequestEvent("synchronize", "sha-2")))[0]);

        const secondPrompt = mockCreateResponse.mock.calls[1][0].input;
        expect(secondPrompt).toContain("## Previous findings:");
        expect(secondPrompt).toContain("1. [suggestion, blocking] Start at 0");

        const comments = botReviewComments(github.state);
        expect(comments).toHaveLength(1);
        expect(comments[0].body).toContain("**Fixed since last review:**");
        expect(comments[0].body).toContain("Start at 0");
        expect(comments[0].body).not.toContain("**Still open:**");
    });

    it("posts nothing on a clean PR that has no prior review", async () => {
        aiReplies({ severity: "none", summary: "Clean" });

        await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

        expect(github.state.comments).toHaveLength(0);
    });

    it("skips posting when the PR head moved during review", async () => {
        mockCreateResponse.mockImplementation(async () => {
            github.state.headSha = "sha-newer";
            return { output_text: JSON.stringify({ severity: "high", summary: "Stale finding" }) };
        });

        await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

        expect(github.state.comments).toHaveLength(0);
    });

    it("reports an out-of-enum model severity as a failed file, not a silent approval", async () => {
        aiReplies({ severity: "critical", summary: "Remote code execution" });

        await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

        const comments = botReviewComments(github.state);
        expect(comments).toHaveLength(1);
        expect(comments[0].body).toContain("1 file(s) could not be reviewed");
    });
});
