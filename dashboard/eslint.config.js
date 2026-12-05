// ESLint for the dashboard app (its own project; the repo root ignores dashboard/**).
// The two scripts in scripts/ enforce the design-token and structure rules; this covers what a parser does better.
import js from "@eslint/js";
import svelte from "eslint-plugin-svelte";
import globals from "globals";
import ts from "typescript-eslint";
import svelteConfig from "./svelte.config.js";

export default ts.config(
  {
    ignores: [
      "build/",
      ".svelte-kit/",
      "node_modules/",
      "dev/",
      "scripts/",
      "eslint.config.js",
      "svelte.config.js",
      "vite.config.ts",
    ],
  },
  js.configs.recommended,
  ...ts.configs.recommended,
  ...svelte.configs.recommended,
  { languageOptions: { globals: { ...globals.browser } } },
  {
    files: ["**/*.svelte", "**/*.svelte.ts"],
    languageOptions: {
      parserOptions: { parser: ts.parser, svelteConfig, extraFileExtensions: [".svelte"] },
    },
  },
  {
    rules: {
      // The app is always served at the origin root by `neurolink serve --dashboard` (no base path), so plain
      // hrefs and goto("/x") are correct; wrapping every link in resolve() would add noise for no behaviour.
      "svelte/no-navigation-without-resolve": "off",
      // Repo rule 7: `type`, never `interface`.
      "@typescript-eslint/consistent-type-definitions": ["error", "type"],
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "no-console": ["error", { allow: ["warn", "error"] }],
      // Svelte 5: runes, snippets, no legacy reactivity.
      "svelte/no-at-html-tags": "error",
      "svelte/require-each-key": "error",
      "svelte/no-unused-svelte-ignore": "error",
      "svelte/prefer-svelte-reactivity": "error",
    },
  },
);
