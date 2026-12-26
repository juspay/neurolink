# Wire-level parity harness

Records what the TypeScript path does on the wire, so that another runtime can
be checked against it. It needs a built package (`pnpm run build`). Every
request goes to a fake OpenAI-compatible provider on `127.0.0.1`; no real
provider is called.

```bash
pnpm exec tsx test/parity/record.ts            # compare all cases
pnpm exec tsx test/parity/record.ts --only tool
pnpm exec tsx test/parity/record.ts --print --only http-chat-plain
pnpm exec tsx test/parity/record.ts --update   # rewrite the expected records
pnpm exec tsx test/parity/selfTest.ts          # prove a difference is detected
```

It is not part of CI. A run prints `OK` or `DIFF` for every case it compares,
and `ERROR` for one it could not run.

`cases/` holds 53 cases: 51 `http.chat` cases, and the two `sdk.generate` cases
that the self-test uses.

## A case

One file in `cases/`:

| field         | meaning                                                                 |
| ------------- | ----------------------------------------------------------------------- |
| `entry`       | `http.chat` (`POST /v1/chat/completions`), `sdk.generate`, `sdk.stream` |
| `provider`    | catalog provider id, model and, if it differs, `credentialsKey`         |
| `input`       | `{ body }` for HTTP; SDK options otherwise                              |
| `replies`     | scripted provider replies, used in order; the last one repeats          |
| `expected`    | the recorded behaviour                                                  |
| `knownDefect` | lines saying what is wrong in `expected` and what would be correct      |

**`knownDefect` cases are compared like any other.** They record what the
TypeScript path does today, defects included. A runtime that claims to be
compatible with the TypeScript path must match every case, these too. A runtime
that corrects a defect differs on that case, and what is wrong there is not the
target for it. The harness has no per-runtime expected records yet, so such a
run reports the difference and fails. The run's summary counts these cases.

### SDK input

`input` is passed to `generate()` or `stream()` as is, plus `provider`, `model`
and `credentials.<credentialsKey> = { apiKey, baseURL: <upstream>/v1 }`, with
two fields translated:

- `tools` is a list of `{ name, description, parameters, execute? }`. It becomes
  a tool map keyed by name, and `toolFilter` is set to the names so that no
  built-in tool is offered. `parameters` is a JSON Schema. Without `execute` the
  caller runs the tool. `execute: { returns }` is a tool the runtime runs, which
  returns that value; `execute: { throws }` throws an error with that message.
- `schema` is a JSON Schema for structured output.

`maxSteps` is the number of model calls allowed in the tool loop.
`disableTools` offers no tools. `disableInternalFallback` is set in every SDK
case, because the fallback picks another provider from the environment.

### Replies

A reply is `{ status?, headers?, json | text | sse, done?, cut?, delayMs? }`.
`sse` is a list of data frames; `{ "repeat": n, "frame": … }` sends `frame` `n`
times with `{i}` replaced by 0 to n-1. `done: false` omits `data: [DONE]`; `cut`
drops the connection after the body.

## The record

`requests`: every request the provider received, in order: `method`, `path`,
`headers` and the parsed `body`. The key is shown as `<api-key>` in headers.
The harness observes these itself; a runtime cannot report them. After a
server's reply, or a runner's exit, it waits until no request has arrived for
500 ms (`SETTLE_MS`), then stops a server and takes the record, calls made
while stopping included. A runtime still calling after 10 s fails the case. A
call made later than that, one from a process that
left the runtime's process group, one to any other host, and a connection that
sends nothing are not seen. A repeated
header keeps every value, joined with `, `.
`waitedRetryAfter` says whether the request came no sooner than the previous
`retry-after`, counted from when that reply was sent. The number of requests is the retry behaviour. Tool loops show
here: the next request carries the assistant's `tool_calls` and the `tool`
results, with the arguments as the raw string the model sent.

HTTP cases:

- `status`
- `headers`: the reply's headers, such as `content-type`, `cache-control`,
  `retry-after`, and `x-request-id` as `<present>`. A repeated header keeps
  every value. A redirect is not followed.
- `body` (JSON reply), or `events`: every SSE data frame in order, parsed,
  including `"[DONE]"`; `cut: true` if the connection broke

SDK cases:

- `events` (stream only): the chunks of `result.stream` in order:
  `{ content, reasoning? }`, or the no-output marker
  `{ content: "", metadata: { noOutput, errorType, finishReason, usage,
providerError, modelResponseRaw } }`
- `toolEvents`: the `tool:start` and `tool:end` events of
  `getEventEmitter()`: `event`, `toolCallId`, `tool`, `toolName`, `input`,
  `result`, `error`, `success`
- `toolInvocations`: `{ name, input }` for each call of an executable tool
- `result`: every field of the result object. For `generate()`: `content`,
  `structuredData`, `jsonRepaired`, `jsonTruncated`, `reasoning`,
  `reasoningTokens`, `finishReason`, `rawFinishReason`, `stopReason`,
  `stepsUsed`, `provider`, `model`, `usage` (`input`, `output`, `total`,
  `cacheReadTokens`, `reasoning`), `toolCalls` (`toolCallId`, `toolName`,
  `args`), `toolExecutions` (`toolName`, `params`, `resultText`, `isError`),
  `toolsUsed`, `enhancedWithTools`. For `stream()`: `provider`, `model`,
  `finishReason`, `usage`, `toolCalls`, `toolResults`, `toolExecutions`
  (`name`, `input`, `output`, `isError`), `toolsUsed`, `metadata`
  (`finishReason`, `rawFinishReason`, `stopReason`, `fallback`,
  `guardrailsBlocked`) and `analyticsTokenUsage`. Absent fields are not set.
- `error`: `class`, `name`, `message`, and when set `code`, `status`,
  `statusCode`, `retriable`, `retryable`, `provider`

Not recorded, because they are wall-clock or process state: `responseTime`,
`availableTools`, the `toolEvents` iterator, `analytics` apart from its token
usage, and every `timestamp`, `executionId`, `duration`, `durationMs`,
`startedAt`, `startTime` and `streamId`. Tool arguments and outputs are never
filtered. The TypeScript surface gives no index for a tool call; their order is
the order of the lists.

### Error text of one runtime

Some error text comes from Node or V8 and cannot be reproduced elsewhere. Such
an error holds `category`, and that wording under `runtimeText`:

| category       | means                                 | wording the harness knows                                                                |
| -------------- | ------------------------------------- | ---------------------------------------------------------------------------------------- |
| `network-cut`  | the connection dropped before the end | `terminated`, `other side closed`, `UND_ERR_…`                                           |
| `invalid-json` | the provider's body is not JSON       | V8's `… is not valid JSON` (after `Unexpected token`) and `Unexpected end of JSON input` |

V8 has other messages for bad JSON (`Expected property name …`,
`Unexpected non-whitespace character …`). They are compared literally. No
recorded case holds one; a new case that does needs a new pattern first.

The wording has to be the whole text, apart from what NeuroLink puts in front
of it (`Provider <id> failed: `, `[<id>] `, `Connection error: ` or
`<id> error: `). That prefix stays in its field and is compared, and so are the
error's `class` and `name`. Without a prefix the message is the runtime's from
end to end, and `class` and `name` go with it, if they are `Error`,
`TypeError`, `SyntaxError` or `SocketError`; an error of another class is
compared as it is. Words that the scripted provider sent are never taken for the
runtime's own.

A foreign runtime is compared on everything but `runtimeText`. It either gives
wording from the table, or reports `category` itself with no wording at all,
which is allowed. In that case it

- leaves out: `runtimeText`, `providerError` and `modelResponseRaw` of the
  no-output marker, `code` of the route's error event, and, where the recorded
  `runtimeText` holds them, `message`, `class` and `name` of a thrown error
- still gives: `category` and every other field of the record, such as the
  route's own `message` and `type`, the marker's `errorType`, `finishReason` and
  `usage`, and a thrown error's `class`, `name` and prefix (as `message`, with
  nothing after it) when NeuroLink wrote them

## Normalisations

Bodies are compared as parsed JSON, so whitespace, the spelling of numbers and
strings, decimals beyond double precision and the earlier of two equal keys are
not seen. A whole number written with a fraction or an exponent
(`9007199254740993.0`) is read as a double too. A body or a `data:`
line that is not JSON, is a JSON string, or holds a whole number above 2^53 or
one too large to be finite, is compared as text, byte-order mark
included. Bytes that are not UTF-8 add `invalidUtf8` (base64) beside it.

- Transport headers (`host`, `connection`, `content-length`, `accept-encoding`,
  `accept-language`, `sec-fetch-mode`, `user-agent`) are not recorded. Any other
  header is, so a new one shows up as a difference.
- The fake provider's address becomes `<upstream>`.
- Only a value the runtime made in that run is rewritten, and only where a
  runtime fills it in: reply and chunk `id` and `created`, tool call ids,
  `x-request-id` and errors. Model text, prompts, tool arguments and tool output
  are compared as they are.
- An id the case did not script becomes `chatcmpl-<id-1>`, `call_<id-2>`,
  numbered in order of first appearance, so the same id in two places stays the
  same. An id the case wrote in `replies` or `input`, or that the provider sent
  through `{i}`, stays as it is.
- A whole `created` within the time of the run, and not scripted, becomes
  `<created>`. Any other value stays.
- A non-empty `x-request-id` that was not scripted becomes `<present>`.
- Text that already reads as a placeholder, such as `<created>`, is recorded
  with `<literal>` in front, so that it cannot pass for one.
- SSE comment lines (timed keep-alives) are dropped. Lines may end in CRLF, LF
  or CR, and the `data:` lines of one event are joined.
- A run of 10 or more `events` that differ only in the chunk counter `w<i> ` is
  written as `{ repeat, from, item }`.
- An SSE line other than `data:` (such as `event:`) is recorded in `lines`, not
  among the events, one entry for each block.
- An SSE event ends at a blank line. Text after the last one is recorded as
  `unterminated`, not as an event. Extra blank lines are not seen.
- When and in what pieces a reply arrived is not recorded.
- Not recorded from replies, unless the value is one the case's `replies` send
  under that name: `date`, `content-length`, `connection`,
  `keep-alive`, `transfer-encoding`, and `HonoServerAdapter`'s security, CORS and rate limit
  headers (`vary`, `x-frame-options` and the rest, listed in `record.ts`).
- `HonoServerAdapter` wraps a JSON reply in `{ data, metadata }`. For the
  TypeScript server the record holds `data`, which is what `neurolink proxy`
  returns for the same route. Another server's reply is not unwrapped.
- Object key order is ignored. Array order is not.

## What the self-test proves

`selfTest.ts` changes one value at a time in what a runtime would have given for
each committed case (a sample of at most about 150 for each), and every change
must be reported. Only these may change unseen:

- an id the runtime made (reply, chunk or tool call), if every use of it changes
  alike
- `created` within the time of the run
- `x-request-id`, if not empty
- another runtime only: the text and class of an error under `runtimeText`

The fake provider's port also differs from run to run.

## Plugging in another runtime

The harness owns the fake provider, the cases and the comparison. A runtime
supplies one command or both. With `--server` only the `http.chat` cases run,
with `--runner` only the SDK cases; the rest are skipped, never run on
TypeScript instead, and the summary counts both. `--update` is refused with
either flag.

**A server** (the `http.chat` cases):

```bash
pnpm exec tsx test/parity/record.ts --server "path/to/launcher"
```

The launcher is started once per case with these variables:

- `PARITY_UPSTREAM_URL`: provider origin; the chat path is `/v1/chat/completions`
- `PARITY_PROVIDER`: catalog provider id to serve every model with
- `PARITY_CREDENTIALS_KEY`, `PARITY_API_KEY`

It must serve `POST /v1/chat/completions` on a free port, pass the request's
`model` through to the provider unchanged, print
`PARITY_LISTENING <url>` on its own line once it accepts connections, and run
until stopped. The harness sends `SIGTERM` to its process group: everything in
it must be gone within 5 s. Only the exit status of the process the harness
starts is checked, which must be by that signal, 0 or 143, so a launcher must
`exec` its server. A server that exits before the signal fails the case. The URL must be a loopback address of its own, not the
provider's. The harness sends the request.

**A library** (the SDK cases):

```bash
pnpm exec tsx test/parity/record.ts --runner "path/to/runner"
```

It is run as `runner <case-file> <upstream-url>` with `PARITY_API_KEY` set. The
case file it is given holds `entry`, `provider` and `input` only. It prints
`PARITY_RECORD <json>` on one line, once, and exits with status 0, leaving no process running. The JSON is
`{ events?, toolEvents?, toolInvocations?, result?, error? }` as above; any
other field fails the case. An error with runtime wording goes in as `message`;
the harness sorts it.

Each case has one deadline of `--deadline` milliseconds (180000) over the start
of the runtime, its reply or its exit, and the settling after that; a case that
passes it fails. Stopping a server, with the settling after it, and killing what
is left have their own limits.

`--print` shows the full record the harness built for a case. The command is
split on spaces and runs in an empty directory with an empty `HOME`, so give
absolute paths.
