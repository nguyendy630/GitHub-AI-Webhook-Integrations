// Fails when a doc names a file, npm script, environment variable, or src/
// function that does not exist, so agent guidance cannot drift from the code.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const DOCS = [
    "AGENTS.md",
    "CLAUDE.md",
    "README.md",
    ".github/pull_request_template.md",
    ...fs.readdirSync(path.join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`),
];

const scripts = JSON.parse(read("package.json")).scripts;
const configSource = read("src/config.js");
const srcSource = fs.readdirSync(path.join(ROOT, "src"), { recursive: true })
    .filter((f) => String(f).endsWith(".js"))
    .map((f) => read(path.join("src", String(f))))
    .join("\n");

const FILE_PATH = /^(?:\.?[\w-]+\/)*[\w.-]+\.(?:js|json|md|ya?ml)$|^\.?[\w-]+(?:\/[\w-]+)*\/$/;
const ENV_VAR = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$|^PORT$/;
const FUNCTION_CALL = /^([a-zA-Z_$][\w$]*)\(\)$/;

function inlineCode(text) {
    const prose = text.replace(/```[\s\S]*?```/g, "");
    return [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
}

describe.each(DOCS)("%s", (doc) => {
    const text = read(doc);
    const code = inlineCode(text);

    test("every file path it names exists", () => {
        const named = code.filter((token) => FILE_PATH.test(token));
        const links = [...text.matchAll(/\]\(([^)#\s]+)/g)]
            .map((m) => m[1])
            .filter((href) => !/^[a-z]+:/.test(href))
            .map((href) => path.relative(ROOT, path.join(ROOT, path.dirname(doc), href)));
        const missing = [...named, ...links].filter((rel) => !fs.existsSync(path.join(ROOT, rel)));
        expect(missing).toEqual([]);
    });

    test("every npm script it names is in package.json", () => {
        const named = [...text.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]);
        expect(named.filter((name) => !(name in scripts))).toEqual([]);
    });

    test("every environment variable it names is read by src/config.js", () => {
        const named = code.filter((token) => ENV_VAR.test(token));
        expect(named.filter((name) => !configSource.includes(`"${name}"`))).toEqual([]);
    });

    test("every function it names is defined in src/", () => {
        const named = code.map((token) => FUNCTION_CALL.exec(token)).filter(Boolean).map((m) => m[1]);
        expect(named.filter((name) => !new RegExp(`function ${name}\\(`).test(srcSource))).toEqual([]);
    });
});

test("CLAUDE.md imports AGENTS.md so the two cannot drift", () => {
    expect(read("CLAUDE.md").split("\n")[0]).toBe("@AGENTS.md");
});

test("every shared skill is linked where Claude Code looks for it", () => {
    const resolve = (dir) => fs.readdirSync(path.join(ROOT, dir)).map((name) => fs.realpathSync(path.join(ROOT, dir, name)));
    expect(resolve(".claude/skills")).toEqual(expect.arrayContaining(resolve(".agents/skills")));
});
