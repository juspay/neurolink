#![forbid(unsafe_code)]

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use nl_server::facts::{FactsSource, JsonDir};
use nl_server::guard::{Guard, TOKEN_ENV};
use nl_server::listen::serve;
use nl_server::request::Mode;
use nl_server::server::{App, Limits};
use nl_server::upstream::{real_sleep, Sleep, Upstream};

const USAGE: &str = "usage: nl-server --rules-dir <src/lib/providers> --provider <id> \
[--listen 127.0.0.1:8080] [--ts-compat] \
[--inbound-token-file PATH | --insecure-no-auth] [--allow-host HOST:PORT]... \
[--allow-origin ORIGIN]... [--upstream-timeout-ms N] [--retry-delay-ms N] \
[--header-timeout-ms N] [--body-timeout-ms N] [--write-timeout-ms N] \
[--max-request-bytes N] [--max-reply-bytes N] [--max-stream-bytes N] \
[--max-event-bytes N] [--max-in-flight N] [--max-connections N] \
[--request-timeout-ms N] [--keep-alive-ms N]";

/// `DEFAULT_TIMEOUTS.streaming` in `src/lib/utils/timeout.ts`.
const DEFAULT_TIMEOUT_MS: u64 = 120_000;

struct Args {
    rules_dir: PathBuf,
    provider: String,
    listen: String,
    mode: Mode,
    token_file: Option<PathBuf>,
    insecure_no_auth: bool,
    hosts: Vec<String>,
    origins: Vec<String>,
    limits: Limits,
    timeout_ms: Option<u64>,
    retry_delay_ms: Option<u64>,
}

fn parse_args(mut args: impl Iterator<Item = String>) -> Result<Args, String> {
    let (mut rules_dir, mut provider) = (None, None);
    let mut out = Args {
        rules_dir: PathBuf::new(),
        provider: String::new(),
        listen: "127.0.0.1:8080".into(),
        mode: Mode::OpenAi,
        token_file: None,
        insecure_no_auth: false,
        hosts: Vec::new(),
        origins: Vec::new(),
        limits: Limits::default(),
        timeout_ms: None,
        retry_delay_ms: None,
    };
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--ts-compat" => {
                out.mode = Mode::TsCompat;
                continue;
            }
            "--insecure-no-auth" => {
                out.insecure_no_auth = true;
                continue;
            }
            _ => {}
        }
        let value = args.next().ok_or_else(|| format!("{flag} needs a value"))?;
        let number = || {
            value
                .parse::<u64>()
                .ok()
                .filter(|n| *n <= u64::from(u32::MAX))
                .ok_or_else(|| format!("{flag} needs a whole number"))
        };
        let size = || match number()? {
            0 => Err(format!("{flag} must be above zero")),
            n => usize::try_from(n).map_err(|_| format!("{flag} is too large")),
        };
        let millis = || size().map(|n| Duration::from_millis(n as u64));
        match flag.as_str() {
            "--rules-dir" => rules_dir = Some(PathBuf::from(&value)),
            "--provider" => provider = Some(value.clone()),
            "--listen" => out.listen.clone_from(&value),
            "--inbound-token-file" => out.token_file = Some(PathBuf::from(&value)),
            "--allow-host" => out.hosts.push(value.clone()),
            "--allow-origin" => out.origins.push(value.clone()),
            "--upstream-timeout-ms" => out.timeout_ms = Some(number()?),
            "--retry-delay-ms" => out.retry_delay_ms = Some(number()?),
            "--header-timeout-ms" => out.limits.header_timeout = millis()?,
            "--body-timeout-ms" => out.limits.body_timeout = millis()?,
            "--write-timeout-ms" => out.limits.write_timeout = millis()?,
            "--request-timeout-ms" => out.limits.request_timeout = millis()?,
            "--keep-alive-ms" => out.limits.keep_alive = millis()?,
            "--max-request-bytes" => out.limits.max_request_bytes = size()?,
            "--max-reply-bytes" => out.limits.max_reply_bytes = size()?,
            "--max-stream-bytes" => out.limits.max_stream_bytes = size()?,
            "--max-event-bytes" => out.limits.max_event_bytes = size()?,
            "--max-in-flight" => out.limits.max_in_flight = size()?,
            "--max-connections" => out.limits.max_connections = size()?,
            _ => return Err(format!("unknown flag {flag}")),
        }
    }
    out.rules_dir = rules_dir.ok_or("--rules-dir is required")?;
    out.provider = provider.ok_or("--provider is required")?;
    Ok(out)
}

/// The token callers must present. Its value is never printed.
fn inbound_token(args: &Args) -> Result<Option<String>, String> {
    let token = match &args.token_file {
        Some(path) => {
            let text = std::fs::read_to_string(path)
                .map_err(|e| format!("cannot read the inbound token file: {e}"))?;
            let token = text.trim().to_owned();
            if token.is_empty() {
                return Err("the inbound token file is empty".into());
            }
            Some(token)
        }
        None => env(TOKEN_ENV).map(|t| t.trim().to_owned()),
    };
    match (token, args.insecure_no_auth) {
        (Some(_), true) => Err("--insecure-no-auth was given with an inbound token".into()),
        (None, false) => Err(format!(
            "no inbound token: set {TOKEN_ENV}, pass --inbound-token-file, \
             or pass --insecure-no-auth to serve anyone who can connect"
        )),
        (token, _) => Ok(token),
    }
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

/// Resolves on Ctrl-C, and on Unix on SIGTERM. The handlers are in place when
/// this returns, so a signal sent after the listening line is not lost.
#[cfg(unix)]
fn shutdown_signal() -> std::io::Result<impl std::future::Future<Output = ()>> {
    use tokio::signal::unix::{signal, SignalKind};
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    Ok(async move {
        tokio::select! {
            _ = terminate.recv() => {}
            _ = interrupt.recv() => {}
        }
    })
}

#[cfg(not(unix))]
fn shutdown_signal() -> std::io::Result<impl std::future::Future<Output = ()>> {
    Ok(async {
        let _ = tokio::signal::ctrl_c().await;
    })
}

async fn run(args: Args) -> Result<(), String> {
    let token = inbound_token(&args)?;
    let facts = JsonDir(args.rules_dir).load(&args.provider)?;
    let api_key = facts
        .api_key_envs
        .iter()
        .find_map(|name| env(name))
        .ok_or_else(|| format!("{} is not set", facts.api_key_envs.join(" or ")))?;
    let base = env(&facts.base_url_env).unwrap_or_else(|| facts.base_url.clone());
    let sleep: Sleep = match args.retry_delay_ms {
        Some(ms) => Box::new(move |_| Box::pin(tokio::time::sleep(Duration::from_millis(ms)))),
        None => real_sleep(),
    };
    let upstream = Upstream {
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("cannot build the HTTP client: {e}"))?,
        url: format!("{}/chat/completions", base.trim_end_matches('/')),
        api_key,
        timeout: Duration::from_millis(
            args.timeout_ms
                .or(facts.stream_timeout_ms)
                .unwrap_or(DEFAULT_TIMEOUT_MS),
        ),
        sleep,
    };
    let listener = tokio::net::TcpListener::bind(&args.listen)
        .await
        .map_err(|e| format!("cannot listen on {}: {e}", args.listen))?;
    let address = listener.local_addr().map_err(|e| e.to_string())?;
    let mut hosts = args.hosts;
    hosts.push(address.to_string());
    if address.ip().is_loopback() {
        hosts.push(format!("localhost:{}", address.port()));
    }
    let guard = Guard {
        token,
        hosts,
        origins: args.origins,
    };
    let app = Arc::new(App::new(facts, upstream, args.mode, guard, args.limits));
    let stop = shutdown_signal().map_err(|e| format!("cannot watch for signals: {e}"))?;
    println!("listening on http://{address}");
    serve(listener, app, stop).await;
    Ok(())
}

fn main() -> ExitCode {
    let outcome = parse_args(std::env::args().skip(1))
        .map_err(|e| format!("{e}\n{USAGE}"))
        .and_then(|args| {
            let workers = std::thread::available_parallelism().map_or(1, |n| n.get().min(4));
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(workers)
                .enable_all()
                .build()
                .map_err(|e| e.to_string())?
                .block_on(run(args))
        });
    match outcome {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
