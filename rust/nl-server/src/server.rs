//! The HTTP surface.

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt as _;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit, Semaphore};

use crate::facts::ProviderFacts;
use crate::guard::{Denial, Guard, AUTH_HEADER};
use crate::reply::{completion, failure_body, is_empty, refusal_body, Chunks};
use crate::request::{prepare, Mode, Prepared};
use crate::upstream::{Failure, ReadLimits, Upstream};

const PATH: &str = "/v1/chat/completions";
/// Silence before a comment line: the heartbeat of the stream built in
/// `src/lib/proxy/proxyTranslationEngine.ts`. In default mode, also how long
/// an accepted request's status waits for the first content.
const KEEP_ALIVE: Duration = Duration::from_secs(15);

/// Bounds on what one caller, or the upstream, can make the server hold.
#[derive(Clone, Copy)]
pub struct Limits {
    pub max_request_bytes: usize,
    /// Upstream bytes for a reply that is not streamed to the caller.
    pub max_reply_bytes: usize,
    /// Upstream bytes for a streamed reply.
    pub max_stream_bytes: usize,
    pub max_event_bytes: usize,
    pub max_in_flight: usize,
    pub max_connections: usize,
    pub header_timeout: Duration,
    pub body_timeout: Duration,
    pub write_timeout: Duration,
    /// Everything one request may take, retries and the reply included.
    pub request_timeout: Duration,
    /// Silence on a stream before a comment line.
    pub keep_alive: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_request_bytes: 10 * 1024 * 1024,
            max_reply_bytes: 32 * 1024 * 1024,
            max_stream_bytes: 64 * 1024 * 1024,
            max_event_bytes: 1024 * 1024,
            max_in_flight: 256,
            max_connections: 1024,
            header_timeout: Duration::from_secs(10),
            body_timeout: Duration::from_secs(30),
            write_timeout: Duration::from_secs(30),
            request_timeout: Duration::from_secs(600),
            keep_alive: KEEP_ALIVE,
        }
    }
}

pub struct App {
    pub facts: ProviderFacts,
    pub upstream: Upstream,
    pub mode: Mode,
    pub guard: Guard,
    pub limits: Limits,
    in_flight: Arc<Semaphore>,
}

impl App {
    pub fn new(
        facts: ProviderFacts,
        upstream: Upstream,
        mode: Mode,
        guard: Guard,
        limits: Limits,
    ) -> Self {
        App {
            facts,
            upstream,
            mode,
            guard,
            limits,
            in_flight: Arc::new(Semaphore::new(limits.max_in_flight)),
        }
    }
}

/// A response body that keeps its in-flight place until its last frame is taken
/// for sending. The bytes of that frame may still be waiting for the caller.
struct Held {
    body: Body,
    _place: OwnedSemaphorePermit,
}

impl http_body::Body for Held {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<http_body::Frame<Bytes>, axum::Error>>> {
        Pin::new(&mut self.body).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.body.size_hint()
    }
}

/// An error in the OpenAI shape.
fn error(status: StatusCode, kind: &str, code: Option<&str>, message: &str) -> Response {
    json_response(
        status,
        &json!({"error": {"message": message, "type": kind, "code": code}}),
    )
}

/// A refused caller loses the connection, so it cannot hold one of the slots
/// without a token.
fn denied(denial: Denial) -> Response {
    let mut response = refusal_for(denial);
    response
        .headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
    response
}

fn refusal_for(denial: Denial) -> Response {
    match denial {
        Denial::Host => error(
            StatusCode::FORBIDDEN,
            "permission_error",
            Some("host_not_allowed"),
            "This Host is not served; see --allow-host",
        ),
        Denial::Origin => error(
            StatusCode::FORBIDDEN,
            "permission_error",
            Some("origin_not_allowed"),
            "Browser requests from this Origin are refused; see --allow-origin",
        ),
        Denial::Token => {
            let mut response = error(
                StatusCode::UNAUTHORIZED,
                "authentication_error",
                Some("invalid_api_key"),
                "This server requires an inbound token. Send it as x-neurolink-inbound-token \
                 or as Authorization: Bearer <token>.",
            );
            response
                .headers_mut()
                .insert(AUTH_HEADER, HeaderValue::from_static("required"));
            response
        }
    }
}

fn is_json(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"))
}

/// The request body, up to the size and time limits.
async fn read_body(limits: &Limits, body: Body) -> Result<Vec<u8>, Response> {
    let too_large = || {
        error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "invalid_request_error",
            Some("request_too_large"),
            "The request body is too large",
        )
    };
    // A caller still writing may never see an early refusal, so up to this
    // much is read and thrown away before saying the body is too large.
    let drained = limits.max_request_bytes.saturating_mul(4);
    if http_body::Body::size_hint(&body).lower() > drained as u64 {
        return Err(too_large());
    }
    let collect = async {
        let mut pieces = body.into_data_stream();
        let mut out = Vec::new();
        let mut received = 0usize;
        while let Some(piece) = pieces.next().await {
            let piece = piece.map_err(|_| {
                error(
                    StatusCode::BAD_REQUEST,
                    "invalid_request_error",
                    None,
                    "The request body could not be read",
                )
            })?;
            received = received.saturating_add(piece.len());
            if received > drained {
                break;
            }
            if received <= limits.max_request_bytes {
                out.extend_from_slice(&piece);
            }
        }
        if received > limits.max_request_bytes {
            return Err(too_large());
        }
        Ok(out)
    };
    tokio::time::timeout(limits.body_timeout, collect)
        .await
        .unwrap_or_else(|_| {
            Err(error(
                StatusCode::REQUEST_TIMEOUT,
                "invalid_request_error",
                Some("request_timeout"),
                "The request body did not arrive in time",
            ))
        })
}

pub async fn handle(app: Arc<App>, request: Request<hyper::body::Incoming>) -> Response {
    let (head, body) = request.into_parts();
    if let Err(denial) = app.guard.check(&head.headers) {
        return denied(denial);
    }
    if head.uri.path() != PATH {
        return error(
            StatusCode::NOT_FOUND,
            "not_found_error",
            None,
            "Only POST /v1/chat/completions is served",
        );
    }
    if head.method != Method::POST {
        let mut response = error(
            StatusCode::METHOD_NOT_ALLOWED,
            "invalid_request_error",
            None,
            "Only POST /v1/chat/completions is served",
        );
        response
            .headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("POST"));
        return response;
    }
    if !is_json(&head.headers) {
        return error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "invalid_request_error",
            None,
            "Content-Type must be application/json",
        );
    }
    let Ok(place) = app.in_flight.clone().try_acquire_owned() else {
        let mut response = error(
            StatusCode::SERVICE_UNAVAILABLE,
            "server_error",
            Some("overloaded"),
            "Too many requests in flight",
        );
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
        return response;
    };
    let response = match read_body(&app.limits, Body::new(body)).await {
        Ok(body) => chat(app.clone(), &body).await,
        Err(response) => response,
    };
    response.map(|body| {
        Body::new(Held {
            body,
            _place: place,
        })
    })
}

fn json_response(status: StatusCode, body: &Value) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

fn failure_response(failure: Option<&Failure>) -> Response {
    let status = failure
        .and_then(|f| StatusCode::from_u16(f.status).ok())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    json_response(status, &failure_body(failure))
}

async fn chat(app: Arc<App>, body: &[u8]) -> Response {
    let prepared = match prepare(body, &app.facts, app.mode) {
        Ok(prepared) => prepared,
        Err(refusal) => return json_response(StatusCode::BAD_REQUEST, &refusal_body(&refusal)),
    };
    if prepared.stream {
        stream(app, prepared).await
    } else if prepared.fails_in_sdk {
        failure_response(None)
    } else {
        tokio::time::timeout(app.limits.request_timeout, complete(&app, prepared))
            .await
            .unwrap_or_else(|_| failure_response(Some(&Failure::status(504))))
    }
}

/// The default mode follows the OpenAI contract at the end of a stream too.
fn read_limits(app: &App, max_bytes: usize) -> ReadLimits {
    ReadLimits {
        max_bytes,
        max_event_bytes: app.limits.max_event_bytes,
        stop_at_done: app.mode == Mode::OpenAi,
    }
}

async fn complete(app: &App, prepared: Prepared) -> Response {
    let response = match app.upstream.open(&app.facts, prepared.body).await {
        Ok(response) => response,
        Err(failure) => return failure_response(Some(&failure)),
    };
    let limits = read_limits(app, app.limits.max_reply_bytes);
    match app
        .upstream
        .read(response, limits, |_| async { true })
        .await
    {
        Ok(reply) if !is_empty(&reply, app.mode) => json_response(
            StatusCode::OK,
            &completion(&app.facts, &reply, &prepared.model, app.mode),
        ),
        Ok(_) => failure_response(None),
        Err(failure) => failure_response(failure.as_ref()),
    }
}

fn frame(value: &Value) -> Bytes {
    Bytes::from(format!("data: {value}\n\n"))
}

/// How a generation ended: `Ok` once `[DONE]` is queued, else why not.
type Outcome = Result<(), Option<Failure>>;

/// Queues one frame; an error means the caller has gone.
async fn queue(tx: &mpsc::Sender<Bytes>, frame: Bytes) -> Outcome {
    tx.send(frame).await.map_err(|_| None)
}

async fn generate(
    app: &App,
    prepared: Prepared,
    tx: &mpsc::Sender<Bytes>,
    accepting: &mut Option<oneshot::Sender<()>>,
) -> Outcome {
    let chunks = Chunks::new(&prepared.model);
    let include_usage = prepared.include_usage;
    // The TypeScript route opens with the role chunk at once; the default mode
    // holds it until there is something to say, so a failure keeps its status.
    let mut role_due = app.mode == Mode::OpenAi;
    if !role_due {
        queue(tx, frame(&chunks.role())).await?;
    }
    if prepared.fails_in_sdk {
        return Err(None);
    }
    let response = app.upstream.open(&app.facts, prepared.body).await?;
    if let Some(accepting) = accepting.take() {
        // Nobody listens in the mode that has already answered.
        let _ = accepting.send(());
    }
    let limits = read_limits(app, app.limits.max_stream_bytes);
    let reply = app
        .upstream
        .read(response, limits, |text| {
            let role = std::mem::take(&mut role_due).then(|| frame(&chunks.role()));
            let piece = frame(&chunks.text(&text));
            async move {
                if let Some(role) = role {
                    if queue(tx, role).await.is_err() {
                        return false;
                    }
                }
                queue(tx, piece).await.is_ok()
            }
        })
        .await?;
    if is_empty(&reply, app.mode) {
        return Err(None);
    }
    let role = role_due.then(|| chunks.role());
    let rest = chunks.finish(&app.facts, &reply, app.mode, include_usage);
    for chunk in role.into_iter().chain(rest) {
        queue(tx, frame(&chunk)).await?;
    }
    queue(tx, Bytes::from_static(b"data: [DONE]\n\n")).await
}

async fn stream(app: Arc<App>, prepared: Prepared) -> Response {
    let (tx, mut rx) = mpsc::channel::<Bytes>(16);
    // The outcome goes beside the frames, not behind them, so a caller that is
    // behind cannot lose it.
    let (ended, mut outcome) = oneshot::channel::<Outcome>();
    // Fires when the upstream has accepted the request.
    let (accepting, accepted) = oneshot::channel::<()>();
    let (mode, keep_alive) = (app.mode, app.limits.keep_alive);
    tokio::spawn(async move {
        // Dropping the generation closes the upstream connection as soon as
        // the caller goes away, or the request runs out of time.
        let mut accepting = Some(accepting);
        let result = tokio::select! {
            result = generate(&app, prepared, &tx, &mut accepting) => result,
            () = tx.closed() => return,
            () = tokio::time::sleep(app.limits.request_timeout) => {
                Err(Some(Failure::status(504)))
            }
        };
        // Sent before `tx` is dropped: whoever sees the frames end finds it.
        let _ = ended.send(result);
    });
    let mut first = None;
    if mode == Mode::OpenAi {
        // The status stays open until the upstream accepts the request or the
        // call fails for good: retries and the request's deadline come first.
        // A caller that leaves meanwhile drops `rx`, which ends the call.
        let early = if accepted.await.is_ok() {
            tokio::time::timeout(keep_alive, rx.recv()).await
        } else {
            Ok(None)
        };
        match early {
            Ok(Some(bytes)) => first = Some(bytes),
            // Ended with nothing to send, so the status can still say why.
            Ok(None) => {
                let failure = outcome.try_recv().ok().and_then(Result::err).flatten();
                return failure_response(failure.as_ref());
            }
            Err(_) => {}
        }
    }
    let body = futures_util::stream::poll_fn({
        let mut idle = Box::pin(tokio::time::sleep(keep_alive));
        let mut outcome = Some(outcome);
        move |cx| {
            use std::future::Future;
            let next = match first.take() {
                Some(bytes) => Ok(bytes),
                None => match rx.poll_recv(cx) {
                    Poll::Ready(Some(bytes)) => Ok(bytes),
                    // The queued frames are out; now say how it ended.
                    Poll::Ready(None) => match outcome.take().map(|mut o| o.try_recv()) {
                        None | Some(Ok(Ok(()))) => return Poll::Ready(None),
                        Some(Ok(Err(failure))) => Ok(frame(&failure_body(failure.as_ref()))),
                        // The generation vanished without an outcome, as after
                        // a panic: fail the body so it does not look complete.
                        Some(Err(_)) => Err(std::io::Error::other("the reply was cut short")),
                    },
                    Poll::Pending => match idle.as_mut().poll(cx) {
                        Poll::Ready(()) => Ok(Bytes::from_static(b": keep-alive\n\n")),
                        Poll::Pending => return Poll::Pending,
                    },
                },
            };
            idle.as_mut()
                .reset(tokio::time::Instant::now() + keep_alive);
            Poll::Ready(Some(next))
        }
    });
    (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        Body::from_stream(body),
    )
        .into_response()
}
