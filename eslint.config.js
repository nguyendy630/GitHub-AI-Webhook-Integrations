const js = require("@eslint/js");
const globals = require("globals");

// src/ exports plain functions; module state lives in module scope, never on an instance.
const NO_CLASSES = [
  {
    selector: "ClassDeclaration",
    message: "src/ exports plain functions. Keep state in module scope instead of a class.",
  },
  {
    selector: "ClassExpression",
    message: "src/ exports plain functions. Keep state in module scope instead of a class.",
  },
  {
    selector: "ThisExpression",
    message: "src/ exports plain functions. Pass values as arguments instead of reading `this`.",
  },
];

const NO_DYNAMIC_IMPORT = {
  selector: "ImportExpression",
  message: "src/ is CommonJS. Only src/services/octokitClient.js may use import(), for ESM-only @octokit/rest.",
};

module.exports = [
  {
    ignores: ["node_modules/", "coverage/", ".claude/worktrees/", ".worktrees/"],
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
      "no-restricted-properties": [
        "error",
        {
          object: "process",
          property: "env",
          message: "Read configuration from src/config.js. In tests, mock ../src/config or set defaults in tests/setupEnv.js.",
        },
      ],
    },
  },
  {
    // The single reader of the environment, and the test bootstrap that seeds it.
    files: ["src/config.js", "tests/setupEnv.js"],
    rules: {
      "no-restricted-properties": "off",
    },
  },
  {
    files: ["src/**/*.js"],
    rules: {
      "no-console": "error",
      // Static import/export is already a parse error under sourceType "commonjs".
      "no-restricted-syntax": ["error", ...NO_CLASSES, NO_DYNAMIC_IMPORT],
    },
  },
  {
    files: ["src/services/octokitClient.js"],
    rules: {
      "no-restricted-syntax": ["error", ...NO_CLASSES],
    },
  },
  {
    files: ["tests/**/*.js"],
    languageOptions: {
      globals: globals.jest,
    },
  },
];
