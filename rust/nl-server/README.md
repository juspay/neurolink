# nl-server

A small Rust server for `POST /v1/chat/completions` over NeuroLink's
OpenAI-compatible providers. It is one crate with modules. Nothing in the npm
package loads it.

```bash
export GROQ_API_KEY=...
export NEUROLINK_PROXY_INBOUND_TOKEN=...   # what callers must present
cargo run --release -- --rules-dir ../../src/lib/providers --provider groq
```

| Flag                    | Meaning                                                  |
| ----------------------- | -------------------------------------------------------- |
| `--rules-dir`           | The directory holding `catalog/` and `rules/` (required) |
| `--provider`            | Catalog id (required)                                    |
| `--listen`              | Address, `127.0.0.1:8080` by default                     |
| `--ts-compat`           | Match the TypeScript route for requests both accept      |
| `--upstream-timeout-ms` | Idle limit per upstream call, 120000 by default          |
| `--retry-delay-ms`      | Fixes every retry wait, for tests                        |
| `--keep-alive-ms`       | Changes both 15 s waits described below, for tests       |
| `--inbound-token-file`  | File holding the token callers present                   |
| `--insecure-no-auth`    | Serve callers that present no token                      |
| `--allow-host`          | Another accepted `Host` value (repeatable)               |
| `--allow-origin`        | A browser `Origin` to accept (repeatable)                |

## Who may call it

It does not start without an inbound token (`NEUROLINK_PROXY_INBOUND_TOKEN` or
`--inbound-token-file`) unless `--insecure-no-auth` is given. Callers send it as
`x-neurolink-inbound-token` or `Authorization: Bearer`, as with the TypeScript
proxy; unlike that proxy, loopback is not trusted. Every request must also name
the bound address (or `localhost` on a loopback bind, or an `--allow-host`
value) in `Host`, carry no `Origin` that is not listed, and be
`application/json`. There is no TLS and no CORS; put a proxy in front for those.

## Limits

| Flag                   | Default | Over it                                  |
| ---------------------- | ------- | ---------------------------------------- |
| `--max-request-bytes`  | 10 MiB  | 413                                      |
| `--max-reply-bytes`    | 32 MiB  | Upstream bytes, non-streamed caller: 502 |
| `--max-stream-bytes`   | 64 MiB  | Upstream bytes, streamed: error frame    |
| `--max-event-bytes`    | 1 MiB   | One upstream event: error                |
| `--max-in-flight`      | 256     | 503 with `Retry-After`                   |
| `--max-connections`    | 1024    | New connections wait                     |
| `--header-timeout-ms`  | 10000   | Connection closed (also when idle)       |
| `--body-timeout-ms`    | 30000   | 408                                      |
| `--write-timeout-ms`   | 30000   | A caller taking nothing is dropped       |
| `--request-timeout-ms` | 600000  | 504, or an error frame on a stream       |

Over a cap or a dropped caller, the upstream connection is closed. At most 128
tools and 200,000 JSON values in a request. A caller refused with 401 or 403
loses the connection. Ctrl-C and SIGTERM stop accepting and give open requests
10 s to finish. A stream still open after that is cut without an error frame or
`[DONE]`; over HTTP/1.0 only the missing `[DONE]` shows it. A caller still
waiting for its status gets no response. Upstream redirects are never followed;
they are a 502. These limits and checks apply in both modes and differ from the
TypeScript route on purpose.

## Upstream

The key and base URL come from the variables the catalog names
(`<ID>_API_KEY`, `<ID>_BASE_URL`, or the entry's overrides). The server never
forwards or logs the caller's `authorization` header, and logs no keys or
tokens.

## The TypeScript contract

This is what `createOpenAIProxyRoutes` does, observed from the built package
against a fake upstream. `--ts-compat` reproduces it.

### Request

- `model` and a non-empty `messages` are required, else 400
  `{"error":{"message":"Request must include 'model' and 'messages' fields","type":"invalid_request_error","code":null}}`.
  A body that is not JSON gets the same reply.
- System messages are joined with a blank line and trimmed.
- The last user text, trimmed, is the prompt. The history is every non-system
  turn **except the last one, whatever its role**. So a request ending in a tool
  result loses that result and repeats the question.
- Assistant tool calls become text, `[tool_use:id:name] arguments`. A tool
  result becomes a user turn, `[tool_result:id] content`.
- Blank history turns are dropped. When the history is not empty, a fixed
  paragraph about ongoing conversations is added to the system text.
- `max_tokens`, else `max_completion_tokens`, else 4096. Not a positive whole
  number: 400 with code `invalid_output_budget` and `retryable: false`.
  Over 128000, a temperature outside 0 to 2, or an empty prompt: nothing is sent
  and the call fails like an upstream failure with no status (502).
- `temperature` and `top_p` are removed for the model families in
  `rules/model-families.json`.
- `response_format` is read and **never sent**.

### Upstream call

Always `POST {base}/chat/completions` with `stream: true` and
`stream_options.include_usage`, also when the caller did not ask to stream.
When tools are offered, `tool_choice` is `"auto"` unless the caller chose.

### Retries and timeout

- 429 and 5xx: three attempts. The wait is `Retry-After`, `X-RateLimit-Reset`,
  or 1 s when `X-RateLimit-Remaining` is 0. With none of these it is 10 s.
  A wait over 60 s is not taken, and the error says `retryable: false`.
  `insufficient_quota` is not retried.
- A broken connection: four sends, 0.5 s, 1 s and 2 s apart.
- A 400 that states a context window and the tokens used: one more request with
  the output budget fitted to it.
- 120 s without a byte: 504, no retry.

### Replies

- Not streamed: a `chat.completion` with the upstream's model name.
- `usage` is **always zero**.
- **Tool calls are never returned.** A reply that is only a tool call is a 502.
  A reply with text and a tool call says `finish_reason: "tool_calls"` and
  carries no `tool_calls`.
- `finish_reason` is `stop`, `length` or `tool_calls`; `content_filter` comes
  out as `stop`.
- A reply with no text, or blank text, is a 502.
- Errors: the upstream status with
  `{"error":{"type":…,"message":"Upstream generation failed"}}`. The type is
  `invalid_request_error` (400), `permission_error` (403), `rate_limit_error`
  (429), else `server_error`. A cut or broken stream adds a `code`. The
  upstream's own message and code are not passed on.
- Streaming: always HTTP 200 once the request is accepted, a role chunk first,
  then text chunks, a final chunk with `finish_reason` and `usage`, then
  `data: [DONE]`. A failure is a `data:` frame holding the error body, with no
  `[DONE]`. A comment line is sent after 15 s of silence.

The package's own `createServer` adapter also wraps a successful non-streamed
reply as `{"data": …, "metadata": …}`. That wrapper is the adapter's, not the
route's (the proxy CLI returns the object bare), and this server does not copy it.

## Default mode

Without `--ts-compat` the server follows the OpenAI contract where the route
does not:

- messages and tools go upstream as sent, with no added text (content is
  flattened to a string where the catalog says the endpoint takes only that);
- tool calls are returned, streamed with the arguments in 100-character pieces
  after the upstream reply ends;
- `usage` is the upstream's object, unchanged. On a stream it comes only with
  `stream_options.include_usage`, in its own chunk with no choices;
- a non-streamed choice carries `refusal: null` and `logprobs: null`, which the
  OpenAI response requires;
- `response_format` is forwarded (`json_object` plus a one-line instruction
  where the catalog says the provider has no `json_schema`);
- `tool_choice` is sent only when the caller set it;
- `content_filter` stays `content_filter`;
- a temperature or `max_tokens` out of range is a 400 that says so;
- system, assistant and tool messages may hold text parts, `user` and
  `parallel_tool_calls` are forwarded, and an echoed `refusal: null` is dropped;
- on a streamed request the status stays open until the upstream has accepted
  the request (its 2xx headers have arrived) or the call has failed for good,
  retries included: that failure, and `--request-timeout-ms` running out first
  (504), get their HTTP status. After acceptance the status waits for the first
  output, at most 15 s, so an early failure or an empty reply still gets one;
  then it is 200 with comment lines, and a later failure is an error frame;
- the reply ends at `[DONE]`, even if the upstream keeps the connection open.

Retries, timeout, error bodies and the empty-reply 502 are the same in both.

## Refused

Both modes answer 400 and name the problem, and call nothing upstream, for: any
request field not listed above (default mode also takes `user` and
`parallel_tool_calls`; `n` may be 1, `stream_options` may ask for
usage), roles other than system, user, assistant and tool, unknown message
fields, image and other non-text parts, non-function tools, unusual or duplicate
tool names, a `tool_choice` naming no offered tool, tools on a provider or model
the catalog does not mark as taking them, and, in default mode, tools together
with a schema where the catalog says they conflict. `--ts-compat` also refuses
tool schemas the TypeScript path would rewrite (`$ref`, `$defs`, `anyOf` and
the like, or a nested node without `type`).

Providers refused at start: catalog entries that are not plain tier-2 chat
entries, that build their URL from extra credentials, that add headers from
TypeScript, or that carry a quirk this server does not know.

## Not supported

Images, server-side tool execution, `GET /v1/models`, model routing and fallback
chains, the proxy's token budgets and context preflight, and remembering a
context window learned from an overflow error. In both modes a conversation too
large for the model window is sent whole; the TypeScript route compacts or
refuses it. This is the one known exception to what `--ts-compat` matches for
requests both accept.

## Known limits

- A caller without a token still holds a connection slot until its headers time
  out, so a flood of new connections can delay or block others. Put it behind a
  proxy that limits connections per client before exposing it.
- A caller that reads a finished reply very slowly, but never stops, keeps its
  connection and the unread reply in memory. `--max-in-flight` does not count
  it; `--max-connections` and `--max-reply-bytes` are the bound.
- Memory grows with the size of the requests served at once. Lower
  `--max-in-flight` or `--max-request-bytes` where memory is tight.
- In default mode a streamed caller gets no bytes at all until the upstream has
  accepted the request (retries included) and then until the first output, at
  most 15 s more. Together this can last as long as `--request-timeout-ms`, 10
  minutes by default, when the status is 504. A client or proxy with a shorter
  idle limit gives up first; set `--request-timeout-ms` below that limit. Once
  the status is sent, silence lasts at most 15 s. A caller that did not ask to
  stream gets no bytes until the whole reply is ready, in both modes.
- A caller that sent more bytes after its request, such as a second pipelined
  request, and then leaves is not noticed until the server next writes to it.
  Before that the upstream call runs on, at most to `--request-timeout-ms`.
- No TLS, no CORS, no health endpoint.

## Checks

```bash
cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
# from the repository root, after building dist and a release binary
export NL_SERVER_BIN=<path to the release binary>
pnpm exec tsx rust/nl-server/parity/run.mjs          # differential, --ts-compat
pnpm exec tsx rust/nl-server/parity/openai-mode.mjs  # default mode
pnpm exec tsx rust/nl-server/parity/sdk-compare.mjs  # default mode vs generate()/stream()
pnpm exec tsx rust/nl-server/parity/openai-client.mjs  # official openai client and its types
pnpm exec tsx rust/nl-server/parity/hardening.mjs    # authentication, limits, redirects
pnpm exec tsx rust/nl-server/parity/measure.mjs      # processor time and memory
```

`run.mjs --control wrong-fact` (one finish reason mapped wrongly in a copy of the
rules) and `--control wrong-mode` (Rust left in default mode) must both fail, as
must `--control` (Rust in `--ts-compat`) on `sdk-compare.mjs` and
`openai-client.mjs`.

`sdk-compare.mjs` takes usage, text and finish reason from both `generate()` and
`stream()`, and tool calls from `generate()` alone, since `stream()` returns
none. `openai-client.mjs` uses the `openai` package already under
`node_modules` (here a transitive dependency, not one this package declares) (or `OPENAI_PACKAGE_DIR`); it type-checks every object received
against that package's `ChatCompletion` and `ChatCompletionChunk` types, which
are generated from OpenAI's API schema.
