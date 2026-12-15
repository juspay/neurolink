"use strict";

const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");

// Read the generated catalog members and the native members from one source.
function readProviderNames() {
  const filename = path.join(root, "src/lib/constants/enums.ts");
  const source = ts.createSourceFile(
    filename,
    fs.readFileSync(filename, "utf8"),
    ts.ScriptTarget.Latest,
  );
  const declaration = source.statements.find(
    (node) => ts.isEnumDeclaration(node) && node.name.text === "AIProviderName",
  );
  if (!declaration) {
    throw new Error(`AIProviderName is missing from ${filename}`);
  }

  const members = new Map();
  for (const member of declaration.members) {
    const key = member.name.getText(source);
    if (key === "AUTO") {
      continue;
    }
    if (!member.initializer || !ts.isStringLiteral(member.initializer)) {
      throw new Error(`Expected a string literal for AIProviderName.${key}`);
    }
    members.set(key, member.initializer.text.toLowerCase());
  }
  if (!members.size) {
    throw new Error("AIProviderName has no provider members");
  }
  return members;
}

const members = readProviderNames();
const names = new Set(members.values());
const equality = new Set(["===", "!==", "==", "!="]);
const wrappers = new Set([
  "TSAsExpression",
  "TSTypeAssertion",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "ChainExpression",
]);

function unwrap(node) {
  while (node && wrappers.has(node.type)) {
    node = node.expression;
  }
  return node;
}

function stringValue(node) {
  node = unwrap(node);
  if (node?.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node?.type === "TemplateLiteral" && !node.expressions.length) {
    return node.quasis[0].value.cooked;
  }
  return undefined;
}

function propertyName(node) {
  return node.computed ? stringValue(node.property) : node.property.name;
}

function providerName(node) {
  node = unwrap(node);
  if (node?.type === "MemberExpression") {
    const object = unwrap(node.object);
    if (
      (object.type === "Identifier" && object.name === "AIProviderName") ||
      (object.type === "MemberExpression" &&
        propertyName(object) === "AIProviderName")
    ) {
      return members.get(propertyName(node));
    }
  }
  const value = stringValue(node)?.toLowerCase();
  return names.has(value) ? value : undefined;
}

// A substring or regex match on an error message, URL or model id is not a
// provider selection. Only extend the rule to these predicates when the
// receiver or argument identifies a provider.
function isProviderValue(node) {
  node = unwrap(node);
  if (node?.type === "Identifier") {
    return /provider(?:name|id|key)?$/i.test(node.name);
  }
  if (node?.type === "MemberExpression") {
    return /provider(?:name|id|key)?$/i.test(propertyName(node) ?? "");
  }
  if (node?.type === "CallExpression") {
    const callee = unwrap(node.callee);
    if (callee.type === "MemberExpression") {
      if (
        ["toLowerCase", "toUpperCase", "trim"].includes(propertyName(callee))
      ) {
        return isProviderValue(callee.object);
      }
      return isProviderValue(callee);
    }
    return isProviderValue(callee);
  }
  return false;
}

function regexProvider(node) {
  const pattern = unwrap(node)?.regex?.pattern;
  if (!pattern) {
    return undefined;
  }
  // Inspect literal alternatives without executing a regex from linted code.
  // A leading word boundary must not turn "openai" into "bopenai".
  const words = pattern
    .replace(/\\[bB]/g, " ")
    .toLowerCase()
    .match(/[a-z0-9]+(?:-[a-z0-9]+)*/g);
  return words?.find((word) => names.has(word));
}

/** @type {import("eslint").Rule.RuleModule} */
module.exports = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep text-provider selection rules in provider descriptors.",
    },
    schema: [
      {
        type: "object",
        properties: {
          allow: {
            type: "array",
            items: { type: "string" },
            uniqueItems: true,
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      comparison:
        "Do not compare against provider '{{name}}' in shared code. Use a provider descriptor, hook or trait list.",
    },
  },

  create(context) {
    const filename = path
      .relative(root, context.filename)
      .split(path.sep)
      .join("/");
    if (/^src\/lib\/(?:providers|adapters)\//.test(filename)) {
      return {};
    }
    const allow = new Set(context.options[0]?.allow ?? []);

    function report(node, name) {
      if (!name || allow.has(`${filename}:${node.loc.start.line}:${name}`)) {
        return;
      }
      context.report({ node, messageId: "comparison", data: { name } });
    }

    const visitors = {
      BinaryExpression(node) {
        if (equality.has(node.operator)) {
          report(node, providerName(node.left) ?? providerName(node.right));
        }
      },
      SwitchCase(node) {
        if (node.test) {
          report(node.test, providerName(node.test));
        }
      },
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type !== "MemberExpression") {
          return;
        }
        const method = propertyName(callee);
        const receiver = unwrap(callee.object);
        const argument = node.arguments[0];
        if (method === "includes" && receiver.type === "ArrayExpression") {
          for (const element of receiver.elements) {
            if (element) {
              report(element, providerName(element));
            }
          }
          return;
        }
        if (
          ["includes", "startsWith", "endsWith"].includes(method) &&
          isProviderValue(receiver)
        ) {
          report(node, providerName(argument));
        } else if (
          ["test", "exec"].includes(method) &&
          isProviderValue(argument)
        ) {
          report(node, regexProvider(receiver));
        } else if (
          ["match", "matchAll", "search"].includes(method) &&
          isProviderValue(receiver)
        ) {
          report(node, regexProvider(argument));
        }
      },
    };

    // In single-run project mode the parser can supply the on-disk AST
    // for stdin. Only walk a fresh syntax tree when the two inputs differ.
    const { ast, parserServices, text } = context.sourceCode;
    const source = parserServices.esTreeNodeToTSNodeMap?.get(ast);
    if (!source || source.text === text) {
      return visitors;
    }

    return {
      Program() {
        const parsed = context.languageOptions.parser.parseForESLint(text, {
          filePath: context.filename,
          sourceType: context.languageOptions.sourceType,
        });
        function visit(node) {
          if (!node) {
            return;
          }
          visitors[node.type]?.(node);
          for (const key of parsed.visitorKeys[node.type] ?? []) {
            const child = node[key];
            if (Array.isArray(child)) {
              child.forEach(visit);
            } else {
              visit(child);
            }
          }
        }
        visit(parsed.ast);
      },
    };
  },
};
