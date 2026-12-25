# nl-json

A Rust copy of `coerceJsonToSchema` (`src/lib/utils/json/coerce.ts`). It turns
model text into valid JSON and reports whether the text had to be repaired or
may be cut short. Callers rely on those two flags (`jsonRepaired`,
`jsonTruncated`) and on getting a partial object, not a raw string, from a
truncated reply.

## API

| TypeScript                 | Rust                                            |
| -------------------------- | ----------------------------------------------- |
| `coerceJsonToSchema`       | `coerce_json_to_schema`, `coerce_utf16`         |
| `recoverScalarRoot`        | `recover_scalar_root`                           |
| `schemaAccepts`            | `schema_accepts`                                |
| `schemaConfirms`           | `schema_confirms`                               |
| `jsonrepair` (npm, 3.14.0) | `jsonrepair`                                    |
| `JSON.parse`, `stringify`  | `json_parse`, `json_stringify` (over `JsValue`) |

## Contract

Input: text, and a schema of one of three kinds. Output: nothing, or
`{ content, structured_data, repaired, truncated }`, where `content` is
`JSON.stringify(structured_data)` and the value is always an object or array.

### Schema

| Kind                       | TypeScript                  | Verdict                              |
| -------------------------- | --------------------------- | ------------------------------------ |
| `Schema::None`             | `undefined`                 | accepts                              |
| `Schema::JsonSchema(json)` | `{ jsonSchema }`, no method | checks only the declared root `type` |
| `Schema::Validator(f)`     | `safeParse` or `validate`   | accepts, rejects or unknown          |

- `unknown` is the TypeScript case of an async `validate()` or one that returns
  no `success`. A validator that would throw returns `rejects`.
- A root `type` list allows any listed type. A whole number answers to
  `integer` and `number`. No list means anything is allowed.
- `schema_accepts` is false only for `rejects`. `schema_confirms` needs a
  validator that says `accepts`.

This crate does not validate JSON Schema. A caller that wants that supplies a
validator.

### Steps, in order

1. Text that is empty after JavaScript `trim()` gives nothing.
2. Build candidate substrings.
   - Every balanced `{...}` or `[...]` span, left to right. The scan is aware
     of quotes and backslashes and counts only the opening bracket's own kind.
   - From the first `{` or `[` to the last `}` or `]`.
   - From the first `{` or `[` to the end. Marked truncated.
   - If the trimmed text is a JSON string literal, the balanced spans inside
     it.
3. The root is "unclosed" when no balanced span starts at the first bracket.
   Then the first-to-last candidate is also marked truncated.
4. Candidates that start at the first bracket are tried first. Order is
   otherwise kept. A candidate text seen before is skipped.
5. Each candidate is parsed with `JSON.parse`, or else with `jsonrepair` and
   then `JSON.parse`. `repaired` means the repair changed the text. Only
   objects and arrays count. The first one is the fallback.
6. With no validator, stop at the first. With a validator, keep every candidate
   it accepts. A rejected or unknown candidate gets two more tries, each marked
   repaired:
   - replace string fields that hold a JSON object or array with the parsed
     value (to a depth of 6, not looking inside what was parsed);
   - if that is not accepted, take the only element of a one-object array.
7. Among accepted candidates, take the one with the longest `JSON.stringify`
   output, the earlier one on a tie. Otherwise take the fallback.
8. If the root is unclosed, nothing was accepted, and there is no choice or the
   choice does not start at the root: cut the text from the first bracket back
   to the last `,`, `}` or `]`, up to 8 times, and take the first cut that
   parses or repairs to an object or array. It is `repaired` and `truncated`.
   If no cut works, keep the choice but mark it `truncated`.
9. No choice gives nothing.

`recover_scalar_root` parses the whole text with `JSON.parse` and answers
`empty` (`""`), `nullish` (`null`), `accepted`, `rejected` or `not-json`.

## JavaScript behaviour kept

- Text is handled as UTF-16 code units, so lone surrogates survive. `content`
  writes them as `\udxxx` escapes, as `JSON.stringify` does.
- Numbers are `f64`. `1e400` becomes `null` in `content`, `-0` becomes `0`,
  integers above 2^53 lose precision, and the printed form is ECMAScript's.
  `serde_json`'s `arbitrary_precision` is deliberately off: keeping the digits
  would differ from the TypeScript.
- A duplicate key keeps its first position and last value. Array-index keys
  come first in numeric order.
- `__proto__` is an ordinary key.

Values are held in `JsValue`, not `serde_json::Value`, because the latter cannot
hold a lone surrogate or infinity. `JsValue::to_serde` converts (a lone
surrogate becomes U+FFFD, a non-finite number `null`).

## Limits and known differences

- Documents deeper than 512 containers are refused with
  `CoerceError::TooDeep`. The repair also refuses more than 512 chained
  `"a" + "b"` strings or nested `name(` calls, which recurse. TypeScript
  accepts somewhat deeper input, until its stack overflows.
- The refusal applies while nothing has been recovered yet, and to the salvage
  of a truncated root. After that, a candidate that is too deep is skipped, and
  a string field that holds too deep a document stays a string. If a validator
  would have accepted the skipped value, TypeScript returns it and this crate
  returns the earlier result.
- `jsonrepair` restarts a string by recursion. Here it is a loop, so an input
  with thousands of restarts repairs instead of overflowing. An input on which
  the library recurses forever fails in both.
- The async verdict that `settledSchemaVerdict` waits for is not ported.
- Many unmatched opening brackets cost quadratic time, as in TypeScript. A
  server should bound the reply size.
- The library's error messages are not ported, only the fact of failure.

## Parity

`parity/generate.ts` runs the TypeScript over hand-written cases and a seeded
fuzz, and records its output. It imports from `src`, because the function is
not exported by the package. `tests/parity.rs` runs the same inputs here and
compares the `jsonrepair` output, the result and flags, the scalar recovery and
the two schema gates byte for byte.

`parity/sample.jsonl` (hand cases and 500 fuzz cases) runs on every
`cargo test`. For the full corpus, from the repository root, with a new file
outside the repository:

```bash
pnpm exec tsx rust/nl-json/parity/generate.ts --out <file> [--seed N] [--scale N]
NL_JSON_CORPUS=<file> cargo test --release --manifest-path rust/nl-json/Cargo.toml --test parity -- --nocapture
```

To show that the comparison can fail, copy the crate to a temporary folder,
change one rule (for example `MAX_SALVAGE_TRIMS`) and run the same corpus.

Regenerate the sample after a change to the TypeScript or to the `jsonrepair`
version: remove `parity/sample.jsonl` and run the generator with
`--sample rust/nl-json/parity/sample.jsonl`.
