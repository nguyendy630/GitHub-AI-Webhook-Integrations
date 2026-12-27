const logger = require("../utils/logger");

/** @typedef {import("../types").DiffLine} DiffLine */

const JAVASCRIPT_FUNCTION_PATTERNS = {
    function: /^\s*(export\s+)?(async\s+)?function\s+\w+\s*\(/,
    arrow: /^\s*(export\s+)?(const|let|var)\s+\w+\s*=\s*(async\s*)?\([^)]*\)\s*=>/,
    expression:
        /^\s*(export\s+)?(const|let|var)\s+\w+\s*=\s*(async\s+)?function\s*\(/,
    method: /^\s*(async\s+)?(\w+)\s*\([^)]*\)\s*{/,
};

const FUNCTION_PATTERNS = {
    js: JAVASCRIPT_FUNCTION_PATTERNS,
    ts: JAVASCRIPT_FUNCTION_PATTERNS,
    py: {
        function: /^\s*(async\s+)?def\s+\w+\s*\(/,
    },
    java: {
        function:
            /^\s*(public|private|protected)?\s*(static)?\s*(final)?\s*[\w<>[\],\s]+\s+\w+\s*\(/,
    },
    go: {
        function: /^\s*func\s+(\(\w+\s+\*?\w+\)\s*)?\w+\s*\(/,
    },
};

const IMPORT_PATTERNS = {
    js: /(import\s+[^;]*\s+from\s+['"][^'"]+['"]|require\s*\(\s*['"])/,
    ts: /(import\s+[^;]*\s+from\s+['"][^'"]+['"]|require\s*\(\s*['"])/,
    py: /(import\s+|from\s+.*import)/,
    java: /import\s+/,
    go: /import\s+\(/,
    rust: /use\s+/,
    ruby: /require\s+/,
};

const TEST_PATTERNS = {
    js: /describe\s*\(/,
    ts: /describe\s*\(/,
    py: /def\s+test_/,
    java: /@Test/,
    go: /func\s+Test/,
    rust: /#[cfg(test)]/,
    ruby: /describe\s*\(/,
};

const EXCLUDE_PATTERNS = {
    commonPatterns: /^\s*(for|while|if|else|switch|catch)\s*\(/,
};

/**
 * @param {string} patch
 * @returns {{addedLines: DiffLine[], commentableLines: Set<number>}}
 */
function parseNewSide(patch) {
    const lines = patch.split("\n");
    const addedLines = [];
    const commentableLines = new Set();

    let newLineNumber = 0;
    let inHunk = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // Hunk header
        const hunkMatch = line.match(
            /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/,
        );

        if (hunkMatch) {
            newLineNumber = parseInt(hunkMatch[1], 10);
            inHunk = true;
            continue;
        }

        // "+++ b/file" is a file header only outside a hunk; inside one it is an added "++..." line.
        if (!inHunk || line.startsWith("diff ")) {
            inHunk = false;
            continue;
        }

        // Added line
        if (line.startsWith("+")) {
            addedLines.push({
                lineNumber: newLineNumber,
                content: line.slice(1),
            });
            commentableLines.add(newLineNumber);
            newLineNumber++;
            continue;
        }

        // Context line
        if (line.startsWith(" ")) {
            commentableLines.add(newLineNumber);
            newLineNumber++;
            continue;
        }
    }

    return { addedLines, commentableLines };
}

/**
 * Parses patch for added lines.
 * @param {string} patch
 * @returns {DiffLine[]} Added lines, numbered on the new side
 */
function getAddedLines(patch) {
    return parseNewSide(patch).addedLines;
}

/**
 * Lists the lines an inline comment can attach to on the new side of the patch.
 * @param {string} patch
 * @returns {Set<number>} Line numbers of added and context lines
 */
function getCommentableLines(patch) {
    return parseNewSide(patch).commentableLines;
}

/**
 * Parses patch for removed lines.
 * @param {string} patch
 * @returns {DiffLine[]} Removed lines, numbered on the old side
 */
function getDeletedLines(patch) {
    const lines = patch.split("\n");
    const deletedLines = [];

    let oldLineNumber = 0;
    let inHunk = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // Hunk header
        const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/);

        if (hunkMatch) {
            oldLineNumber = parseInt(hunkMatch[1], 10);
            inHunk = true;
            continue;
        }

        // "--- a/file" is a file header only outside a hunk; inside one it is a deleted "--..." line.
        if (!inHunk || line.startsWith("diff ")) {
            inHunk = false;
            continue;
        }

        // Removed line
        if (line.startsWith("-")) {
            deletedLines.push({
                lineNumber: oldLineNumber,
                content: line.slice(1),
            });

            oldLineNumber++;
            continue;
        }

        // Context line
        if (line.startsWith(" ")) {
            oldLineNumber++;
            continue;
        }
    }

    return deletedLines;
}

/**
 * Detects the file language by extracting the file extension from the patch.
 * @param {string} patch - The unified diff patch
 * @param {string} [filename] - Filename supplied by the GitHub files API
 * @returns {string|null} Language code (e.g., 'js', 'py', 'java') or null if not detected
 */
function detectLanguage(patch, filename) {
    let detectedFilename = filename;

    if (!detectedFilename) {
        const fileHeader = patch
            .split("\n")
            .map((line) => line.trim())
            .find((line) => line.startsWith("+++"));

        if (fileHeader) {
            detectedFilename = fileHeader
                .replace("+++", "")
                .replace("b/", "")
                .trim();
        }
    }

    if (!detectedFilename) {
        return "Unable to detect language";
    }

    const lastDotIndex = detectedFilename.lastIndexOf(".");
    if (lastDotIndex === -1) {
        return null;
    }

    const extension = detectedFilename.substring(lastDotIndex + 1).toLowerCase();
    const extensionMap = {
        js: "js",
        jsx: "js",
        ts: "ts",
        tsx: "ts",
        py: "py",
        java: "java",
        go: "go",
        rs: "rust",
        rb: "ruby",
        html: "html",
        htm: "html",
        css: "css",
        scss: "scss",
        sass: "scss",
        less: "less",
        sql: "sql",
    };

    return extensionMap[extension] || extension;
}

/**
 * Checks if the file is a common test file name.
 * 
 * Any other remaining patterns not found will be detected using AI instead.
 * @param {string} filename
 */
function isTestFile(filename) {
    const testPatterns = [
        /\.test\./, // calculator.test.js
        /\.spec\./, // calculator.spec.js
        /__tests__\//, // __tests__/calculator.js
        /_test\./, // calculator_test.js
        /\.test$/, // calculator.test (no extension)
        /\.spec$/, // calculator.spec
        /(^|\/)test\.[^./]+$/, // test.js, src/test.py
        /(^|\/)test_.*\.[^./]+$/, // test_calculator.py, src/test_file.py
        /^test_.*\.[^.]+$/, // test_calculator.js, test_calculator.py
        /^.*_test\.[^.]+$/, // calculator_test.js, calculator_test.py
    ];

    return testPatterns.some((pattern) => pattern.test(filename));
}

/**
 * Checks if the current patch has changed/updated functions.
 *
 * Common Patterns:
 * - JavaScript/TypeScript: function declarations or arrow functions.
 * - Python: def statements.
 * - Java: public static void main(String[] args) or public void methodName() throws Exception.
 * - Go: func functionName(parameters) returnType.
 * - Rust: fn functionName(parameters) -> returnType.
 * - Ruby: def methodName(parameters)
 *
 * Any other remaining patterns not found will be detected using AI instead.
 * 
 * @param {DiffLine[]} addedLines
 * @param {string | null} language
 */
function containsNewFunctions(addedLines, language) {
    /** @type {string[]} */
    const functions = [];

    let results = {
        hasNewFunctions: false,
        newFunctions: functions,
        /** @type {number[]} */
        lineNumbers: [],
        language: language,
    };

    // Sets current Language.
    let currentLanguage = language;

    // Language-specific patterns
    const langPatterns = FUNCTION_PATTERNS[currentLanguage];

    if (!langPatterns) {
        return results;
    }

    // Iterate through each added line.
    addedLines.forEach((lineObj) => {
        const currentContext = lineObj.content;

        if (!currentContext) {
            return;
        }

        // Skip if line matches control flow patterns
        if (EXCLUDE_PATTERNS.commonPatterns.test(currentContext)) {
            return;
        }

        // Check all pattern types.
        for (const patternType in langPatterns) {
            if (currentContext.match(langPatterns[patternType])) {
                functions.push(currentContext.trim());
                results.lineNumbers.push(lineObj.lineNumber);
                break; // Stops checking other patterns once we find a match.
            }
        }
    });

    results.hasNewFunctions = functions.length > 0;
    return results;
}

/**
 * Parses through added lines to find changed or new imports.
 *
 * Common Patterns:
 * - JavaScript/TypeScript: import statements or require calls.
 * - Python: import statements or from ... import statements.
 * - Java: import statements.
 * - Go: import statements.
 * - Rust: use statements.
 * - Ruby: require statements.
 * 
 * Any other remaining patterns not found will be detected using AI instead.
 *
 * @param {string | DiffLine[]} addedLines
 * @param {string | null} language
 * @returns {boolean}
 */
function containsImports(addedLines, language) {
    let importPattern = IMPORT_PATTERNS[language];

    if (!importPattern) {
        return false;
    }

    if (typeof addedLines === "string") {
        return importPattern.test(addedLines);
    }

    return addedLines.some((lineObj) => {
        const line = lineObj.content;
        return importPattern.test(line);
    });
}

/**
 * Parses through added lines to find changed or new imports. Any other remaining patterns 
 * not found will be detected using AI instead
 *
 * Common Patterns:
 * - rust
 * - python
 * - java
 * - go
 * - ruby
 * @param {DiffLine[]} addedLines
 * @param {string | null} language
 * @returns {boolean}
 */
function hasTestChanges(addedLines, language) {
    let addedTest = [];

    const testPattern = TEST_PATTERNS[language];

    if (!testPattern) {
        return false;
    }

    addedLines.forEach((lineObj) => {
        const line = lineObj.content;

        if (testPattern.test(line)) {
            addedTest.push(line);
        }
    });

    return addedTest.length > 0;
}

/**
 * Lists parser checks that are unavailable for a detected language.
 * Test-pattern support matters only when the file is identified as a test.
 * @param {string|null} language
 * @param {boolean} isTest
 * @returns {string[]} Missing check names: functions, imports, or tests
 */
function getMissingPatternTypes(language, isTest) {
    const missingPatterns = [];

    if (!FUNCTION_PATTERNS[language]) {
        missingPatterns.push("functions");
    }

    if (!IMPORT_PATTERNS[language]) {
        missingPatterns.push("imports");
    }

    if (isTest && !TEST_PATTERNS[language]) {
        missingPatterns.push("tests");
    }

    return missingPatterns;
}

/**
 * Analyzes the diff and returns an object with information about
 * - Changes in tests cases
 * - Changes in imports
 * - Changes in added lines and deleted lines
 * - Filename
 * - Language
 * @returns object
 * @param {string} patch
 */
function analyzeDiff(patch, filename) {
    logger.info("Analyzing diff");
    const addedLines = getAddedLines(patch);
    const deletedLines = getDeletedLines(patch);
    const language = detectLanguage(patch, filename);
    const isTest = isTestFile(filename);
    const missingPatterns = getMissingPatternTypes(language, isTest);

    // Test files are reviewed for test coverage, not function/import shape,
    // so skip that parsing work entirely instead of running it and discarding it.
    const functionChanges = isTest
        ? { hasNewFunctions: false, newFunctions: [], lineNumbers: [], language }
        : containsNewFunctions(addedLines, language);

    if (missingPatterns.length > 0) {
        logger.warn("Limited diff parsing support", {
            filename,
            language,
            missingPatterns,
        });
    }

    const parsed = {
        // 1. Added lines
        addedLines,

        // 2. Deleted lines
        deletedLines,

        // 3. File metadata
        filename: filename,
        isTestFile: isTest,
        language,
        missingPatterns,

        // 4. Basic patterns
        hasNewFunctions: functionChanges.hasNewFunctions,
        functionChanges,

        // Import changes or new imports.
        hasImportChanges: isTest
            ? false
            : containsImports(addedLines, language),

        // Checking for test changes
        hasTestChanges: isTest
            ? hasTestChanges(addedLines, language)
            : false,
    };

    return parsed;
}

module.exports = {
    getAddedLines,
    getCommentableLines,
    getDeletedLines,
    detectLanguage,
    isTestFile,
    containsNewFunctions,
    containsImports,
    hasTestChanges,
    getMissingPatternTypes,
    analyzeDiff,
};
