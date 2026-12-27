const { getAddedLines, getCommentableLines, getDeletedLines } = require("../../src/services/diffParser");

describe("hunk coordinates", () => {
    const patch = [
        "@@ -10,4 +20,5 @@ function first() {",
        " context at old 10 / new 20",
        "-removed at old 11",
        "+added at new 21",
        "+added at new 22",
        " context at old 12 / new 23",
        " context at old 13 / new 24",
        "@@ -50,3 +61,2 @@",
        " context at old 50 / new 61",
        "-removed at old 51",
        "-removed at old 52",
    ].join("\n");

    it("numbers added lines on the new (+) side across hunks", () => {
        expect(getAddedLines(patch)).toEqual([
            { lineNumber: 21, content: "added at new 21" },
            { lineNumber: 22, content: "added at new 22" },
        ]);
    });

    it("lists added and context lines of every hunk as commentable, on the new side only", () => {
        expect([...getCommentableLines(patch)]).toEqual([20, 21, 22, 23, 24, 61]);
    });

    it("lists no commentable lines for a hunk that only deletes", () => {
        expect(getCommentableLines("@@ -1,2 +0,0 @@\n-a\n-b").size).toBe(0);
    });

    it("does not count the no-newline marker as a commentable line", () => {
        const noNewlinePatch = [
            "@@ -1 +1,2 @@",
            "-a",
            "\\ No newline at end of file",
            "+a",
            "+b",
            "\\ No newline at end of file",
        ].join("\n");

        expect([...getCommentableLines(noNewlinePatch)]).toEqual([1, 2]);
    });

    it("numbers deleted lines on the old (-) side across hunks", () => {
        expect(getDeletedLines(patch)).toEqual([
            { lineNumber: 11, content: "removed at old 11" },
            { lineNumber: 51, content: "removed at old 51" },
            { lineNumber: 52, content: "removed at old 52" },
        ]);
    });

    it("keeps an added line whose content starts with ++ and numbers the lines after it", () => {
        const incrementPatch = ["@@ -1,1 +1,3 @@", " let i = 0;", "+++i;", "+i++;"].join("\n");

        expect(getAddedLines(incrementPatch)).toEqual([
            { lineNumber: 2, content: "++i;" },
            { lineNumber: 3, content: "i++;" },
        ]);
    });

    it("keeps a deleted line whose content starts with -- and numbers the lines after it", () => {
        const decrementPatch = ["@@ -1,3 +1,1 @@", " let i = 0;", "---i;", "-i--;"].join("\n");

        expect(getDeletedLines(decrementPatch)).toEqual([
            { lineNumber: 2, content: "--i;" },
            { lineNumber: 3, content: "i--;" },
        ]);
    });

    it("still skips the ---/+++ file headers of a full git diff", () => {
        const fullDiff = [
            "diff --git a/f.js b/f.js",
            "--- a/f.js",
            "+++ b/f.js",
            "@@ -1,1 +1,1 @@",
            "-old",
            "+new",
        ].join("\n");

        expect(getAddedLines(fullDiff)).toEqual([{ lineNumber: 1, content: "new" }]);
        expect(getDeletedLines(fullDiff)).toEqual([{ lineNumber: 1, content: "old" }]);
    });
});

// Property: for any edit script, every added line's number indexes its content in the
// new file and every deleted line's number indexes its content in the old file.
describe("hunk coordinates (generated edit scripts)", () => {
    function mulberry32(seed) {
        return () => {
            seed = (seed + 0x6d2b79f5) | 0;
            let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    const PREFIXES = ["", "++", "--", "+", "-", " ", "@@ "];

    function randomLine(rand, tag) {
        return PREFIXES[Math.floor(rand() * PREFIXES.length)] + tag;
    }

    function generateCase(rand) {
        const oldStart = 1 + Math.floor(rand() * 200);
        const newStart = 1 + Math.floor(rand() * 200);
        const ops = [];
        const length = 1 + Math.floor(rand() * 25);
        for (let i = 0; i < length; i++) {
            const r = rand();
            ops.push(r < 0.4 ? "keep" : r < 0.7 ? "add" : "del");
        }

        const body = [];
        const oldLines = new Map();
        const newLines = new Map();
        let oldNo = oldStart;
        let newNo = newStart;
        ops.forEach((op, i) => {
            const text = randomLine(rand, `line${i}`);
            if (op === "keep") {
                body.push(` ${text}`);
                oldNo++;
                newNo++;
            } else if (op === "add") {
                body.push(`+${text}`);
                newLines.set(newNo++, text);
            } else {
                body.push(`-${text}`);
                oldLines.set(oldNo++, text);
            }
        });

        const header = `@@ -${oldStart},${oldNo - oldStart} +${newStart},${newNo - newStart} @@`;
        return { patch: [header, ...body].join("\n"), oldLines, newLines };
    }

    it("matches an independent oracle for 500 generated hunks", () => {
        const rand = mulberry32(0xc0ffee);
        for (let n = 0; n < 500; n++) {
            const { patch, oldLines, newLines } = generateCase(rand);

            const added = getAddedLines(patch);
            const deleted = getDeletedLines(patch);

            expect({ patch, added }).toEqual({
                patch,
                added: [...newLines].map(([lineNumber, content]) => ({ lineNumber, content })),
            });
            expect({ patch, deleted }).toEqual({
                patch,
                deleted: [...oldLines].map(([lineNumber, content]) => ({ lineNumber, content })),
            });
        }
    });
});
