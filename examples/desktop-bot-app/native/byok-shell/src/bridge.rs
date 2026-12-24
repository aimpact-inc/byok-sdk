//! NDJSON v2 bridge client framing, multiplexing, hello handshake, and graceful Host shutdown.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::command::ProcessExitLatch;

/// Host runtime state pushed spontaneously by the Host process over NDJSON.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum HostState {
    Starting {
        pid: u32,
    },
    Running {
        pid: u32,
        #[serde(rename = "activeWork")]
        active_work: u64,
    },
    Stopped {
        pid: u32,
        reason: String,
        #[serde(rename = "storeRefused")]
        store_refused: bool,
        #[serde(default, rename = "storeNotBound", skip_serializing_if = "std::ops::Not::not")]
        store_not_bound: bool,
    },
}

/// Bridge push events other than `state` that the Host may send (`src/bridge/protocol.ts` `HostBridgeEvent`). Each
/// arrives whole, as the Host's NDJSON object, at the `on_event` observer; any other event name is a framing failure.
pub const HOST_PUSH_EVENTS: &[&str] = &["watch.auth", "google.auth", "microsoft.auth", "feishu.auth", "dingtalk.auth", "notion.auth", "wechat.auth", "dingtalkRobot.auth", "wecomRobot.auth", "thread.prepared"];

/// One Host push decoded by the reader thread, delivered in order off the reader thread.
enum HostPush {
    State(HostState),
    Event(Value),
}

/// Buffered Host state and push-event stream returned by [`BridgeClient::connect_gated`].
///
/// Starting dispatch only after the caller installs the connected client ensures no subscriber
/// observes Host state transitions before RPC calls can reach the client.
pub(crate) struct HostPushDispatch {
    rx: mpsc::Receiver<HostPush>,
}

impl HostPushDispatch {
    pub(crate) fn start<F, E>(self, on_state: F, on_event: E)
    where
        F: Fn(HostState) + Send + Sync + 'static,
        E: Fn(Value) + Send + Sync + 'static,
    {
        let _ = thread::Builder::new()
            .name("byok-bridge-state-dispatch".to_owned())
            .spawn(move || {
                // Deliver state events off the reader thread so synchronous RPCs inside on_state never deadlock.
                while let Ok(push) = self.rx.recv() {
                    match push {
                        HostPush::State(state) => on_state(state),
                        HostPush::Event(event) => on_event(event),
                    }
                }
            });
    }
}

/// Supervisor view of Host state including restart backoff and permanent failure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum SupervisedHostState {
    Starting {
        pid: u32,
    },
    Running {
        pid: u32,
        #[serde(rename = "activeWork")]
        active_work: u64,
    },
    Stopped {
        pid: u32,
        reason: String,
        #[serde(rename = "storeRefused")]
        store_refused: bool,
        #[serde(rename = "storeNotBound", skip_serializing_if = "std::ops::Not::not")]
        store_not_bound: bool,
    },
    Restarting {
        #[serde(rename = "inMs")]
        in_ms: u64,
        reason: String,
    },
    Failed {
        reason: String,
    },
}

impl From<HostState> for SupervisedHostState {
    fn from(value: HostState) -> Self {
        match value {
            HostState::Starting { pid } => Self::Starting { pid },
            HostState::Running { pid, active_work } => Self::Running { pid, active_work },
            HostState::Stopped {
                pid,
                reason,
                store_refused,
                store_not_bound,
            } => Self::Stopped {
                pid,
                reason,
                store_refused,
                store_not_bound,
            },
        }
    }
}

/// Wire bridge error codes matching `src/bridge/protocol.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeErrorCode {
    BridgeVersionMismatch,
    HelloRequired,
    UnknownMethod,
    InvalidMessage,
    HostExited,
    InvalidParams,
    MethodFailed,
    UnauthorizedMethod,
    CallTimeout,
    Other(String),
}

impl BridgeErrorCode {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "bridge_version_mismatch" => Self::BridgeVersionMismatch,
            "hello_required" => Self::HelloRequired,
            "unknown_method" => Self::UnknownMethod,
            "invalid_message" => Self::InvalidMessage,
            "host_exited" => Self::HostExited,
            "invalid_params" => Self::InvalidParams,
            "method_failed" => Self::MethodFailed,
            "unauthorized_method" => Self::UnauthorizedMethod,
            "call_timeout" => Self::CallTimeout,
            other => Self::Other(other.to_owned()),
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            Self::BridgeVersionMismatch => "bridge_version_mismatch",
            Self::HelloRequired => "hello_required",
            Self::UnknownMethod => "unknown_method",
            Self::InvalidMessage => "invalid_message",
            Self::HostExited => "host_exited",
            Self::InvalidParams => "invalid_params",
            Self::MethodFailed => "method_failed",
            Self::UnauthorizedMethod => "unauthorized_method",
            Self::CallTimeout => "call_timeout",
            Self::Other(other) => other.as_str(),
        }
    }
}

/// Error returned for an individual bridge call or fatal wire framing failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeError {
    pub code: BridgeErrorCode,
    pub message: String,
}

impl BridgeError {
    pub fn new(code: BridgeErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for BridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for BridgeError {}

/// Failure returned when stopping the Host did not result in an acknowledged exit `0`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StopError(pub String);

impl fmt::Display for StopError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for StopError {}

const MAX_TIMED_OUT_IDS: usize = 1024;

struct PendingRequests {
    inflight: HashMap<u64, mpsc::Sender<Result<Value, BridgeError>>>,
    timed_out: HashSet<u64>,
    timed_out_order: VecDeque<u64>,
}

impl PendingRequests {
    fn new() -> Self {
        Self {
            inflight: HashMap::new(),
            timed_out: HashSet::new(),
            timed_out_order: VecDeque::new(),
        }
    }

    fn record_timed_out(&mut self, id: u64) {
        while self.timed_out_order.len() >= MAX_TIMED_OUT_IDS {
            if let Some(oldest) = self.timed_out_order.pop_front() {
                self.timed_out.remove(&oldest);
            }
        }
        if self.timed_out.insert(id) {
            self.timed_out_order.push_back(id);
        }
    }

    fn consume_timed_out(&mut self, id: u64) -> bool {
        if self.timed_out.remove(&id) {
            if let Some(pos) = self.timed_out_order.iter().position(|&x| x == id) {
                self.timed_out_order.remove(pos);
            }
            true
        } else {
            false
        }
    }
}

struct ClientState {
    stdin: Mutex<Option<ChildStdin>>,
    pending: Mutex<PendingRequests>,
    closed: Mutex<Option<BridgeError>>,
    shutdown_started: AtomicBool,
    latch: Arc<ProcessExitLatch>,
}

impl ClientState {
    fn fail_all(&self, error: BridgeError) {
        {
            let mut closed_guard = self.closed.lock().expect("closed lock poisoned");
            if closed_guard.is_none() {
                *closed_guard = Some(error.clone());
            }
        }
        let mut pending = self.pending.lock().expect("pending lock poisoned");
        for (_, tx) in pending.inflight.drain() {
            let _ = tx.send(Err(error.clone()));
        }
        pending.timed_out.clear();
        pending.timed_out_order.clear();
        drop(pending);
        let mut stdin = self.stdin.lock().expect("stdin lock poisoned");
        *stdin = None;
    }

    fn current_closed(&self) -> Option<BridgeError> {
        self.closed.lock().expect("closed lock poisoned").clone()
    }
}

/// Multiplexed NDJSON client speaking to one live Host child process.
pub struct BridgeClient {
    shared: Arc<ClientState>,
    next_id: AtomicU64,
}

impl BridgeClient {
    /// Connects to a freshly spawned Host child, performs `hello`, and rejects on version drift.
    pub fn connect<F>(
        child: Child,
        expected_bridge_version: u32,
        on_state: F,
    ) -> Result<Self, BridgeError>
    where
        F: Fn(HostState) + Send + Sync + 'static,
    {
        Self::connect_with_hello_timeout(child, expected_bridge_version, None, on_state)
    }

    /// Connects to a Host child with an optional `hello` handshake deadline.
    pub fn connect_with_hello_timeout<F>(
        child: Child,
        expected_bridge_version: u32,
        hello_timeout: Option<Duration>,
        on_state: F,
    ) -> Result<Self, BridgeError>
    where
        F: Fn(HostState) + Send + Sync + 'static,
    {
        let (client, dispatch) =
            Self::connect_gated(child, None, expected_bridge_version, hello_timeout)?;
        dispatch.start(on_state, |_| {});
        Ok(client)
    }

    pub(crate) fn connect_gated(
        mut child: Child,
        permit: Option<Arc<crate::process_gate::HostProcessPermit>>,
        expected_bridge_version: u32,
        hello_timeout: Option<Duration>,
    ) -> Result<(Self, HostPushDispatch), BridgeError> {
        let stdin = child.stdin.take().expect("Host child stdin is piped");
        let stdout = child.stdout.take().expect("Host child stdout is piped");
        let latch = ProcessExitLatch::spawn(child, permit);

        let shared = Arc::new(ClientState {
            stdin: Mutex::new(Some(stdin)),
            pending: Mutex::new(PendingRequests::new()),
            closed: Mutex::new(None),
            shutdown_started: AtomicBool::new(false),
            latch: Arc::clone(&latch),
        });

        let (state_tx, state_rx) = mpsc::channel::<HostPush>();

        // Reader thread decodes NDJSON lines until EOF or framing failure.
        let reader_shared = Arc::clone(&shared);
        let _ = thread::Builder::new()
            .name("byok-bridge-reader".to_owned())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => {
                            drop(state_tx);
                            let exit_code = reader_shared
                                .latch
                                .wait_timeout(Duration::from_secs(2))
                                .flatten();
                            reader_shared.fail_all(BridgeError::new(
                                BridgeErrorCode::HostExited,
                                format!("Host closed stdout (exit code {exit_code:?})"),
                            ));
                            break;
                        }
                        Ok(_) => {
                            let trimmed = line.trim();
                            if trimmed.is_empty() {
                                continue;
                            }
                            if let Err(err) = handle_host_line(trimmed, &reader_shared, &state_tx) {
                                drop(state_tx);
                                reader_shared.fail_all(err);
                                reader_shared
                                    .latch
                                    .force_kill_and_reap(Duration::from_secs(2));
                                break;
                            }
                        }
                        Err(err) => {
                            drop(state_tx);
                            reader_shared.fail_all(BridgeError::new(
                                BridgeErrorCode::HostExited,
                                format!("Host stdout read failed: {err}"),
                            ));
                            reader_shared
                                .latch
                                .force_kill_and_reap(Duration::from_secs(2));
                            break;
                        }
                    }
                }
            });

        let client = Self {
            shared,
            next_id: AtomicU64::new(1),
        };

        let hello_res = client.call_raw_timeout(
            "hello",
            serde_json::json!({ "bridgeVersion": expected_bridge_version }),
            hello_timeout,
        );
        match hello_res {
            Ok(value) => {
                let actual = value
                    .get("bridgeVersion")
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok());
                if actual != Some(expected_bridge_version) {
                    client.kill();
                    return Err(BridgeError::new(
                        BridgeErrorCode::BridgeVersionMismatch,
                        format!(
                            "Host bridge version {actual:?} differs from shell version {expected_bridge_version}"
                        ),
                    ));
                }
                Ok((client, HostPushDispatch { rx: state_rx }))
            }
            Err(err) => {
                client.kill();
                Err(err)
            }
        }
    }

    /// Sends one NDJSON request and blocks until its response id returns or the pipe fails.
    pub fn call_raw(&self, method: &str, params: Value) -> Result<Value, BridgeError> {
        self.call_raw_timeout(method, params, None)
    }

    pub(crate) fn call_raw_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, BridgeError> {
        if let Some(closed) = self.shared.current_closed() {
            return Err(closed);
        }

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        {
            let mut pending = self.shared.pending.lock().expect("pending lock poisoned");
            if let Some(closed) = self.shared.current_closed() {
                return Err(closed);
            }
            pending.inflight.insert(id, tx);
        }

        let wire = if params.is_null() {
            serde_json::json!({ "id": id, "method": method })
        } else {
            serde_json::json!({ "id": id, "method": method, "params": params })
        };
        let encoded = match serde_json::to_string(&wire) {
            Ok(s) => format!("{s}\n"),
            Err(err) => {
                self.shared
                    .pending
                    .lock()
                    .expect("pending lock poisoned")
                    .inflight
                    .remove(&id);
                return Err(BridgeError::new(BridgeErrorCode::InvalidParams, err.to_string()));
            }
        };

        let write_result = {
            let mut guard = self.shared.stdin.lock().expect("stdin lock poisoned");
            match guard.as_mut() {
                Some(stdin) => stdin
                    .write_all(encoded.as_bytes())
                    .and_then(|_| stdin.flush()),
                None => Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "Host stdin is closed",
                )),
            }
        };

        if let Err(err) = write_result {
            self.shared
                .pending
                .lock()
                .expect("pending lock poisoned")
                .inflight
                .remove(&id);
            let failure = BridgeError::new(
                BridgeErrorCode::HostExited,
                format!("Host pipe failed: {err}"),
            );
            self.shared.fail_all(failure.clone());
            return Err(failure);
        }

        match timeout {
            Some(limit) => match rx.recv_timeout(limit) {
                Ok(res) => res,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let mut pending = self.shared.pending.lock().expect("pending lock poisoned");
                    if pending.inflight.remove(&id).is_some() {
                        pending.record_timed_out(id);
                    }
                    Err(BridgeError::new(
                        BridgeErrorCode::CallTimeout,
                        format!("Bridge call `{method}` timed out after {} ms", limit.as_millis()),
                    ))
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    self.shared
                        .pending
                        .lock()
                        .expect("pending lock poisoned")
                        .inflight
                        .remove(&id);
                    Err(BridgeError::new(
                        BridgeErrorCode::HostExited,
                        "Bridge response channel closed",
                    ))
                }
            },
            None => rx.recv().unwrap_or_else(|_| {
                Err(BridgeError::new(
                    BridgeErrorCode::HostExited,
                    "Bridge response channel closed",
                ))
            }),
        }
    }

    /// Returns whether the child has already exited and its OS exit code if known.
    pub fn exit_code(&self) -> Option<Option<i32>> {
        self.shared.latch.exit_code_if_finished()
    }

    /// Waits up to `timeout` for the child to exit.
    pub fn wait_exit(&self, timeout: Duration) -> Option<Option<i32>> {
        self.shared.latch.wait_timeout(timeout)
    }

    /// Requests an acknowledged `shutdown` RPC (`result: null`) and requires exit `0` within `grace`.
    pub fn shutdown_and_wait(&self, grace: Duration) -> Result<(), StopError> {
        let deadline = Instant::now() + grace;
        self.shared.shutdown_started.store(true, Ordering::Release);

        match self.call_raw_timeout("shutdown", Value::Null, Some(grace)) {
            Ok(Value::Null) => {}
            Ok(other) => {
                self.shared.latch.terminate_gracefully(Duration::from_secs(2));
                return Err(StopError(format!(
                    "Host shutdown RPC returned non-null result: {other}"
                )));
            }
            Err(err) => {
                self.shared.latch.terminate_gracefully(Duration::from_secs(2));
                return Err(StopError(format!("Host shutdown RPC failed: {err}")));
            }
        }

        let remaining = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or(Duration::ZERO);
        match self.shared.latch.wait_timeout(remaining) {
            Some(Some(0)) => Ok(()),
            Some(code) => {
                Err(StopError(format!("Host exited with code {code:?} after shutdown")))
            }
            None => {
                self.shared.latch.terminate_gracefully(Duration::from_secs(2));
                Err(StopError(format!(
                    "Host did not shut down within {} ms",
                    grace.as_millis()
                )))
            }
        }
    }

    /// Forcefully terminates the child process.
    pub fn kill(&self) {
        self.shared.latch.force_kill_and_reap(Duration::from_secs(2));
        self.shared.fail_all(BridgeError::new(
            BridgeErrorCode::HostExited,
            "Host killed by shell",
        ));
    }
}

impl Drop for BridgeClient {
    fn drop(&mut self) {
        // Close Host stdin immediately so dropping a direct client triggers EOF shutdown even while the reader holds Arc<ClientState>.
        let _ = self.shared.stdin.lock().expect("stdin lock poisoned").take();
    }
}

fn handle_host_line(
    line: &str,
    shared: &Arc<ClientState>,
    state_tx: &mpsc::Sender<HostPush>,
) -> Result<(), BridgeError> {
    let value: Value = serde_json::from_str(line)
        .map_err(|_| BridgeError::new(BridgeErrorCode::InvalidMessage, "Bridge line is not JSON"))?;
    let obj = value
        .as_object()
        .ok_or_else(|| BridgeError::new(BridgeErrorCode::InvalidMessage, "Bridge line is not an object"))?;

    if let Some(event) = obj.get("event") {
        if let Some(name) = event.as_str().filter(|name| HOST_PUSH_EVENTS.contains(name)) {
            let payload_ok = match name {
                "watch.auth" | "google.auth" | "microsoft.auth" => obj
                    .get("auth")
                    .and_then(Value::as_object)
                    .is_some_and(|auth| auth.get("state").is_some_and(Value::is_string)),
                "feishu.auth" | "dingtalk.auth" => obj
                    .get("auth")
                    .and_then(Value::as_object)
                    .is_some_and(|auth| auth.get("state").is_some_and(Value::is_string)
                        && auth.get("step").is_some_and(Value::is_string)),
                "notion.auth" => obj
                    .get("auth")
                    .and_then(Value::as_object)
                    .is_some_and(|auth| match auth.get("state").and_then(Value::as_str) {
                        Some("starting" | "succeeded" | "cancelled") => true,
                        Some("challenge") => auth.get("authorizationUrl").is_some_and(Value::is_string),
                        Some("failed") => auth.get("code").is_some_and(Value::is_string)
                            && auth.get("message").is_some_and(Value::is_string),
                        _ => false,
                    }),
                "wechat.auth" => obj
                    .get("auth")
                    .and_then(Value::as_object)
                    .is_some_and(|auth| match auth.get("state").and_then(Value::as_str) {
                        Some("scanned" | "succeeded") => true,
                        Some("challenge") => auth.get("qrUrl").is_some_and(Value::is_string),
                        Some("failed") => auth.get("code").is_some_and(Value::is_string),
                        _ => false,
                    }),
                "dingtalkRobot.auth" => obj
                    .get("auth")
                    .and_then(Value::as_object)
                    .is_some_and(|auth| match auth.get("state").and_then(Value::as_str) {
                        Some("starting" | "verifying" | "waiting_hello" | "needs_admin" | "succeeded" | "cancelled") => true,
                        Some("challenge") => auth.get("verificationUrl").is_some_and(Value::is_string),
                        Some("failed") => auth.get("code").is_some_and(Value::is_string),
                        _ => false,
                    }),
                "wecomRobot.auth" => obj
                    .get("auth")
                    .and_then(Value::as_object)
                    .is_some_and(|auth| match auth.get("state").and_then(Value::as_str) {
                        Some("starting" | "verifying" | "waiting_hello" | "needs_admin" | "used_elsewhere" | "succeeded" | "cancelled") => true,
                        Some("challenge") => auth.get("qrUrl").is_some_and(Value::is_string)
                            && auth.get("pageUrl").is_some_and(Value::is_string),
                        Some("failed") => auth.get("code").is_some_and(Value::is_string),
                        _ => false,
                    }),
                "thread.prepared" => ["botId", "threadId", "text"]
                    .iter()
                    .all(|key| obj.get(*key).is_some_and(Value::is_string))
                    && obj.get("sent").is_some_and(Value::is_boolean),
                _ => false,
            };
            if !payload_ok {
                return Err(BridgeError::new(
                    BridgeErrorCode::InvalidMessage,
                    format!("Invalid Host {name} event"),
                ));
            }
            let _ = state_tx.send(HostPush::Event(value.clone()));
            return Ok(());
        }
        if event.as_str() != Some("state") {
            return Err(BridgeError::new(
                BridgeErrorCode::InvalidMessage,
                "Bridge event is not a Host state",
            ));
        }
        let state_val = obj
            .get("state")
            .ok_or_else(|| BridgeError::new(BridgeErrorCode::InvalidMessage, "Missing state payload"))?;
        let state: HostState = serde_json::from_value(state_val.clone()).map_err(|err| {
            BridgeError::new(
                BridgeErrorCode::InvalidMessage,
                format!("Invalid Host state event: {err}"),
            )
        })?;
        let _ = state_tx.send(HostPush::State(state));
        return Ok(());
    }

    let id = obj
        .get("id")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            BridgeError::new(
                BridgeErrorCode::InvalidMessage,
                "Bridge message has no integer id",
            )
        })?;

    if id == 0 {
        let detail = obj
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("Host reported fatal bridge frame error (id 0)");
        let code = obj
            .get("error")
            .and_then(|e| e.get("code"))
            .and_then(Value::as_str)
            .map(BridgeErrorCode::parse)
            .unwrap_or(BridgeErrorCode::InvalidMessage);
        return Err(BridgeError::new(code, detail));
    }

    let has_result = obj.contains_key("result");
    let has_error = obj.contains_key("error");
    if has_result == has_error {
        return Err(BridgeError::new(
            BridgeErrorCode::InvalidMessage,
            "Bridge reply must carry exactly one of `result` or `error`",
        ));
    }

    let parsed_reply = if has_error {
        let err_obj = obj
            .get("error")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                BridgeError::new(
                    BridgeErrorCode::InvalidMessage,
                    "Bridge error reply must be an object",
                )
            })?;
        let code = err_obj
            .get("code")
            .and_then(Value::as_str)
            .map(BridgeErrorCode::parse)
            .ok_or_else(|| {
                BridgeError::new(
                    BridgeErrorCode::InvalidMessage,
                    "Bridge error reply missing code",
                )
            })?;
        let message = match err_obj.get("message") {
            Some(val) => val
                .as_str()
                .ok_or_else(|| {
                    BridgeError::new(
                        BridgeErrorCode::InvalidMessage,
                        "Bridge error reply message must be a string",
                    )
                })?
                .to_owned(),
            None => "Bridge error".to_owned(),
        };
        Err(BridgeError::new(code, message))
    } else {
        Ok(obj.get("result").cloned().expect("checked has_result"))
    };

    enum DispatchTarget {
        Inflight(mpsc::Sender<Result<Value, BridgeError>>),
        TimedOutLateReply,
        Unknown,
    }

    let target = {
        let mut pending = shared.pending.lock().expect("pending lock poisoned");
        if let Some(sender) = pending.inflight.remove(&id) {
            DispatchTarget::Inflight(sender)
        } else if pending.consume_timed_out(id) {
            DispatchTarget::TimedOutLateReply
        } else {
            DispatchTarget::Unknown
        }
    };

    match target {
        DispatchTarget::Inflight(sender) => {
            let _ = sender.send(parsed_reply);
            Ok(())
        }
        DispatchTarget::TimedOutLateReply => Ok(()),
        DispatchTarget::Unknown => Err(BridgeError::new(
            BridgeErrorCode::InvalidMessage,
            format!("Bridge reply {id} has no matching request"),
        )),
    }
}
