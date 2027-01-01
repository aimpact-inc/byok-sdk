//! Host child process supervisor, exponential backoff, clean stop authority, and 50 ms hint coalescing.

mod coalescer;
mod config;
mod keep_awake;
#[cfg(test)]
mod tests;
mod worker;

#[cfg(test)]
use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::bridge::{
    BridgeClient, BridgeError, BridgeErrorCode, HostState, StopError, SupervisedHostState,
};
use crate::command::HostCommandSpec;
use crate::contract::BridgeContract;
use crate::maintenance::{HandoverState, MaintenanceBusyError, MaintenanceGuard, MaintenanceLock};
use crate::power::PowerError;

pub use coalescer::StateHintCoalescer;
pub use config::HostSupervisorConfig;

use config::StateCallback;
use keep_awake::KeepAwakeController;
use worker::supervisor_loop;

#[cfg(test)]
type SpawnHook = Arc<dyn Fn(&HostCommandSpec) -> std::io::Result<Child> + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
enum StopAuthority {
    NeverStarted,
    Running,
    CleanExit,
    Unclean(String),
}

struct SupervisorState {
    run_seq: u64,
    active_run: bool,
    paused: bool,
    stopping: bool,
    destroyed: bool,
    connecting: bool,
    client: Option<Arc<BridgeClient>>,
    last_state: Option<SupervisedHostState>,
    stop_authority: StopAuthority,
    attempt: u32,
    maintenance: Option<MaintenanceLock>,
    recover_while_busy: bool,
    install_corrupted: bool,
}

impl SupervisorState {
    fn accepts_host_state(&self, run_id: u64) -> bool {
        self.run_seq == run_id
            && self.active_run
            && self.client.is_some()
            && !self.stopping
            && !self.destroyed
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum HandoverRecovery {
    Running,
    Quitting,
    Failed,
}

struct SupervisorInner {
    config: HostSupervisorConfig,
    state: Mutex<SupervisorState>,
    cv: Condvar,
    on_state: StateCallback,
    coalescer: StateHintCoalescer,
    power: KeepAwakeController,
    #[cfg(test)]
    before_finish_restart: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    before_launch_reserve: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    in_launch_spawn: Mutex<Option<SpawnHook>>,
    #[cfg(test)]
    before_connect_hello: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    before_install_client: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl SupervisorInner {
    fn publish_host_state(&self, run_id: u64, host_state: HostState) {
        let next: SupervisedHostState = host_state.into();
        let run_active = self
            .state
            .lock()
            .expect("supervisor lock poisoned")
            .accepts_host_state(run_id);
        if !run_active {
            return;
        }
        let want_busy = matches!(
            next,
            SupervisedHostState::Running { active_work, .. } if active_work > 0
        );
        self.power.sync_for_run(run_id, want_busy);
        {
            let mut guard = self.state.lock().expect("supervisor lock poisoned");
            if !guard.accepts_host_state(run_id) {
                return;
            }
            guard.last_state = Some(next.clone());
            self.cv.notify_all();
        }
        (self.on_state)(next);
        self.coalescer.trigger();
    }

    fn publish_state(&self, next: SupervisedHostState) {
        {
            let mut guard = self.state.lock().expect("supervisor lock poisoned");
            guard.last_state = Some(next.clone());
        }
        (self.on_state)(next);
        self.coalescer.trigger();
    }
}

/// UI-agnostic supervisor managing the Node/SEA Host child over NDJSON v2.
pub struct HostSupervisor {
    inner: Arc<SupervisorInner>,
    worker: Option<JoinHandle<()>>,
}

impl HostSupervisor {
    /// Creates a supervisor; call [`HostSupervisor::start`] to launch the Host child.
    pub fn new<S, H>(config: HostSupervisorConfig, on_state: S, on_hint: H) -> Self
    where
        S: Fn(SupervisedHostState) + Send + Sync + 'static,
        H: Fn() + Send + Sync + 'static,
    {
        let hint_window = config.hint_window;
        let power = KeepAwakeController::new(
            Arc::clone(&config.power_backend),
            Arc::clone(&config.on_power_error),
            config.keep_awake_who.clone(),
            config.keep_awake_reason.clone(),
        );
        let maintenance = config.maintenance.clone();
        let inner = Arc::new(SupervisorInner {
            config,
            state: Mutex::new(SupervisorState {
                run_seq: 0,
                active_run: false,
                paused: true,
                stopping: false,
                destroyed: false,
                connecting: false,
                client: None,
                last_state: None,
                stop_authority: StopAuthority::NeverStarted,
                attempt: 0,
                maintenance,
                recover_while_busy: false,
                install_corrupted: false,
            }),
            cv: Condvar::new(),
            on_state: Arc::new(on_state),
            coalescer: StateHintCoalescer::new(hint_window, on_hint),
            power,
            #[cfg(test)]
            before_finish_restart: Mutex::new(None),
            #[cfg(test)]
            before_launch_reserve: Mutex::new(None),
            #[cfg(test)]
            in_launch_spawn: Mutex::new(None),
            #[cfg(test)]
            before_connect_hello: Mutex::new(None),
            #[cfg(test)]
            before_install_client: Mutex::new(None),
        });

        let loop_inner = Arc::clone(&inner);
        let worker = thread::Builder::new()
            .name("byok-host-supervisor".to_owned())
            .spawn(move || supervisor_loop(loop_inner))
            .expect("spawn host supervisor thread");

        Self {
            inner,
            worker: Some(worker),
        }
    }

    /// Returns the embedded bridge contract governing allowlisted calls.
    pub fn contract(&self) -> &BridgeContract {
        &self.inner.config.contract
    }

    /// Returns the Host spawn specification (used by recovery/custody callers reusing the same Host executable).
    pub fn command_spec(&self) -> &HostCommandSpec {
        &self.inner.config.command
    }

    /// Starts Host supervision if not already started, respecting any bound [`MaintenanceLock`].
    pub fn start(&self) {
        let maintenance = {
            let mut guard = self.inner.state.lock().expect("supervisor lock poisoned");
            if guard.install_corrupted {
                return;
            }
            if let Some(lock) = guard.maintenance.clone() {
                lock
            } else {
                guard.stopping = false;
                guard.paused = false;
                self.inner.cv.notify_all();
                return;
            }
        };
        maintenance.with_launch_state(|gate| {
            let mut guard = self.inner.state.lock().expect("supervisor lock poisoned");
            if guard.destroyed || guard.install_corrupted {
                return;
            }
            if gate.quitting || gate.handover != HandoverState::None {
                guard.paused = true;
                guard.stopping = true;
                self.inner.cv.notify_all();
                return;
            }
            guard.stopping = false;
            guard.paused = false;
            self.inner.cv.notify_all();
        });
    }

    /// Restarts supervision under a single [`MaintenanceLock::try_begin`] acquisition so no Host
    /// can start while recovery, handover, custody, or app quit holds the maintenance lock.
    pub fn restart(&self, maintenance: &MaintenanceLock) -> Result<(), MaintenanceBusyError> {
        let maintenance_guard = maintenance.try_begin()?;
        let (existing_client, mut release_epoch) = {
            let mut guard = self.inner.state.lock().expect("supervisor lock poisoned");
            if guard.install_corrupted {
                return Err(MaintenanceBusyError);
            }
            guard.stopping = true;
            guard.paused = true;
            self.inner.cv.notify_all();
            (guard.client.take(), guard.run_seq)
        };
        let shutdown_res = existing_client
            .map(|client| client.shutdown_and_wait(self.inner.config.shutdown_grace));
        let settle_deadline = Instant::now() + self.inner.config.shutdown_grace;
        {
            let mut guard = self.inner.state.lock().expect("supervisor lock poisoned");
            while guard.active_run && !guard.destroyed {
                let Some(remaining) = settle_deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                let (next, _) = self
                    .inner
                    .cv
                    .wait_timeout(guard, remaining)
                    .expect("supervisor lock poisoned");
                guard = next;
            }
            if let Some(res) = shutdown_res {
                guard.stop_authority = match res {
                    Ok(()) => StopAuthority::CleanExit,
                    Err(err) => StopAuthority::Unclean(err.0),
                };
            }
            release_epoch = release_epoch.max(guard.run_seq);
        }
        self.inner.power.release_through(release_epoch);
        #[cfg(test)]
        {
            let hook = self
                .inner
                .before_finish_restart
                .lock()
                .expect("test hook lock poisoned")
                .clone();
            if let Some(hook) = hook {
                hook();
            }
        }
        // Canonical lock order (`MaintenanceLock` -> `HostSupervisor`): check `!quitting`,
        // bind the maintenance lock for worker launch-time checks, unpause supervision, and
        // release `busy` in one critical section so a recorded quit always vetoes the launch.
        maintenance_guard.finish_if_not_quitting(|| {
            let mut guard = self.inner.state.lock().expect("supervisor lock poisoned");
            guard.maintenance = Some(maintenance.clone());
            if guard.destroyed {
                return;
            }
            guard.attempt = 0;
            guard.stopping = false;
            guard.paused = false;
            self.inner.cv.notify_all();
        })
    }

    /// Checks install state and admission for Host-backed work. The spawn path
    /// retains its own permit until the child has exited.
    pub fn check_install(&self) -> Result<(), crate::update::UpdateFailure> {
        let state = self.inner.state.lock().expect("supervisor lock poisoned");
        if state.install_corrupted {
            return Err(crate::update::UpdateFailure::new(
                "update_install_corrupted",
                "The application directory needs repair",
            ));
        }
        drop(state);
        if let Some(gate) = self.command_spec().process_gate() {
            gate.try_shared()?;
        }
        Ok(())
    }

    pub(crate) fn mark_install_corrupted(&self) {
        let mut state = self.inner.state.lock().expect("supervisor lock poisoned");
        state.install_corrupted = true;
    }

    // The handover owns `guard` until the replacement child has completed both hello and
    // its Running push. A failed stop may still be draining the prior child.
    pub(crate) fn recover_during_handover(&self, guard: &MaintenanceGuard) -> HandoverRecovery {
        let maintenance = guard.lock();
        let quitting = Arc::new(AtomicBool::new(false));
        let quit_signal = Arc::clone(&quitting);
        let inner = Arc::downgrade(&self.inner);
        let _subscription = maintenance.listen_for_quit(move || {
            if let Some(inner) = inner.upgrade() {
                let _state = inner.state.lock().expect("supervisor lock poisoned");
                quit_signal.store(true, Ordering::Release);
                inner.cv.notify_all();
            }
        });
        let mut state = self.inner.state.lock().expect("supervisor lock poisoned");
        let grace = self.inner.config.shutdown_grace;
        state = self
            .inner
            .cv
            .wait_timeout_while(state, grace, |state| {
                state.active_run && !quitting.load(Ordering::Acquire)
            })
            .expect("supervisor lock poisoned")
            .0;
        if quitting.load(Ordering::Acquire) {
            return HandoverRecovery::Quitting;
        }
        if state.active_run || state.destroyed {
            return HandoverRecovery::Failed;
        }
        let previous_run = state.run_seq;
        state.maintenance = Some(maintenance);
        state.last_state = None;
        state.attempt = 0;
        state.stopping = false;
        state.paused = false;
        state.recover_while_busy = true;
        self.inner.cv.notify_all();
        let running = |state: &SupervisorState| {
            state.run_seq > previous_run
                && state.client.is_some()
                && matches!(state.last_state, Some(SupervisedHostState::Running { .. }))
        };
        state = self
            .inner
            .cv
            .wait_timeout_while(state, self.inner.config.start_timeout, |state| {
                let replacement_exited = state.run_seq > previous_run && !state.active_run;
                !quitting.load(Ordering::Acquire)
                    && !state.destroyed
                    && !replacement_exited
                    && !running(state)
            })
            .expect("supervisor lock poisoned")
            .0;
        let result = if quitting.load(Ordering::Acquire) {
            HandoverRecovery::Quitting
        } else if running(&state) {
            HandoverRecovery::Running
        } else {
            HandoverRecovery::Failed
        };
        state.recover_while_busy = false;
        if result != HandoverRecovery::Running {
            state.stopping = true;
            state.paused = true;
            self.inner.cv.notify_all();
        }
        result
    }

    /// Returns the most recently observed Host state.
    pub fn last_state(&self) -> Option<SupervisedHostState> {
        self.inner
            .state
            .lock()
            .expect("supervisor lock poisoned")
            .last_state
            .clone()
    }

    /// Whether the computer stays awake while the Host works; on from the start, and a change takes effect at once. Turning
    /// it on while the Host works asks the OS, which can block.
    pub fn set_keep_awake(&self, enabled: bool) {
        self.inner.power.set_enabled(enabled);
    }

    /// Returns the most recent OS sleep-inhibition acquire failure recorded while active, if any.
    pub fn last_power_error(&self) -> Option<PowerError> {
        self.inner.power.last_error()
    }

    /// Forwards one renderer-allowlisted method (`status` or domain Host method) to the running Host.
    ///
    /// Note: caller/router checks `contract.allows_renderer_method` before choosing local vs Host forwarding.
    pub fn call_renderer_forwarded(&self, method: &str, params: Value) -> Result<Value, BridgeError> {
        if !self
            .inner
            .config
            .contract
            .allows_renderer_forwarded_host_method(method)
        {
            return Err(BridgeError::new(
                BridgeErrorCode::UnauthorizedMethod,
                format!("Method `{method}` is not an allowed renderer-to-Host call"),
            ));
        }
        self.call_active_client(method, params, None)
    }

    /// Calls a shell-only Host method (e.g., `keys.profilesChanged`) permitted by `shellToHostMethods`.
    pub fn call_shell_to_host(&self, method: &str, params: Value) -> Result<Value, BridgeError> {
        if !self.inner.config.contract.allows_shell_to_host_method(method) {
            return Err(BridgeError::new(
                BridgeErrorCode::UnauthorizedMethod,
                format!("Method `{method}` is not an allowed shell-to-Host call"),
            ));
        }
        self.call_active_client(method, params, None)
    }

    /// Calls a shell-only Host method with an explicit RPC timeout (`catalog_refresh_timeout`).
    pub fn call_shell_to_host_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, BridgeError> {
        if !self.inner.config.contract.allows_shell_to_host_method(method) {
            return Err(BridgeError::new(
                BridgeErrorCode::UnauthorizedMethod,
                format!("Method `{method}` is not an allowed shell-to-Host call"),
            ));
        }
        self.call_active_client(method, params, Some(timeout))
    }

    fn call_active_client(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, BridgeError> {
        let client = {
            let guard = self.inner.state.lock().expect("supervisor lock poisoned");
            guard.client.clone()
        };
        let Some(client) = client else {
            return Err(BridgeError::new(
                BridgeErrorCode::HostExited,
                "No Host is running",
            ));
        };
        client.call_raw_timeout(method, params, timeout)
    }

    /// Stops the Host cleanly (`shutdown` RPC + exit `0`). Fails closed if stop fails OR if no clean exit occurred.
    pub fn stop(&self) -> Result<(), StopError> {
        let shutdown_grace = self.inner.config.shutdown_grace;
        let deadline = Instant::now() + shutdown_grace;

        let (client, mut release_epoch) = {
            let mut guard = self.inner.state.lock().expect("supervisor lock poisoned");
            guard.stopping = true;
            guard.paused = true;
            self.inner.cv.notify_all();

            while guard.connecting {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    let msg = "Host never finished hello before shutdown grace elapsed".to_owned();
                    guard.stop_authority = StopAuthority::Unclean(msg.clone());
                    let release_epoch = guard.run_seq;
                    drop(guard);
                    self.inner.power.release_through(release_epoch);
                    return Err(StopError(msg));
                };
                let (next, _) = self
                    .inner
                    .cv
                    .wait_timeout(guard, remaining)
                    .expect("supervisor lock poisoned");
                guard = next;
            }

            if let Some(client) = guard.client.take() {
                (client, guard.run_seq)
            } else {
                // Wait briefly if supervisor loop is settling exit authority.
                while guard.active_run {
                    let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                        break;
                    };
                    let (next, _) = self
                        .inner
                        .cv
                        .wait_timeout(guard, remaining)
                        .expect("supervisor lock poisoned");
                    guard = next;
                }
                let release_epoch = guard.run_seq;
                let res = match &guard.stop_authority {
                    StopAuthority::NeverStarted | StopAuthority::CleanExit => Ok(()),
                    StopAuthority::Unclean(reason) => Err(StopError(reason.clone())),
                    StopAuthority::Running => {
                        let msg = "Host process exited without clean stop confirmation".to_owned();
                        guard.stop_authority = StopAuthority::Unclean(msg.clone());
                        Err(StopError(msg))
                    }
                };
                drop(guard);
                self.inner.power.release_through(release_epoch);
                return res;
            }
        };

        let remaining = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or(Duration::ZERO);
        let res = client.shutdown_and_wait(remaining);
        let res = {
            let mut guard = self.inner.state.lock().expect("supervisor lock poisoned");
            while guard.active_run {
                let (next, _) = self
                    .inner
                    .cv
                    .wait_timeout(guard, Duration::from_millis(200))
                    .expect("supervisor lock poisoned");
                guard = next;
            }
            release_epoch = release_epoch.max(guard.run_seq);
            match &res {
                Ok(()) => {
                    guard.stop_authority = StopAuthority::CleanExit;
                    self.inner.cv.notify_all();
                }
                Err(err) => {
                    guard.stop_authority = StopAuthority::Unclean(err.0.clone());
                    self.inner.cv.notify_all();
                }
            }
            res
        };
        self.inner.power.release_through(release_epoch);
        res
    }
}

impl Drop for HostSupervisor {
    fn drop(&mut self) {
        let (client, release_epoch) = {
            let mut guard = self.inner.state.lock().expect("supervisor lock poisoned");
            guard.destroyed = true;
            guard.stopping = true;
            guard.paused = true;
            self.inner.cv.notify_all();
            (guard.client.take(), guard.run_seq)
        };
        if let Some(client) = client {
            let _ = client.shutdown_and_wait(Duration::from_millis(500));
        }
        self.inner.power.release_through(release_epoch);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        let final_epoch = self
            .inner
            .state
            .lock()
            .expect("supervisor lock poisoned")
            .run_seq;
        self.inner.power.release_through(final_epoch);
    }
}
