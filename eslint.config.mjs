import js from "@eslint/js";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import importX from "eslint-plugin-import-x";
import nodePlugin from "eslint-plugin-n";
import globals from "globals";
import tseslint from "typescript-eslint";

const L0_FILES = [
  "./src/types.ts",
  "./src/fs-utils.ts",
  "./src/stream-outcome.ts",
  "./src/file-safety.ts",
  "./src/extractor.ts",
  "./src/mode-guard.ts",
];
const L1_FILES = [
  "./src/observation.ts",
  "./src/config.ts",
  "./src/envelope.ts",
  "./src/bundle.ts",
  "./src/git-context.ts",
  "./src/prepare-context.ts",
  "./src/startup-gate.ts",
  "./src/driver.ts",
];
const L2_FILES = [
  "./src/job-store.ts",
  "./src/launcher.ts",
  "./src/cdp-dom.ts",
  "./src/cdp-actions.ts",
  "./src/cdp-model.ts",
  "./src/cdp-image.ts",
  "./src/cdp-stream.ts",
  "./src/cdp-driver.ts",
  "./src/fake-driver.ts",
];
const L3_FILES = ["./src/jobs.ts"];
const L4_FILES = [
  "./src/tools.ts",
  "./src/index.ts",
  "./src/doctor.ts",
  "./src/install.ts",
  "./src/sidecar",
];

export default [
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended.map((cfg) => ({
    ...cfg,
    files: ["src/**/*.ts", "test/**/*.ts"],
  })),
  {
    files: ["src/**/*.ts", "test/**/*.ts"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
    plugins: {
      "import-x": importX,
      n: nodePlugin,
    },
    settings: {
      "import-x/resolver-next": [
        createTypeScriptImportResolver({
          alwaysTryTypes: true,
          project: "./tsconfig.json",
        }),
      ],
    },
    rules: {
      "import-x/no-cycle": ["error", { ignoreExternal: true }],
      "n/prefer-node-protocol": "error",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "max-lines": ["error", { max: 600, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": [
        "error",
        { max: 120, skipBlankLines: true, skipComments: true },
      ],
      "max-depth": ["error", 4],
      complexity: ["error", 20],
      "import-x/no-restricted-paths": [
        "error",
        {
          zones: [
            {
              target: L0_FILES,
              from: [...L1_FILES, ...L2_FILES, ...L3_FILES, ...L4_FILES, "./web"],
              message: "L0 leaf modules must not depend on higher layers.",
            },
            {
              target: L1_FILES,
              from: [...L2_FILES, ...L3_FILES, ...L4_FILES, "./web"],
              message: "L1 core modules may depend only on L0 and other allowed L1 modules.",
            },
            {
              target: L2_FILES,
              from: [...L3_FILES, ...L4_FILES, "./web"],
              message: "L2 store/driver modules must not depend on L3 orchestration or L4 entrypoints.",
            },
            {
              target: "./src/job-store.ts",
              from: [
                "./src/launcher.ts",
                "./src/cdp-dom.ts",
                "./src/cdp-actions.ts",
                "./src/cdp-model.ts",
                "./src/cdp-image.ts",
                "./src/cdp-stream.ts",
                "./src/cdp-driver.ts",
                "./src/fake-driver.ts",
              ],
              message: "job-store.ts must stay decoupled from browser drivers and launcher.",
            },
            {
              target: L3_FILES,
              from: [
                ...L4_FILES,
                "./src/cdp-dom.ts",
                "./src/cdp-actions.ts",
                "./src/cdp-model.ts",
                "./src/cdp-image.ts",
                "./src/cdp-stream.ts",
                "./src/cdp-driver.ts",
                "./src/fake-driver.ts",
                "./web",
              ],
              message: "jobs.ts (L3) must use the abstract driver.ts interface and never L4.",
            },
            {
              target: ["./src/tools.ts", "./src/index.ts"],
              from: ["./src/doctor.ts", "./src/install.ts", "./src/sidecar", "./web"],
              message: "MCP server entrypoints must not import CLI tools or Sidecar UI server.",
            },
            {
              target: "./src/sidecar",
              from: [
                "./src/cdp-dom.ts",
                "./src/cdp-actions.ts",
                "./src/cdp-model.ts",
                "./src/cdp-image.ts",
                "./src/cdp-stream.ts",
                "./src/cdp-driver.ts",
                "./src/fake-driver.ts",
                "./src/launcher.ts",
                "./src/jobs.ts",
                "./src/tools.ts",
                "./src/index.ts",
                "./src/doctor.ts",
                "./src/install.ts",
                "./web",
              ],
              message: "Sidecar server must only read job-store/observation/config.",
            },
            {
              target: "./src/install.ts",
              from: [
                ...L2_FILES,
                ...L3_FILES,
                "./src/tools.ts",
                "./src/index.ts",
                "./src/doctor.ts",
                "./src/sidecar",
                "./web",
              ],
              message: "Installer CLI must remain isolated from runtime browser/job execution.",
            },
            {
              target: "./src/doctor.ts",
              from: ["./src/tools.ts", "./src/index.ts", "./src/install.ts", "./src/sidecar", "./web"],
              message: "Doctor CLI must not depend on MCP server, installer, or Sidecar.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "src/stream-outcome.ts",
      "src/job-store.ts",
      "src/jobs.ts",
      "src/install.ts",
      "src/sidecar/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "playwright-core",
              message: "Only cdp-*.ts driver modules may import playwright-core.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["test/**/*.ts"],
    rules: {
      "max-lines": ["error", { max: 800, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    files: ["web/**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: {
        ...globals.browser,
      },
    },
    rules: {
      "max-lines": ["error", { max: 600, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": [
        "error",
        { max: 120, skipBlankLines: true, skipComments: true },
      ],
      "max-depth": ["error", 4],
      complexity: ["error", 20],
      "no-eval": "error",
      "no-implied-eval": "error",
    },
  },
];
