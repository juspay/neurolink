/**
 * Writes a parity corpus: inputs plus what the TypeScript produces for them.
 *
 *   tsx rust/nl-json/parity/generate.ts --out <new file> [--seed N] [--scale N]
 *   tsx rust/nl-json/parity/generate.ts --sample <new file>
 *
 * Determinism exception: `coerceJsonToSchema` is not exported by the package,
 * and parity needs its exact output for fixed inputs, so it is imported from
 * `src`. Nothing here calls a provider. Existing files are never overwritten.
 */
import { writeFileSync } from "node:fs";
import { jsonrepair } from "jsonrepair";
import {
  coerceJsonToSchema,
  recoverScalarRoot,
  schemaAccepts,
  schemaConfirms,
} from "../../../src/lib/utils/json/coerce.js";
import type { ValidationSchema } from "../../../src/lib/types/index.js";

type Shape =
  | "str"
  | "num"
  | "int"
  | "bool"
  | "null"
  | "any"
  | { obj: Record<string, Shape>; opt?: string[]; exact?: boolean }
  | { arr: Shape }
  | { or: Shape[] };

type Mode = "safeParse" | "validate" | "promise" | "noverdict" | "throws";

type Spec =
  | { k: "none" }
  | { k: "json"; schema: unknown }
  | { k: "val"; mode: Mode; shape: Shape };

type Case = { group: string; text: string; schema: Spec };

const matches = (shape: Shape, v: unknown): boolean => {
  if (typeof shape === "string") {
    switch (shape) {
      case "str":
        return typeof v === "string";
      case "num":
        return typeof v === "number";
      case "int":
        return Number.isInteger(v);
      case "bool":
        return typeof v === "boolean";
      case "null":
        return v === null;
      default:
        return true;
    }
  }
  if ("or" in shape) {
    return shape.or.some((s) => matches(s, v));
  }
  if ("arr" in shape) {
    return Array.isArray(v) && v.every((item) => matches(shape.arr, item));
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    return false;
  }
  const record = v as Record<string, unknown>;
  if (
    shape.exact &&
    Object.keys(record).some((k) => !Object.hasOwn(shape.obj, k))
  ) {
    return false;
  }
  return Object.entries(shape.obj).every(([k, s]) =>
    Object.hasOwn(record, k)
      ? matches(s, record[k])
      : (shape.opt?.includes(k) ?? false),
  );
};

const toSchema = (spec: Spec): ValidationSchema | undefined => {
  if (spec.k === "none") {
    return undefined;
  }
  if (spec.k === "json") {
    return { jsonSchema: spec.schema } as unknown as ValidationSchema;
  }
  const answer = (v: unknown) => ({ success: matches(spec.shape, v) });
  const schema = {
    safeParse: { safeParse: answer },
    validate: { validate: answer },
    promise: { validate: (v: unknown) => Promise.resolve(answer(v)) },
    noverdict: { validate: () => ({}) },
    throws: {
      safeParse: () => {
        throw new Error("validator failed");
      },
    },
  }[spec.mode];
  return schema as unknown as ValidationSchema;
};

/** A dump that keeps what JSON.stringify drops: -0 and infinities. */
const dump = (v: unknown): string => {
  if (typeof v === "number") {
    return Object.is(v, -0) ? "-0" : String(v);
  }
  if (Array.isArray(v)) {
    return `[${v.map(dump).join(",")}]`;
  }
  if (typeof v === "object" && v !== null) {
    return `{${Object.entries(v)
      .map(([k, item]) => `${JSON.stringify(k)}:${dump(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
};

/** Strings with lone surrogates are written as hex UTF-16 code units. */
const carry = (s: string): { s: string } | { u16: string } =>
  s.isWellFormed()
    ? { s }
    : {
        u16: Array.from({ length: s.length }, (_, i) =>
          s.charCodeAt(i).toString(16).padStart(4, "0"),
        ).join(""),
      };

const expected = (c: Case) => {
  const schema = toSchema(c.schema);
  let repair: unknown;
  try {
    repair = carry(jsonrepair(c.text));
  } catch {
    repair = null;
  }
  const result = coerceJsonToSchema(c.text, schema);
  const scalar = recoverScalarRoot(c.text, schema);
  return {
    repair,
    coerce: result && {
      content: result.content,
      repaired: result.repaired,
      truncated: result.truncated,
      data: dump(result.structuredData),
    },
    scalar:
      "value" in scalar
        ? { kind: scalar.kind, value: dump(scalar.value) }
        : { kind: scalar.kind },
    accepts: result ? schemaAccepts(schema, result.structuredData) : null,
    confirms: result ? schemaConfirms(schema, result.structuredData) : null,
  };
};

const record = (c: Case) =>
  JSON.stringify({
    group: c.group,
    text: carry(c.text),
    schema: c.schema,
    expect: expected(c),
  });

// ── Hand-written cases ───────────────────────────────────────────────────────

const none: Spec = { k: "none" };
const val = (shape: Shape, mode: Mode = "safeParse"): Spec => ({
  k: "val",
  mode,
  shape,
});
const jsonType = (type: unknown): Spec => ({ k: "json", schema: { type } });

const city: Shape = { obj: { city: "str" } };
const cityCountry: Shape = { obj: { city: "str", country: "str" } };
const answer: Shape = {
  obj: { summary: "str", attachment: { or: ["null", { obj: { k: "num" } }] } },
};

const specs: Spec[] = [
  none,
  val(city),
  val(cityCountry),
  val(answer),
  val({ arr: "str" }),
  val({ arr: city }),
  val("str"),
  val("null"),
  val(city, "validate"),
  val(city, "promise"),
  val(city, "noverdict"),
  val(city, "throws"),
  jsonType("object"),
  jsonType("array"),
  jsonType(["integer", "null"]),
  jsonType("number"),
  { k: "json", schema: {} },
  { k: "json", schema: null },
];

const texts: string[] = [
  // Replies used by the repository's own suites.
  '{"city":"Paris"}',
  'Sure! {"city":"Paris"} Hope that helps.',
  '{"city":"Par',
  '{"city":"Paris","coun',
  '"Paris"',
  JSON.stringify("Paris"),
  '{"sums":[5,9]}',
  '{"attachment":"{\\"k\\":1}","summary":"s"}',
  // Empty and blank.
  "",
  "   \n\t ",
  "\u00a0\ufeff",
  "\u0085",
  "\u180e",
  // Scalars.
  "1",
  "-0",
  "null",
  "true",
  '""',
  " 1e400 ",
  "plain prose with no json",
  // Balanced spans, order and ties.
  '{"a":1} {"b":2}',
  '[1] {"city":"x","country":"y"}',
  'note [step 1] then {"city":"x"}',
  '{"city":"a"} {"city":"bbbbbb"}',
  '{"city":"a"} {"city":"b"}',
  'Draft {"summary":"s","attachment":null} final {"summary":"s","attachment":{"k":1}}',
  '{"script":"echo [step 1]","city":"x',
  '{"script":"echo [step 1]"',
  '{"script":"run {a} then [b]","n":{"deep":"[c]"},"tail":"unterm',
  "{[1]",
  "[[1],[2",
  "{",
  "[",
  "}{",
  "]",
  '{"a":',
  '{"a"',
  '{"a":1,',
  '{"a":1,"b":{"c":[1,2,{"d":"e',
  // Salvage: each back-off and its limit.
  '{"a":1,"b":[1,2],"c":tr@e',
  '{"a":1,"b":"x" "y" ::: ',
  '{"a":1,@,@,@,@,@,@,@,@,@,@',
  '{"a":1,@,@,@,@,@,@',
  '["x" {"a":2} : : :',
  'x ["a","b"] {"c": @',
  // Truncated root where only an inner span parses.
  '{"k": @@ "[1]"',
  '{"code":"a[0] = {1}", "x" : @',
  // JSON string literal wrapper.
  JSON.stringify('{"city":"Paris"}'),
  JSON.stringify('here {"city":"Paris"} and [1]'),
  JSON.stringify('{"city":"Par'),
  '"{\\"city\\":\\"x\\"}',
  '"{bad \\q}"',
  // Nested stringified fields and the lone-element array wrapper.
  '{"city":"x","country":"y","extra":"{\\"a\\":1}"}',
  '{"summary":"s","attachment":" {\\"k\\":2} "}',
  '{"summary":"s","attachment":"{bad}"}',
  '{"list":["[1]","{}","[x]","1"],"summary":"s"}',
  '{"a":{"b":{"c":{"d":{"e":{"f":{"g":"{}"}}}}}}}',
  '{"a":{"b":{"c":{"d":{"e":{"f":"{}"}}}}}}',
  '[{"city":"x"}]',
  '[{"city":"x"},{"city":"y"}]',
  "[[1]]",
  '{"__proto__":"{\\"city\\":\\"x\\"}"}',
  '{"__proto__":{"city":"x"}}',
  // Numbers, keys and strings as JavaScript prints them.
  '{"a":-0,"b":1.0,"c":1E2,"d":1e21,"e":1e-7,"f":12345678901234567890,"g":1e400,"h":-1e400,"i":0.1,"j":9007199254740993,"k":5e-324,"l":100000000000000000000,"m":123e-20}',
  '{"b":1,"10":2,"2":3,"a":4,"01":5,"4294967295":6,"4294967294":7,"-1":8,"0":9}',
  '{"a":1,"b":2,"a":3}',
  '{"s":"\\ud800 \\udc00 \\ud83d\\ude00 \\u0000\\u001f\\u007f\\u2028\\/\\b\\f"}',
  '{"s":"\ud800"}',
  '{s:"\ud800 lone"}',
  '{"\udc00":1,}',
  // jsonrepair: quotes.
  "{'a':'b'}",
  "{\u2018a\u2019:\u201cb\u201d}",
  "{`a`:\u00b4b\u00b4}",
  "{name: 'John'}",
  '{"a":"he said "hi" to me"}',
  '{"a":"b,c,"d":"e"}',
  '{"a":"b, "c"}',
  '{"a":"x\\,"y"}',
  "{'a':'say \"x\" now'}",
  "{'a':'it\\\"s'}",
  '["hello]',
  '["hello\\',
  '"abc\\',
  '{"a":"abc\\',
  '{\\"a\\": \\"b\\"}',
  '\\"abc',
  "{\\ }",
  "[\\ ]",
  "\\ abc",
  '{"u":"https://x.test/a?b=1,c"}',
  '["https://x.test/a',
  '["ftp://host/p q',
  "[https://x.test/a]",
  "{u: mailto://a@b.c}",
  // jsonrepair: escapes and control characters.
  '{"a":"\\d\\.\\w"}',
  '{"a":"C:\\Users\\x"}',
  '{"a":"line1\nline2\ttab\rcr"}',
  '{"a":"bell\u0007"}',
  '{"a":"\\u12"}',
  '{"a":"\\u12',
  '{"a":"\\u12"',
  '{"a":"\\uZZZZ"}',
  '{"a":"x\\\ny"}',
  // jsonrepair: punctuation.
  "{,a:1}",
  "[,1,2]",
  "[1,2,3,...]",
  "[1,...,9]",
  '{"a":1,...}',
  "[1,2,]",
  '{"a":1,}',
  '{"a" 1}',
  '{"a" "b"}',
  '{"a" @}',
  '{"a":}',
  '{"a"',
  "{:1}",
  "[1 2 3]",
  '{"a":1 "b":2}',
  '{"a":1}}}]',
  '{"a":1}],',
  '{"a":1} x',
  '{"a":1},',
  // jsonrepair: comments, whitespace, fences.
  '/* c */ {"a":1} // d',
  '{"a":1 /* c1 *//* c2 */}',
  '{"a":1 /* c1 */ /* c2 */}',
  '{"a":1 /* open',
  '{"a":1 // open',
  '{\u00a0"a"\u2003:\u30001\ufeff}',
  '```json\n{"a":1}\n```',
  '```\n{"a":1}',
  '[```json\n{"a":1}\n```]',
  '{```{"a":1}```}',
  'Here:\n```json\n{"a":1,}\n```\nDone.',
  // jsonrepair: numbers and keywords.
  "[00789, -01, 0, 01.5]",
  "[2., -, 2e, 2e+]",
  "[-.5, .5, .]",
  "[e]",
  "[E5]",
  "[1.x, -x, 1ex, 2-3, 1/2]",
  "[True, False, None, undefined, nullx, trueabc]",
  "[NaN, Infinity]",
  '{"a":2.}',
  // jsonrepair: unquoted strings, functions, regex, concatenation, NDJSON.
  "{a: hello world, b: x y }",
  'NumberLong("2")',
  "callback({a:1});",
  'ISODate ( "x" )',
  "{a: /re[g]\\/ex/g}",
  "{a: /unterminated",
  '"a" + "b" + "c"',
  '["a" + 1]',
  '["a" +\n "b"]',
  '"a" + ',
  '{"a":1}\n{"b":2}',
  '{"a":1},\n{"b":2},',
  '{"a":1} {"b":2} trailing',
  "1\n2\n3",
  "{a:1},{b:2}",
  "a: 1",
  "hello",
  "hello\nworld",
];

/** Cases that must reach the committed sample with their own schema. */
const ruleCases: Case[] = [
  // A tie on length keeps the earlier candidate.
  { text: '{"city":"a"} {"city":"b"}', schema: val(city) },
  // Each URL scheme keeps its slashes.
  ...["http", "https", "ftp", "mailto", "file", "data", "irc"].flatMap(
    (scheme) => [
      { text: `["${scheme}://host/a]`, schema: none },
      { text: `{u: ${scheme}://host/a}`, schema: none },
    ],
  ),
  // Every character trim() removes, around a stringified field.
  ...[
    9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8202, 8232, 8233, 8239, 8287, 12288,
    65279,
  ].map((code) => ({
    text: JSON.stringify({
      a: `${String.fromCharCode(code)}{}${String.fromCharCode(code)}`,
    }),
    schema: val({ obj: { a: { obj: {} } } }),
  })),
].map((c) => ({ group: "hand", ...c }));

/** The unwrap depth bound, from 5 to 8. */
const depthCases: Case[] = [5, 6, 7, 8].map((depth) => {
  let text = JSON.stringify("{}");
  let shape: Shape = { obj: {} };
  for (let i = 0; i < depth; i++) {
    text = `{"a":${text}}`;
    shape = { obj: { a: shape } };
  }
  return { group: "hand", text, schema: val(shape) };
});

const pairs: Case[] = [...ruleCases, ...depthCases];

const handCases = (): Case[] => [
  ...texts.flatMap((text) =>
    specs.map((schema) => ({ group: "hand", text, schema })),
  ),
  ...pairs,
];

// ── Seeded fuzz ──────────────────────────────────────────────────────────────

let state = 0;
const rand = (): number => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n: number): number => Math.floor(rand() * n);
const pick = <T>(list: readonly T[]): T => list[int(list.length)];
const chance = (p: number): boolean => rand() < p;

const keys = [
  "city",
  "country",
  "summary",
  "attachment",
  "k",
  "a",
  "b",
  "10",
  "2",
  "__proto__",
  "a b",
  "é",
  "",
];
const fragments = [
  "Paris",
  " ",
  "x",
  '"',
  "\\",
  "\n",
  "\t",
  "{",
  "}",
  "[",
  "]",
  ",",
  ":",
  "'",
  "\u2019",
  "\u201d",
  "/",
  "//",
  "/*",
  "+",
  "(",
  ")",
  "```",
  "https://",
  "...",
  "😀",
  "\ud800",
  "\udc00",
  "\u0001",
  "\u2028",
  "\u00a0",
  "true",
  "1",
  "-",
];
const numbers = [
  "0",
  "-0",
  "1",
  "-7",
  "1.5",
  "1.0",
  "2e3",
  "1E-7",
  "1e21",
  "1e400",
  "9007199254740993",
  "12345678901234567890",
  "0.1",
  "123.456e+5",
  "5e-324",
];

const genString = (): string => {
  let s = "";
  const length = int(5);
  for (let i = 0; i < length; i++) {
    s += pick(fragments);
  }
  return s;
};

/** A valid JSON document as text. */
const genDocument = (depth: number): string => {
  const gap = () => (chance(0.15) ? pick([" ", "\n", "\n  ", "\t"]) : "");
  const kind = depth > 3 ? 2 + int(4) : int(depth === 0 ? 2 : 6);
  if (kind === 0) {
    const entries = Array.from(
      { length: int(4) },
      () =>
        `${gap()}${JSON.stringify(pick(keys))}${gap()}:${gap()}${genDocument(depth + 1)}`,
    );
    return `{${entries.join(",")}${gap()}}`;
  }
  if (kind === 1) {
    const items = Array.from(
      { length: int(4) },
      () => `${gap()}${genDocument(depth + 1)}`,
    );
    return `[${items.join(",")}${gap()}]`;
  }
  if (kind === 2) {
    return JSON.stringify(genString());
  }
  if (kind === 3) {
    return pick(numbers);
  }
  if (kind === 4) {
    return pick(["true", "false", "null"]);
  }
  // A stringified nested value, or a raw unescaped character.
  return chance(0.5)
    ? JSON.stringify(genDocument(depth + 1))
    : `"${pick(["a\\tb", "é😀", "\\/", "\\u0041", "\ud800"])}"`;
};

const shapeOf = (v: unknown, depth = 0): Shape => {
  if (chance(0.12)) {
    return pick<Shape>(["str", "num", "int", "null", "any", "bool"]);
  }
  if (typeof v === "string") {
    return "str";
  }
  if (typeof v === "number") {
    return Number.isInteger(v) ? "int" : "num";
  }
  if (typeof v === "boolean") {
    return "bool";
  }
  if (v === null) {
    return "null";
  }
  if (Array.isArray(v)) {
    return { arr: v.length ? shapeOf(v[0], depth + 1) : "any" };
  }
  const obj: Record<string, Shape> = {};
  const opt: string[] = [];
  for (const [k, item] of Object.entries(v as object)) {
    if (k !== "__proto__") {
      obj[k] = depth > 2 ? "any" : shapeOf(item, depth + 1);
      if (chance(0.2)) {
        opt.push(k);
      }
    }
  }
  if (chance(0.1)) {
    obj.missing = "str";
  }
  return { obj, opt, exact: chance(0.2) };
};

const schemaFor = (document: string): Spec => {
  const roll = rand();
  if (roll < 0.25) {
    return none;
  }
  if (roll < 0.35) {
    return jsonType(pick(["object", "array", "string", "integer", ["null"]]));
  }
  const mode: Mode = chance(0.8)
    ? "safeParse"
    : pick<Mode>(["validate", "promise", "noverdict", "throws"]);
  return val(shapeOf(JSON.parse(document)), mode);
};

const insert = (s: string, at: number, part: string): string =>
  s.slice(0, at) + part + s.slice(at);

/** Removes or replaces one occurrence of a matching character. */
const alter = (s: string, set: string, to: string): string => {
  const at = [...Array(s.length).keys()].filter((i) => set.includes(s[i]));
  if (!at.length) {
    return s;
  }
  const i = pick(at);
  return s.slice(0, i) + to + s.slice(i + 1);
};

const damages: Array<(s: string) => string> = [
  (s) => s.slice(0, int(s.length + 1)),
  (s) => alter(s, '"', ""),
  (s) => alter(s, ",", ""),
  (s) => alter(s, ":", ""),
  (s) => alter(s, "{}[]", ""),
  (s) => alter(s, '"', pick(["'", "\u201c", "\u201d", "`", "\\"])),
  (s) => s.replaceAll('"', "'"),
  (s) => s.replaceAll('"', '\\"'),
  (s) => s.replace(/"([A-Za-z_]+)":/g, "$1:"),
  (s) => s.replace(/[}\]]/, ",$&"),
  (s) => insert(s, int(s.length + 1), ","),
  (s) => insert(s, int(s.length + 1), pick(fragments)),
  (s) => insert(s, int(s.length + 1), pick(["/* c */", "// c\n", "/*", "//"])),
  (s) => insert(s, int(s.length + 1), pick(["...", '" + "', "+", "\\"])),
  (s) =>
    `${pick(["Here is it: ", "Sure!\n", "[note] ", "{x} ", "Result = "])}${s}${pick(["", " Done.", "\n[1]", " }", " ]", " {"])}`,
  (s) =>
    `${pick(["```json\n", "```\n", "text\n```json\n", "[```json\n"])}${s}${pick(["\n```", "", "\n```]", "\n```\nbye"])}`,
  (s) => `${s}${pick(["", " ", "\n", ",", ",\n", "+"])}${genDocument(0)}`,
  (s) => `${genDocument(0)}${pick(["", " ", "\n", ","])}${s}`,
  (s) => JSON.stringify(s),
  (s) => `{"attachment":${JSON.stringify(s)},"summary":"s"}`,
  (s) => `[${s}]`,
  (s) =>
    `${pick(["fn(", "NumberLong (", "cb({a:"])}${s}${pick([");", "", ")"])}`,
  (s) => s.replace("true", "True").replace("null", pick(["None", "undefined"])),
  (s) => s.replace(/\d+/, pick(["00$&", "$&.", "$&e", "-", ".$&"])),
  (s) => alter(s, " \n", "\u00a0"),
  (s) => s.replace("\\n", "\n").replace("\\t", "\t"),
];

const soup = [
  ..."{}[]():,;+\"'`\\/*.-_$ \n\t\r=@#?&",
  "\u2018",
  "\u201d",
  "\u00b4",
  "\u00a0",
  "\u200b",
  "\ufeff",
  "\ud800",
  "a",
  "b",
  "e",
  "E",
  "u",
  "0",
  "1",
  "9",
  "é",
  "\u0007",
  "true",
  "null",
  "None",
  "undefined",
  "```",
  "json",
  "https://",
  "...",
  '"a"',
  '":"',
  '","',
  '{"',
  '"}',
  '\\"',
  "\\u",
  "0041",
  "//",
  "/*",
  "*/",
];

/** Narrow alphabets reach the string repair paths far more often. */
const narrow: string[][] = [
  ['"', ",", "a", " ", ":", "{", "}"],
  ['"', ",", "\\", "a", "\n", "[", "]"],
  ["'", '"', "+", " ", "a", "(", ")", ";"],
  ['"', "https://", "http:", "//", "a", ".", "?", " ", ",", "}", "+"],
  ["/", "*", "a", " ", "\n", '"', "{", "}", "1"],
  ["-", ".", "e", "E", "+", "0", "1", " ", ",", "[", "]"],
  ["\\", "u", "0", "a", "F", "g", '"', "'", " "],
  ["\u201c", "\u201d", "\u2018", "\u2019", "`", "\u00b4", '"', "a", ",", " "],
  ["`", "```", "json", "[", "]", "{", "}", "\n", "1", " "],
  [
    " ",
    "\u00a0",
    "\ufeff",
    "\r",
    "\t",
    "\n",
    ",",
    '"',
    "a",
    "\\",
    "{",
    "[",
    "]",
  ],
];

const genNarrow = (): string => {
  const alphabet = pick(narrow);
  let s = chance(0.6) ? pick(["{", "[", '"', '{"', '["', "{a:", "'"]) : "";
  const length = int(chance(0.85) ? 16 : 80);
  for (let i = 0; i < length; i++) {
    s += pick(alphabet);
  }
  return s;
};

const genSoup = (): string => {
  let s = chance(0.7) ? pick(["{", "[", '"', '{"', '["', "{a:"]) : "";
  const length = int(chance(0.9) ? 14 : 60);
  for (let i = 0; i < length; i++) {
    s += pick(soup);
  }
  return s;
};

const fuzzCases = (scale: number): Case[] => {
  const out: Case[] = [];
  const push = (group: string, text: string, schema: Spec) =>
    out.push({ group, text, schema });
  // Every truncation position of small documents.
  for (let i = 0; i < 400 * scale; i++) {
    const doc = genDocument(0);
    const schema = schemaFor(doc);
    if (doc.length <= 80) {
      for (let cut = 0; cut <= doc.length; cut++) {
        push("truncate-all", doc.slice(0, cut), schema);
      }
    } else {
      for (let j = 0; j < 30; j++) {
        push("truncate-random", doc.slice(0, int(doc.length)), schema);
      }
    }
  }
  // One to three damages.
  for (let i = 0; i < 25000 * scale; i++) {
    const doc = genDocument(0);
    const schema = schemaFor(doc);
    let text = doc;
    const times = chance(0.65) ? 1 : 2 + int(2);
    for (let j = 0; j < times; j++) {
      text = pick(damages)(text);
    }
    push("damaged", text, schema);
  }
  // Larger documents, cut and damaged at random positions.
  for (let i = 0; i < 150 * scale; i++) {
    const items = Array.from(
      { length: 8 + int(30) },
      () =>
        `{"city":${JSON.stringify(genString())},"k":${genDocument(1)},"script":${JSON.stringify(`echo [step ${int(9)}] {x}, "y"`)}}`,
    );
    const doc = `{"summary":${JSON.stringify(genString())},"list":[${items.join(",\n")}]}`;
    const schema = chance(0.5)
      ? none
      : val({ obj: { summary: "str", list: { arr: "any" } } });
    for (let j = 0; j < 8; j++) {
      const cut = doc.slice(0, int(doc.length));
      push("large", chance(0.5) ? cut : pick(damages)(cut), schema);
    }
  }
  for (let i = 0; i < 500 * scale; i++) {
    const doc = genDocument(0);
    push("valid", doc, schemaFor(doc));
  }
  for (let i = 0; i < 25000 * scale; i++) {
    push("soup", genSoup(), chance(0.6) ? none : pick(specs));
  }
  for (let i = 0; i < 30000 * scale; i++) {
    push("narrow", genNarrow(), chance(0.6) ? none : pick(specs));
  }
  return out;
};

// ── Main ─────────────────────────────────────────────────────────────────────

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
};

const out = arg("--out");
const sample = arg("--sample");
const target = out ?? sample;
if (!target) {
  throw new Error("pass --out <file> or --sample <file>");
}
state = Number(arg("--seed") ?? 1);
const fuzz = fuzzCases(Number(arg("--scale") ?? 1));
let cases = [...handCases(), ...fuzz];
if (sample) {
  // Each hand text once with a rotating schema, then 500 evenly spaced fuzz cases.
  cases = [
    ...pairs,
    ...texts.map((text, i) => ({
      group: "hand",
      text,
      schema: specs[i % specs.length],
    })),
    ...Array.from(
      { length: 500 },
      (_, i) => fuzz[Math.floor((i * fuzz.length) / 500)],
    ),
  ];
}
writeFileSync(target, cases.map((c) => `${record(c)}\n`).join(""), {
  flag: "wx",
});
console.log(`${cases.length} cases (${sample ? 500 : fuzz.length} fuzz)`);
