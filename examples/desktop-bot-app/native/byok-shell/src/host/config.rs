//! Configuration and callback types for [`HostSupervisor`](super::HostSupervisor).

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::bridge::SupervisedHostState;
use crate::command::HostCommandSpec;
use crate::contract::BridgeContract;
use crate::maintenance::MaintenanceLock;
use crate::power::{
    DEFAULT_KEEP_AWAKE_REASON, DEFAULT_KEEP_AWAKE_WHO, KeepAwakeBackend, PowerError,
    SystemKeepAwakeBackend,
};

pub(super) type StateCallback = Arc<dyn Fn(SupervisedHostState) + Send + Sync>;
pub(super) type PowerErrorCallback = Arc<dyn Fn(PowerError) + Send + Sync>;
pub(super) type HostEventCallback = Arc<dyn Fn(Value) + Send + Sync>;

/// Configuration for [`HostSupervisor`](super::HostSupervisor).
#[derive(Clone)]
pub struct HostSupervisorConfig {
    pub command: HostCommandSpec,
    pub contract: BridgeContract,
    pub initial_backoff: Duration,
    pub max_backoff: Duration,
    pub backoff_reset: Duration,
    /// How long a new Host may take to answer `hello` before it is ended and started again.
    pub start_timeout: Duration,
    pub shutdown_grace: Duration,
    pub hint_window: Duration,
    pub(super) power_backend: Arc<dyn KeepAwakeBackend>,
    pub(super) on_power_error: PowerErrorCallback,
    pub(super) on_host_event: HostEventCallback,
    pub(super) keep_awake_who: String,
    pub(super) keep_awake_reason: String,
    pub(super) maintenance: Option<MaintenanceLock>,
}

impl fmt::Debug for HostSupervisorConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HostSupervisorConfig")
            .field("command", &self.command)
            .field("contract", &self.contract)
            .field("initial_backoff", &self.initial_backoff)
            .field("max_backoff", &self.max_backoff)
            .field("backoff_reset", &self.backoff_reset)
            .field("start_timeout", &self.start_timeout)
            .field("shutdown_grace", &self.shutdown_grace)
            .field("hint_window", &self.hint_window)
            .field("power_backend", &"<power_backend>")
            .field("on_power_error", &"<on_power_error>")
            .field("on_host_event", &"<on_host_event>")
            .field("keep_awake_who", &self.keep_awake_who)
            .field("keep_awake_reason", &self.keep_awake_reason)
            .field("maintenance_bound", &self.maintenance.is_some())
            .finish()
    }
}

impl HostSupervisorConfig {
    /// Standard production timings (`1s..30s`, `60s` reset, `60s` start timeout, `10s` shutdown grace, `50ms` hint window).
    pub fn new(command: HostCommandSpec, contract: BridgeContract) -> Self {
        Self {
            command,
            contract,
            initial_backoff: Duration::from_secs(1),
            max_backoff: Duration::from_secs(30),
            backoff_reset: Duration::from_secs(60),
            start_timeout: Duration::from_secs(60),
            shutdown_grace: Duration::from_secs(10),
            hint_window: Duration::from_millis(50),
            power_backend: Arc::new(SystemKeepAwakeBackend),
            on_power_error: Arc::new(|_| {}),
            on_host_event: Arc::new(|_| {}),
            keep_awake_who: DEFAULT_KEEP_AWAKE_WHO.to_owned(),
            keep_awake_reason: DEFAULT_KEEP_AWAKE_REASON.to_owned(),
            maintenance: None,
        }
    }

    /// Binds a [`MaintenanceLock`] so every Host launch decision synchronizes with recorded quit,
    /// maintenance, and handover state before spawning a replacement child.
    pub fn with_maintenance_lock(mut self, maintenance: MaintenanceLock) -> Self {
        self.maintenance = Some(maintenance);
        self
    }

    /// Overrides the sleep-inhibition backend (defaults to [`SystemKeepAwakeBackend`]).
    pub fn with_power_backend(mut self, backend: Arc<dyn KeepAwakeBackend>) -> Self {
        self.power_backend = backend;
        self
    }

    /// Registers an error observer invoked off-lock when acquiring OS sleep inhibition fails.
    pub fn with_on_power_error<F>(mut self, on_error: F) -> Self
    where
        F: Fn(PowerError) + Send + Sync + 'static,
    {
        self.on_power_error = Arc::new(on_error);
        self
    }

    /// Registers the observer of the Host's push events other than `state` (`bridge::HOST_PUSH_EVENTS`, such as
    /// `watch.auth`, `feishu.auth`, `dingtalk.auth`): each arrives as the Host's whole NDJSON object, in order, off the bridge reader thread.
    pub fn with_on_host_event<F>(mut self, on_event: F) -> Self
    where
        F: Fn(Value) + Send + Sync + 'static,
    {
        self.on_host_event = Arc::new(on_event);
        self
    }

    /// Overrides the `who` and `reason` strings passed to the sleep-inhibition backend.
    pub fn with_keep_awake_identity(
        mut self,
        who: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        self.keep_awake_who = who.into();
        self.keep_awake_reason = reason.into();
        self
    }
}
