// End-to-end harness: webhook payload -> handler -> queue -> worker -> GitHub comment and inline review.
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
        commits: [{ commit: { message: "Add parser\n\nLong body" } }],
        commitsError: null,
        comments: [],
        reviews: [],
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
            listReviews: async ({ page }) => ({ data: page === 1 ? state.reviews.map(r => ({ ...r })) : [] }),
            createReview: jest.fn(async ({ body, commit_id, comments }) => {
                const review = { id: state.nextId++, body, commit_id, comments, user: BOT };
                state.reviews.push(review);
                return { data: { ...review } };
            }),
        },
        rest: {
            pulls: {
                listFiles: async ({ page }) => ({ status: 200, data: page === 1 ? state.files : [] }),
                listCommits: async ({ page }) => {
                    if (state.commitsError) throw new Error(state.commitsError);
                    return { data: page === 1 ? state.commits : [] };
                },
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

    it("sends the PR title and commit subjects to the model as the change's intent", async () => {
        github.state.commits = [
            { commit: { message: "Add parser\n\nLong body" } },
            { commit: { message: "Fix off-by-one" } },
        ];
        aiReplies({ severity: "none", summary: "ok" });

        await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

        const prompt = mockCreateResponse.mock.calls[0][0].input;
        expect(prompt).toContain("## Intent:");
        expect(prompt).toContain("Pull request title: t");
        expect(prompt).toContain("- Add parser");
        expect(prompt).toContain("- Fix off-by-one");
        expect(prompt).not.toContain("Long body");
    });

    it("still reviews, without an intent block, when the commits cannot be fetched", async () => {
        github.state.commitsError = "GitHub is down";
        aiReplies({ severity: "medium", summary: "Off-by-one risk", suggestions: [{ text: "Start at 0", blocking: true }] });

        await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

        expect(mockCreateResponse.mock.calls[0][0].input).not.toContain("Commit subjects:");
        expect(botReviewComments(github.state)).toHaveLength(1);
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
            return { output_text: JSON.stringify({ severity: "high", summary: "Stale finding", suggestions: [{ text: "Start at 0", blocking: true, line: 2 }] }) };
        });

        await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

        expect(github.state.comments).toHaveLength(0);
        expect(github.state.reviews).toHaveLength(0);
    });

    it("reports an out-of-enum model severity as a failed file, not a silent approval", async () => {
        aiReplies({ severity: "critical", summary: "Remote code execution" });

        await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

        const comments = botReviewComments(github.state);
        expect(comments).toHaveLength(1);
        expect(comments[0].body).toContain("1 file(s) could not be reviewed");
    });

    describe("inline review", () => {
        const LINED = { text: "Start at 0", blocking: true, line: 2 };
        const UNLINED = { text: "Add a test", blocking: false };

        it("puts findings with a line on that line, and keeps every finding in the summary", async () => {
            aiReplies({
                severity: "medium",
                summary: "Off-by-one risk",
                suggestions: [LINED, { text: "Rename a", blocking: false, line: 1 }, UNLINED],
                securityFlags: ["Unchecked input"],
            });

            await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

            expect(github.octokit.pulls.createReview).toHaveBeenCalledTimes(1);
            expect(github.octokit.pulls.createReview).toHaveBeenCalledWith({
                owner: "acme",
                repo: "repo",
                pull_number: 7,
                commit_id: "sha-1",
                event: "COMMENT",
                body: expect.stringContaining("<!-- ai-inline-review -->"),
                comments: [
                    { path: "src/parser.js", line: 2, side: "RIGHT", body: "🚫 Blocking: Start at 0" },
                    { path: "src/parser.js", line: 1, side: "RIGHT", body: "📝 Nit: Rename a" },
                ],
            });
            const [summary] = botReviewComments(github.state);
            expect(summary.body).toContain("🚫 Blocking: Start at 0");
            expect(summary.body).toContain("📝 Nit: Rename a");
            expect(summary.body).toContain("📝 Nit: Add a test");
            expect(summary.body).toContain("Unchecked input");
        });

        it("creates no review when no finding has a line", async () => {
            aiReplies({ severity: "medium", summary: "Untested", suggestions: [UNLINED] });

            await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

            expect(github.state.reviews).toHaveLength(0);
            expect(botReviewComments(github.state)[0].body).toContain("Add a test");
        });

        it("leaves out a file rated none, as the summary does", async () => {
            github.state.files.push({ ...github.state.files[0], filename: "src/clean.js" });
            mockCreateResponse.mockImplementation(async ({ input }) => ({
                output_text: JSON.stringify(input.includes("src/clean.js")
                    ? { severity: "none", summary: "Fine", suggestions: [{ text: "Optional idea", blocking: false, line: 2 }] }
                    : { severity: "medium", summary: "Off-by-one risk", suggestions: [LINED] }),
            }));

            await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

            expect(github.state.reviews).toHaveLength(1);
            expect(github.state.reviews[0].comments.map(c => c.path)).toEqual(["src/parser.js"]);
            expect(botReviewComments(github.state)[0].body).not.toContain("src/clean.js");
        });

        it("creates the review after the summary is posted", async () => {
            aiReplies({ severity: "medium", summary: "Off-by-one risk", suggestions: [LINED] });
            const createReview = github.octokit.pulls.createReview.getMockImplementation();
            let summariesAtReview;
            github.octokit.pulls.createReview.mockImplementation(async (request) => {
                summariesAtReview = botReviewComments(github.state).length;
                return createReview(request);
            });

            await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

            expect(summariesAtReview).toBe(1);
            expect(github.state.reviews).toHaveLength(1);
        });

        it("a retry with different findings after the summary post failed puts only those in the summary and the review", async () => {
            aiReplies({ severity: "medium", summary: "Off-by-one risk", suggestions: [LINED] });
            const [job] = await deliver("pull_request", pullRequestEvent("opened"));
            const createComment = github.octokit.issues.createComment;
            github.octokit.issues.createComment = async () => { throw new Error("GitHub unavailable"); };
            await expect(runJob(job)).rejects.toThrow("GitHub unavailable");

            github.octokit.issues.createComment = createComment;
            aiReplies({ severity: "low", summary: "Style", suggestions: [{ text: "Use const", blocking: false, line: 1 }] });
            await runJob({ ...job, attemptsMade: 1 });

            expect(github.state.reviews.map(r => r.comments.map(c => c.body))).toEqual([["📝 Nit: Use const"]]);
            const summaries = botReviewComments(github.state);
            expect(summaries).toHaveLength(1);
            expect(summaries[0].body).toContain("📝 Nit: Use const");
            expect(summaries[0].body).not.toContain("Start at 0");
        });

        it("the same job run twice concurrently creates one review", async () => {
            aiReplies({ severity: "medium", summary: "Off-by-one risk", suggestions: [LINED] });
            const [job] = await deliver("pull_request", pullRequestEvent("opened"));

            await Promise.all([runJob(job), runJob({ ...job, attemptsMade: 1 })]);

            expect(github.state.reviews).toHaveLength(1);
        });

        it("posts the summary when GitHub rejects the review", async () => {
            aiReplies({ severity: "medium", summary: "Off-by-one risk", suggestions: [LINED] });
            github.octokit.pulls.createReview.mockRejectedValue(new Error("Unprocessable Entity"));

            await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

            expect(github.octokit.pulls.createReview).toHaveBeenCalledTimes(1);
            expect(github.state.reviews).toHaveLength(0);
            expect(botReviewComments(github.state)[0].body).toContain("Start at 0");
        });

        it("a new push reviews only its new findings inline, on the new commit", async () => {
            aiReplies({ severity: "medium", summary: "Off-by-one risk", suggestions: [LINED] });
            await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

            github.state.headSha = "sha-2";
            aiReplies({
                severity: "medium",
                summary: "Still off by one",
                suggestions: [{ text: "Use const", blocking: false, line: 2 }],
                previousFindings: [{ id: 1, status: "still_present" }],
            });
            await runJob((await deliver("pull_request", pullRequestEvent("synchronize", "sha-2")))[0]);

            expect(github.state.reviews.map(r => [r.commit_id, r.comments.map(c => c.body)])).toEqual([
                ["sha-1", ["🚫 Blocking: Start at 0"]],
                ["sha-2", ["📝 Nit: Use const"]],
            ]);
        });

        it("a new push with only a still-open finding creates no second review", async () => {
            aiReplies({ severity: "medium", summary: "Off-by-one risk", suggestions: [LINED] });
            await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

            github.state.headSha = "sha-2";
            aiReplies({ severity: "medium", summary: "Still off by one", previousFindings: [{ id: 1, status: "still_present" }] });
            await runJob((await deliver("pull_request", pullRequestEvent("synchronize", "sha-2")))[0]);

            expect(github.state.reviews.map(r => r.commit_id)).toEqual(["sha-1"]);
            expect(botReviewComments(github.state)[0].body).toContain("**Still open:**");
        });

        it("a new push where the model repeats a still-open finding as a new suggestion creates no second review", async () => {
            aiReplies({ severity: "medium", summary: "Off-by-one risk", suggestions: [LINED] });
            await runJob((await deliver("pull_request", pullRequestEvent("opened")))[0]);

            github.state.headSha = "sha-2";
            aiReplies({
                severity: "medium",
                summary: "Still off by one",
                suggestions: [LINED],
                previousFindings: [{ id: 1, status: "still_present" }],
            });
            await runJob((await deliver("pull_request", pullRequestEvent("synchronize", "sha-2")))[0]);

            expect(github.state.reviews.map(r => r.commit_id)).toEqual(["sha-1"]);
            const [summary] = botReviewComments(github.state);
            expect(summary.body.match(/Start at 0/g)).toHaveLength(1);
            expect(summary.body).toMatch(/\*\*Still open:\*\*\n.*Start at 0/);
        });
    });
});
