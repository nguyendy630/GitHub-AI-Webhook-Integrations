const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  {
    ignores: ["node_modules/", "coverage/", "app.js", ".claude/worktrees/", ".worktrees/"],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "commonjs",
      globals: globals.node,
    },
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["src/**/*.js"],
    rules: {
      "no-console": "error",
      // Static import/export is already a parse error under sourceType "commonjs".
      "no-restricted-syntax": [
        "error",
        {
          selector: "ImportExpression",
          message: "src/ is CommonJS. Only ESM-only packages may be loaded with import(); see src/services/octokitClient.js.",
        },
      ],
    },
  },
  {
    // @octokit/rest is ESM-only, so it is the one dynamic import() in src/.
    files: ["src/services/octokitClient.js"],
    rules: {
      "no-restricted-syntax": "off",
    },
  },
  {
    files: ["tests/**/*.js"],
    languageOptions: {
      globals: globals.jest,
    },
  },
];
