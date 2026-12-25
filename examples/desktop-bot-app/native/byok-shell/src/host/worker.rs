//! Background supervisor worker loop: maintenance-gated Host launches, bridge handshake, and exponential backoff.

use std::process::Child;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::bridge::{BridgeClient, BridgeError, BridgeErrorCode, SupervisedHostState};
use crate::command::{CommandError, spawn_gated_host_child};
use crate::maintenance::{HandoverState, MaintenanceLock};
use crate::process_gate::HostProcessPermit;

use super::{StopAuthority, SupervisorInner, SupervisorState};

fn compute_backoff(attempt: u32, initial: Duration, max: Duration) -> Duration {
    let shift = attempt.min(20);
    let factor = 1u32 << shift;
    initial.saturating_mul(factor).min(max)
}

struct SpawnedLaunch {
    run_id: u64,
    expected_version: u32,
    hello_timeout: Duration,
    spawn_result: Result<(Child, Option<Arc<HostProcessPermit>>), CommandError>,
}

enum LaunchDecision {
    Launch(SpawnedLaunch),
    RetryWait,
    WaitBusy,
}

fn spawn_host(
    inner: &SupervisorInner,
) -> Result<(Child, Option<Arc<HostProcessPermit>>), CommandError> {
    #[cfg(test)]
    {
        let hook = inner
            .in_launch_spawn
            .lock()
            .expect("test hook lock poisoned")
            .clone();
        if let Some(hook) = hook {
            let permit = inner
                .config
                .command
                .process_gate()
                .map(|gate| gate.try_shared())
                .transpose()
                .map_err(CommandError::Admission)?;
            return hook(&inner.config.command)
                .map(|child| (child, permit))
                .map_err(|err| CommandError::Spawn(err.to_string()));
        }
    }
    spawn_gated_host_child(&inner.config.command, &[], None)
}

#[cfg(test)]
fn run_before_connect_hello(inner: &SupervisorInner) {
    let hook = inner
        .before_connect_hello
        .lock()
        .expect("test hook lock poisoned")
        .clone();
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(not(test))]
fn run_before_connect_hello(_inner: &SupervisorInner) {}

#[cfg(test)]
fn run_before_install_client(inner: &SupervisorInner) {
    let hook = inner
        .before_install_client
        .lock()
        .expect("test hook lock poisoned")
        .clone();
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(not(test))]
fn run_before_install_client(_inner: &SupervisorInner) {}

fn reserve_and_spawn(guard: &mut SupervisorState, inner: &SupervisorInner) -> LaunchDecision {
    if guard.destroyed || guard.paused || guard.stopping || guard.client.is_some() {
        return LaunchDecision::RetryWait;
    }
    guard.recover_while_busy = false;
    let spawn_result = spawn_host(inner);
    guard.run_seq = guard.run_seq.saturating_add(1);
    let run_id = guard.run_seq;
    guard.active_run = true;
    guard.connecting = true;
    guard.stop_authority = StopAuthority::Running;
    LaunchDecision::Launch(SpawnedLaunch {
        run_id,
        expected_version: inner.config.contract.bridge_version,
        hello_timeout: inner.config.start_timeout,
        spawn_result,
    })
}

fn decide_launch(inner: &SupervisorInner, maintenance: Option<&MaintenanceLock>) -> LaunchDecision {
    match maintenance {
        Some(lock) => lock.with_launch_state(|gate| {
            let mut guard = inner.state.lock().expect("supervisor lock poisoned");
            if guard.destroyed || guard.paused || guard.stopping || guard.client.is_some() {
                return LaunchDecision::RetryWait;
            }
            if gate.quitting || gate.handover != HandoverState::None {
                guard.paused = true;
                guard.stopping = true;
                inner.cv.notify_all();
                return LaunchDecision::RetryWait;
            }
            if gate.busy && !guard.recover_while_busy {
                return LaunchDecision::WaitBusy;
            }
            reserve_and_spawn(&mut guard, inner)
        }),
        None => {
            let mut guard = inner.state.lock().expect("supervisor lock poisoned");
            reserve_and_spawn(&mut guard, inner)
        }
    }
}

fn wait_for_next_launch(inner: &SupervisorInner) -> Option<SpawnedLaunch> {
    loop {
        let maintenance = {
            let mut guard = inner.state.lock().expect("supervisor lock poisoned");
            while !guard.destroyed && (guard.paused || guard.stopping || guard.client.is_some()) {
                guard = inner.cv.wait(guard).expect("supervisor lock poisoned");
            }
            if guard.destroyed {
                return None;
            }
            guard.maintenance.clone()
        };

        #[cfg(test)]
        {
            let hook = inner
                .before_launch_reserve
                .lock()
                .expect("test hook lock poisoned")
                .clone();
            if let Some(hook) = hook {
                hook();
            }
        }

        // Canonical lock order (`MaintenanceLock` -> `HostSupervisor`): check maintenance state,
        // reserve the run, and spawn the Host child under one `MaintenanceLock::with_launch_state`
        // acquisition so a recorded quit cannot slip between reservation and process creation;
        // the lock is released before `BridgeClient::connect_with_hello_timeout`.
        match decide_launch(inner, maintenance.as_ref()) {
            LaunchDecision::Launch(launch) => return Some(launch),
            LaunchDecision::RetryWait => continue,
            LaunchDecision::WaitBusy => {
                let guard = inner.state.lock().expect("supervisor lock poisoned");
                if !guard.destroyed && !guard.paused && !guard.stopping && guard.client.is_none() {
                    let _ = inner
                        .cv
                        .wait_timeout(guard, Duration::from_millis(10))
                        .expect("supervisor lock poisoned");
                }
            }
        }
    }
}

pub(super) fn supervisor_loop(inner: Arc<SupervisorInner>) {
    while let Some(launch) = wait_for_next_launch(&inner) {
        let run_id = launch.run_id;
        let started_at = Instant::now();
        let connect_result = launch
            .spawn_result
            .map_err(|err| {
                BridgeError::new(
                    BridgeErrorCode::HostExited,
                    format!("Failed to spawn Host: {err}"),
                )
            })
            .and_then(|(child, permit)| {
                run_before_connect_hello(&inner);
                BridgeClient::connect_gated(
                    child,
                    permit,
                    launch.expected_version,
                    Some(launch.hello_timeout),
                )
            });

        match connect_result {
            Ok((client, push_dispatch)) => {
                run_before_install_client(&inner);
                let client = Arc::new(client);
                let mut should_shutdown_immediately = false;
                {
                    let mut guard = inner.state.lock().expect("supervisor lock poisoned");
                    guard.connecting = false;
                    if guard.stopping || guard.destroyed {
                        should_shutdown_immediately = true;
                    } else {
                        guard.client = Some(Arc::clone(&client));
                    }
                    inner.cv.notify_all();
                }

                if should_shutdown_immediately {
                    drop(push_dispatch);
                    let res = client.shutdown_and_wait(inner.config.shutdown_grace);
                    inner.power.release_through(run_id);
                    let mut guard = inner.state.lock().expect("supervisor lock poisoned");
                    guard.active_run = false;
                    guard.stop_authority = match res {
                        Ok(()) => StopAuthority::CleanExit,
                        Err(err) => StopAuthority::Unclean(err.0),
                    };
                    inner.cv.notify_all();
                    continue;
                }

                // Start push dispatch only after `guard.client` is installed so no subscriber or
                // `last_state()` reader can observe `Running` before RPC calls can reach the Host.
                let state_inner = Arc::clone(&inner);
                let on_host_event = Arc::clone(&inner.config.on_host_event);
                push_dispatch.start(
                    move |host_state| {
                        state_inner.publish_host_state(run_id, host_state);
                    },
                    move |event| on_host_event(event),
                );

                let exit_code = loop {
                    if let Some(code) = client.wait_exit(Duration::from_secs(3600)) {
                        break code;
                    }
                    let guard = inner.state.lock().expect("supervisor lock poisoned");
                    if guard.destroyed || guard.stopping {
                        break client.exit_code().flatten();
                    }
                };

                inner.power.release_through(run_id);
                let was_stopping = {
                    let mut guard = inner.state.lock().expect("supervisor lock poisoned");
                    guard.client = None;
                    guard.active_run = false;
                    let stopping = guard.stopping || guard.destroyed;
                    if !stopping {
                        guard.stop_authority = StopAuthority::Unclean(format!(
                            "Host exited unexpectedly with code {exit_code:?}"
                        ));
                    }
                    inner.cv.notify_all();
                    stopping
                };

                if !was_stopping {
                    backoff_wait(
                        &inner,
                        started_at,
                        format!("Host exited with code {exit_code:?}"),
                    );
                }
            }
            Err(err) => {
                inner.power.release_through(run_id);
                let is_mismatch = err.code == BridgeErrorCode::BridgeVersionMismatch;
                let was_stopping = {
                    let mut guard = inner.state.lock().expect("supervisor lock poisoned");
                    guard.connecting = false;
                    guard.active_run = false;
                    guard.stop_authority = StopAuthority::Unclean(err.message.clone());
                    if is_mismatch {
                        guard.paused = true;
                    }
                    inner.cv.notify_all();
                    guard.stopping || guard.destroyed
                };

                if is_mismatch {
                    inner.publish_state(SupervisedHostState::Failed {
                        reason: err.message,
                    });
                } else if !was_stopping {
                    backoff_wait(&inner, started_at, err.message);
                }
            }
        }
    }
}

fn backoff_wait(inner: &Arc<SupervisorInner>, started_at: Instant, reason: String) {
    let delay = {
        let mut guard = inner.state.lock().expect("supervisor lock poisoned");
        if guard.stopping || guard.paused || guard.destroyed {
            return;
        }
        if started_at.elapsed() >= inner.config.backoff_reset {
            guard.attempt = 0;
        }
        let wait = compute_backoff(
            guard.attempt,
            inner.config.initial_backoff,
            inner.config.max_backoff,
        );
        guard.attempt = guard.attempt.saturating_add(1);
        wait
    };

    inner.publish_state(SupervisedHostState::Restarting {
        in_ms: u64::try_from(delay.as_millis()).unwrap_or(u64::MAX),
        reason,
    });

    let deadline = Instant::now() + delay;
    let mut guard = inner.state.lock().expect("supervisor lock poisoned");
    while !guard.destroyed && !guard.stopping && !guard.paused {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return;
        };
        let (next, _) = inner
            .cv
            .wait_timeout(guard, remaining)
            .expect("supervisor lock poisoned");
        guard = next;
    }
}
