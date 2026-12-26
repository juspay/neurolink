/**
 * Bans direct `process.env` access to a secret-like variable in the SDK's
 * library code. Read it with `credentialEnv("NAME")` from
 * `src/lib/utils/credentialPolicy.ts` instead.
 *
 * Background: an instance built with `strictCredentials: true` must never
 * take a provider key from the host's environment. The policy is an async
 * scope that `credentialEnv()` consults, so it only holds for reads that go
 * through that function: one direct `process.env.SOME_API_KEY` in a provider
 * or media handler is a path on which one tenant's call runs on the host's
 * key. This rule keeps new ones out.
 *
 * What is flagged, in files under `src/lib/`:
 *
 *   - a read of `process.env.NAME`, `process.env["NAME"]` or
 *     `process.env[`NAME`]` whose NAME contains KEY, SECRET, TOKEN, PASSWORD
 *     or CREDENTIAL, and such a NAME taken by destructuring
 *     (`const { NAME } = process.env`);
 *   - a write to such a variable (`process.env.NAME = ...`, `delete`), which
 *     would hand one caller's credential to every other caller in the process;
 *   - a read whose name is only known at run time (`process.env[name]`,
 *     a computed or rest destructuring), which can reach any variable;
 *   - an alias (`const env = process.env`), whose reads the rule cannot follow.
 *
 * What is not:
 *
 *   - names that only look secret: `*_TOKENS` (a token count),
 *     `*TOKEN_BUDGET*`, `*TOKEN_THRESHOLD*`, `*KEYWORDS*` and `*KEY_PREFIX*`;
 *   - comments and doc examples (they are not in the AST);
 *   - the reads an `allow` entry names, each with the reason a strict call
 *     cannot reach it or the variable is not a provider credential;
 *   - directories in the `ignoreDirs` option (the HTTP server, the proxy and
 *     the client SDK, which are separate programs with their own configuration).
 *
 * Options:
 * `[{ allow: [{ path, names, reason }], ignoreDirs: ["src/lib/server/"] }]`.
 * `path` is a repo-relative file, or a directory when it ends with `/`.
 * `names` lists the variables the entry exempts there; `"<dynamic>"` exempts
 * run-time names and `"<alias>"` an alias. An entry exempts nothing else, so
 * a new secret read in an allowed file is still reported.
 * A base URL that decides where a key is sent is not caught by its name;
 * route those through `credentialEnv` by hand.
 */

"use strict";

const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)/;
const NOT_SECRET = [
  /_TOKENS$/,
  /TOKEN_BUDGET/,
  /TOKEN_THRESHOLD/,
  /KEYWORDS/,
  /KEY_PREFIX/,
];

function isSecretName(name) {
  return SECRET_NAME.test(name) && !NOT_SECRET.some((re) => re.test(name));
}

/** `process.env` */
function isProcessEnv(node) {
  return (
    node &&
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "process" &&
    node.property.type === "Identifier" &&
    node.property.name === "env"
  );
}

const DYNAMIC = "<dynamic>";
const ALIAS = "<alias>";

/** A key's static name: an identifier, a string, or a plain template. */
function staticKey(property, computed) {
  if (!computed && property.type === "Identifier") {
    return property.name;
  }
  if (property.type === "Literal" && typeof property.value === "string") {
    return property.value;
  }
  if (
    property.type === "TemplateLiteral" &&
    property.expressions.length === 0
  ) {
    return property.quasis.map((q) => q.value.cooked).join("");
  }
  return undefined;
}

/**
 * The name in `process.env.NAME` / `process.env["NAME"]`; DYNAMIC for a name
 * known only at run time; undefined when the node is not a `process.env` read.
 */
function envName(node) {
  if (node.type !== "MemberExpression" || !isProcessEnv(node.object)) {
    return undefined;
  }
  return staticKey(node.property, node.computed) ?? DYNAMIC;
}

function isWrite(node) {
  const parent = node.parent;
  if (!parent) {
    return false;
  }
  if (parent.type === "AssignmentExpression" && parent.left === node) {
    return true;
  }
  return parent.type === "UnaryExpression" && parent.operator === "delete";
}

function matchesPath(relative, entry) {
  return entry.endsWith("/") ? relative.startsWith(entry) : relative === entry;
}

/** @type {import("eslint").Rule.RuleModule} */
module.exports = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow direct process.env access to secret-like variables in src/lib/; read them with credentialEnv() so strictCredentials holds.",
    },
    schema: [
      {
        type: "object",
        properties: {
          allow: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                names: {
                  type: "array",
                  items: { type: "string" },
                  minItems: 1,
                },
                reason: { type: "string", minLength: 10 },
              },
              required: ["path", "names", "reason"],
              additionalProperties: false,
            },
          },
          ignoreDirs: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      directRead:
        'process.env.{{name}} is read directly. Use credentialEnv("{{name}}") from utils/credentialPolicy so an instance built with strictCredentials never takes it from the host. If a strict call cannot reach this file, add it to the rule\'s allow list in eslint.config.js with the reason.',
      directWrite:
        "process.env.{{name}} is written. A credential in process.env is visible to every caller in the process; keep it on the instance or the call instead.",
      dynamicRead:
        'process.env is read with a name known only at run time, which can be a credential. Use credentialEnv(name), or list "<dynamic>" for this file in the rule\'s allow list with the reason.',
      aliasRead:
        'process.env is aliased; the rule cannot follow reads through the alias. Read each variable with credentialEnv(), or list "<alias>" for this file in the rule\'s allow list with the reason.',
    },
  },
  create(context) {
    const options = context.options[0] || {};
    const allow = options.allow || [];
    const ignoreDirs = options.ignoreDirs || [];
    const filename = (context.filename || context.getFilename()).replace(
      /\\/g,
      "/",
    );
    const at = filename.lastIndexOf("/src/lib/");
    if (at === -1) {
      return {};
    }
    const relative = filename.slice(at + 1);
    if (ignoreDirs.some((dir) => relative.startsWith(dir))) {
      return {};
    }
    const exempt = new Set(
      allow
        .filter((entry) => matchesPath(relative, entry.path))
        .flatMap((entry) => entry.names),
    );
    const report = (node, name) => {
      if (exempt.has(name)) {
        return;
      }
      if (name === DYNAMIC) {
        context.report({ node, messageId: "dynamicRead" });
      } else if (name === ALIAS) {
        context.report({ node, messageId: "aliasRead" });
      } else if (isSecretName(name)) {
        context.report({
          node,
          messageId: isWrite(node) ? "directWrite" : "directRead",
          data: { name },
        });
      }
    };
    return {
      MemberExpression(node) {
        const name = envName(node);
        if (name !== undefined) {
          report(node, name);
        }
      },
      VariableDeclarator(node) {
        if (!isProcessEnv(node.init)) {
          return;
        }
        if (node.id.type === "Identifier") {
          report(node, ALIAS);
          return;
        }
        if (node.id.type !== "ObjectPattern") {
          return;
        }
        for (const property of node.id.properties) {
          if (property.type === "RestElement") {
            report(property, DYNAMIC);
            continue;
          }
          report(
            property,
            staticKey(property.key, property.computed) ?? DYNAMIC,
          );
        }
      },
    };
  },
};
