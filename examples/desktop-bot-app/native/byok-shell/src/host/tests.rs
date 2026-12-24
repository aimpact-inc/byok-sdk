use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::bridge::{BridgeError, SupervisedHostState};
use crate::command::{HostCommandSpec, spawn_host_child};
use crate::contract::BridgeContract;
use crate::maintenance::{MaintenanceBusyError, MaintenanceLock, QuitOutcome};

use super::config::HostSupervisorConfig;
use super::{HostSupervisor, SupervisorInner, SupervisorState};

struct TestDir(PathBuf);

impl TestDir {
    fn new(prefix: &str) -> Self {
        static NEXT_ID: AtomicUsize = AtomicUsize::new(1);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create test dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn wait_until(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if pred() {
            return true;
        }
        thread::sleep(Duration::from_millis(10));
    }
    pred()
}

fn count_lines(path: &Path) -> usize {
    fs::read_to_string(path)
        .map(|text| text.lines().filter(|line| !line.is_empty()).count())
        .unwrap_or(0)
}

fn write_mock_host(dir: &Path, name: &str, spawns_log: &Path, exit_on_second_hello: bool) -> PathBuf {
    let script = format!(
        r#"
import fs from 'node:fs';
import readline from 'node:readline';

fs.appendFileSync({spawns_log}, String(process.pid) + '\n');
const rl = readline.createInterface({{ input: process.stdin }});
rl.on('close', () => process.exit(0));
rl.on('line', line => {{
  const msg = JSON.parse(line);
  if (msg.method === 'hello') {{
    process.stdout.write(JSON.stringify({{ id: msg.id, result: {{ bridgeVersion: msg.params.bridgeVersion }} }}) + '\n');
    process.stdout.write(JSON.stringify({{
      event: 'state',
      state: {{ state: 'stopped', pid: process.pid, storeRefused: false, reason: 'stopped' }},
    }}) + '\n');
    if ({exit_immediately}) {{
      setTimeout(() => process.exit(1), 25);
    }}
  }} else if (msg.method === 'shutdown') {{
    process.stdout.write(JSON.stringify({{ id: msg.id, result: null }}) + '\n');
    process.exit(0);
  }}
}});
"#,
        spawns_log = serde_json::to_string(&spawns_log.to_string_lossy().into_owned()).unwrap(),
        exit_immediately = if exit_on_second_hello { "true" } else { "false" },
    );
    let path = dir.join(format!("{name}.mjs"));
    fs::write(&path, script).expect("write mock host");
    path
}

fn one_shot_barrier() -> (Arc<dyn Fn() + Send + Sync>, mpsc::Receiver<()>, mpsc::Sender<()>) {
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let state = Arc::new(Mutex::new(Some((entered_tx, release_rx))));
    let hook: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let pair = state.lock().expect("barrier lock poisoned").take();
        if let Some((tx, rx)) = pair {
            let _ = tx.send(());
            let _ = rx.recv_timeout(Duration::from_secs(5));
        }
    });
    (hook, entered_rx, release_tx)
}

#[test]
fn restart_vetoes_launch_when_quit_recorded_after_old_host_stops_before_unpause() {
    let tmp = TestDir::new("byok-host-restart-quit-before-unpause");
    let spawns_log = tmp.path().join("spawns.log");
    let script = write_mock_host(tmp.path(), "host", &spawns_log, false);
    let contract = BridgeContract::load().expect("contract loads");
    let lock = MaintenanceLock::new();

    let sup = Arc::new(HostSupervisor::new(
        HostSupervisorConfig::new(HostCommandSpec::dev_node_host(script), contract)
            .with_maintenance_lock(lock.clone()),
        |_| {},
        || {},
    ));
    sup.start();
    assert!(wait_until(Duration::from_secs(5), || {
        matches!(sup.last_state(), Some(SupervisedHostState::Stopped { .. }))
    }));
    assert_eq!(count_lines(&spawns_log), 1);

    let (hook, entered_rx, release_tx) = one_shot_barrier();
    *sup.inner.before_finish_restart.lock().unwrap() = Some(hook);

    let sup_bg = Arc::clone(&sup);
    let lock_bg = lock.clone();
    let restart_handle = thread::spawn(move || sup_bg.restart(&lock_bg));

    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("restart must reach post-stop pre-unpause barrier after old Host exits");
    assert!(
        !sup.inner.state.lock().unwrap().active_run,
        "old Host must already be completely stopped and settled at barrier"
    );

    let (quit_marked_tx, quit_marked_rx) = mpsc::channel();
    lock.on_quit_requested(move || {
        let _ = quit_marked_tx.send(());
    });
    let quit_lock = lock.clone();
    let quit_handle = thread::spawn(move || quit_lock.begin_quit());
    quit_marked_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("begin_quit must mark quitting while restart is at pre-unpause barrier");

    release_tx.send(()).expect("release pre-unpause barrier");

    assert_eq!(
        restart_handle.join().unwrap(),
        Err(MaintenanceBusyError),
        "restart must refuse once quit is recorded before unpausing"
    );
    assert_eq!(quit_handle.join().unwrap(), QuitOutcome::Quit);
    assert_eq!(
        count_lines(&spawns_log),
        1,
        "refused restart must not launch a replacement Host"
    );
    sup.stop().expect("supervisor stop stays clean");
}

#[test]
fn worker_vetoes_replacement_launch_when_quit_recorded_after_restart_unpauses_before_stop() {
    let tmp = TestDir::new("byok-host-restart-quit-before-reserve");
    let spawns_log = tmp.path().join("spawns.log");
    let script = write_mock_host(tmp.path(), "host", &spawns_log, false);
    let contract = BridgeContract::load().expect("contract loads");
    let lock = MaintenanceLock::new();

    // Notice: constructed WITHOUT `with_maintenance_lock` to prove `restart(&lock)` itself
    // binds `MaintenanceLock` for the worker's launch reservation check.
    let sup = Arc::new(HostSupervisor::new(
        HostSupervisorConfig::new(HostCommandSpec::dev_node_host(script), contract),
        |_| {},
        || {},
    ));
    sup.start();
    assert!(wait_until(Duration::from_secs(5), || {
        matches!(sup.last_state(), Some(SupervisedHostState::Stopped { .. }))
    }));
    assert_eq!(count_lines(&spawns_log), 1);

    // Pause the supervisor worker right after restart() unpauses it, before launch reservation.
    let (hook, entered_rx, release_tx) = one_shot_barrier();
    *sup.inner.before_launch_reserve.lock().unwrap() = Some(hook);

    sup.restart(&lock)
        .expect("restart completes before quit is requested");

    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("worker must wake from restart() and reach pre-reserve barrier");

    // Record quit WITHOUT calling sup.stop() yet — simulates the race window between
    // MaintenanceLock::begin_quit() and HostSupervisor::stop().
    assert_eq!(lock.begin_quit(), QuitOutcome::Quit);

    release_tx.send(()).expect("release pre-reserve barrier");

    assert!(
        wait_until(Duration::from_secs(5), || {
            let guard = sup.inner.state.lock().unwrap();
            guard.paused && guard.stopping && !guard.active_run
        }),
        "worker must veto launch and return to paused/stopping when quit is recorded"
    );
    assert_eq!(
        count_lines(&spawns_log),
        1,
        "recorded quit must veto replacement Host launch before sup.stop() runs"
    );
    sup.stop()
        .expect("stop() after vetoed replacement launch must stay clean");
    assert_eq!(count_lines(&spawns_log), 1);
}

#[test]
fn bound_maintenance_lock_vetoes_backoff_respawn_after_quit_and_allows_restart_without_quit() {
    let tmp = TestDir::new("byok-host-quit-veto-control");
    let contract = BridgeContract::load().expect("contract loads");

    // 1. Control: releasing pre-reserve barrier WITHOUT quit launches replacement Host normally.
    let control_spawns = tmp.path().join("control-spawns.log");
    let control_script = write_mock_host(tmp.path(), "control", &control_spawns, false);
    let control_lock = MaintenanceLock::new();
    let control_sup = HostSupervisor::new(
        HostSupervisorConfig::new(
            HostCommandSpec::dev_node_host(control_script),
            contract.clone(),
        )
        .with_maintenance_lock(control_lock.clone()),
        |_| {},
        || {},
    );
    control_sup.start();
    assert!(wait_until(Duration::from_secs(5), || {
        matches!(
            control_sup.last_state(),
            Some(SupervisedHostState::Stopped { .. })
        )
    }));
    let first_pid = match control_sup.last_state() {
        Some(SupervisedHostState::Stopped { pid, .. }) => pid,
        other => panic!("expected stopped state, got {other:?}"),
    };
    assert_eq!(count_lines(&control_spawns), 1);

    let (hook, entered_rx, release_tx) = one_shot_barrier();
    *control_sup.inner.before_launch_reserve.lock().unwrap() = Some(hook);
    control_sup
        .restart(&control_lock)
        .expect("control restart succeeds");
    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("worker reaches pre-reserve barrier");
    release_tx.send(()).expect("release barrier without quit");
    assert!(wait_until(Duration::from_secs(5), || {
        matches!(
            control_sup.last_state(),
            Some(SupervisedHostState::Stopped { pid, .. }) if pid != first_pid
        )
    }));
    assert_eq!(count_lines(&control_spawns), 2);
    control_sup.stop().expect("control stop succeeds");

    // 2. Sibling path: crash-backoff respawn is also vetoed when quit is recorded before launch.
    let crash_spawns = tmp.path().join("crash-spawns.log");
    let crash_script = write_mock_host(tmp.path(), "crash", &crash_spawns, true);
    let crash_lock = MaintenanceLock::new();
    let mut crash_cfg =
        HostSupervisorConfig::new(HostCommandSpec::dev_node_host(crash_script), contract)
            .with_maintenance_lock(crash_lock.clone());
    crash_cfg.initial_backoff = Duration::from_millis(30);
    crash_cfg.max_backoff = Duration::from_millis(60);

    let crash_sup = HostSupervisor::new(crash_cfg, |_| {}, || {});
    // Skip first launch (allow it), pause on the second launch (the crash-backoff respawn).
    let (respawn_entered_tx, respawn_entered_rx) = mpsc::channel();
    let (respawn_release_tx, respawn_release_rx) = mpsc::channel();
    let seen = Arc::new(AtomicUsize::new(0));
    let release_rx = Arc::new(Mutex::new(Some(respawn_release_rx)));
    *crash_sup.inner.before_launch_reserve.lock().unwrap() = Some(Arc::new(move || {
        if seen.fetch_add(1, Ordering::SeqCst) == 1 {
            let _ = respawn_entered_tx.send(());
            if let Some(rx) = release_rx.lock().unwrap().take() {
                let _ = rx.recv_timeout(Duration::from_secs(5));
            }
        }
    }));

    crash_sup.start();
    respawn_entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("worker must reach pre-reserve barrier after crash backoff");
    assert_eq!(count_lines(&crash_spawns), 1);

    // Record quit via mark_quitting() (e.g., while begin_quit waits on a custody child)
    // before supervisor.stop() runs.
    crash_lock.mark_quitting();
    respawn_release_tx.send(()).expect("release respawn barrier");

    assert!(
        wait_until(Duration::from_secs(5), || {
            let guard = crash_sup.inner.state.lock().unwrap();
            guard.paused && guard.stopping && !guard.active_run
        }),
        "crash-backoff respawn must be vetoed once quit is recorded"
    );
    assert_eq!(
        count_lines(&crash_spawns),
        1,
        "recorded quit must veto backoff respawn as well"
    );

    // 3. Sibling path: start() with a bound MaintenanceLock defers while transient `busy` is
    //    held, spawns once `busy` releases cleanly, and vetoes start() once quit/handover is set.
    let busy_spawns = tmp.path().join("busy-spawns.log");
    let busy_script = write_mock_host(tmp.path(), "busy", &busy_spawns, false);
    let busy_lock = MaintenanceLock::new();
    let busy_guard = busy_lock.try_begin().expect("hold transient maintenance");
    let busy_sup = HostSupervisor::new(
        HostSupervisorConfig::new(
            HostCommandSpec::dev_node_host(busy_script.clone()),
            BridgeContract::load().expect("contract loads"),
        )
        .with_maintenance_lock(busy_lock.clone()),
        |_| {},
        || {},
    );
    busy_sup.start();
    thread::sleep(Duration::from_millis(60));
    assert_eq!(
        count_lines(&busy_spawns),
        0,
        "supervisor must not launch a Host while transient MaintenanceGuard is held"
    );
    drop(busy_guard);
    assert!(wait_until(Duration::from_secs(5), || {
        matches!(
            busy_sup.last_state(),
            Some(SupervisedHostState::Stopped { .. })
        )
    }));
    assert_eq!(count_lines(&busy_spawns), 1);
    busy_sup.stop().expect("busy supervisor stops cleanly");

    let veto_spawns = tmp.path().join("veto-start-spawns.log");
    let veto_script = write_mock_host(tmp.path(), "veto-start", &veto_spawns, false);
    let veto_lock = MaintenanceLock::new();
    veto_lock.mark_quitting();
    let veto_sup = HostSupervisor::new(
        HostSupervisorConfig::new(
            HostCommandSpec::dev_node_host(veto_script),
            BridgeContract::load().expect("contract loads"),
        )
        .with_maintenance_lock(veto_lock),
        |_| {},
        || {},
    );
    veto_sup.start();
    assert!(
        wait_until(Duration::from_secs(5), || {
            let guard = veto_sup.inner.state.lock().unwrap();
            guard.paused && guard.stopping && !guard.active_run
        }),
        "start() must be vetoed when bound MaintenanceLock already recorded quit"
    );
    assert_eq!(count_lines(&veto_spawns), 0);
}

fn is_pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: kill(pid, 0) probes process existence without delivering a signal.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }
    #[cfg(windows)]
    {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output();
        match out {
            Ok(res) => String::from_utf8_lossy(&res.stdout).contains(&format!(",\"{pid}\",")),
            Err(_) => false,
        }
    }
}

fn read_logged_pids(path: &Path) -> Vec<u32> {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| line.trim().parse::<u32>().ok())
        .collect()
}

fn write_mock_host_with_shutdown_log(
    dir: &Path,
    name: &str,
    spawns_log: &Path,
    shutdowns_log: &Path,
) -> PathBuf {
    let script = format!(
        r#"
import fs from 'node:fs';
import readline from 'node:readline';

fs.appendFileSync({spawns_log}, String(process.pid) + '\n');
const rl = readline.createInterface({{ input: process.stdin }});
rl.on('close', () => process.exit(0));
rl.on('line', line => {{
  const msg = JSON.parse(line);
  if (msg.method === 'hello') {{
    process.stdout.write(JSON.stringify({{ id: msg.id, result: {{ bridgeVersion: msg.params.bridgeVersion }} }}) + '\n');
    process.stdout.write(JSON.stringify({{
      event: 'state',
      state: {{ state: 'stopped', pid: process.pid, storeRefused: false, reason: 'stopped' }},
    }}) + '\n');
  }} else if (msg.method === 'shutdown') {{
    fs.appendFileSync({shutdowns_log}, String(process.pid) + '\n');
    process.stdout.write(JSON.stringify({{ id: msg.id, result: null }}) + '\n');
    process.exit(0);
  }}
}});
"#,
        spawns_log = serde_json::to_string(&spawns_log.to_string_lossy().into_owned()).unwrap(),
        shutdowns_log =
            serde_json::to_string(&shutdowns_log.to_string_lossy().into_owned()).unwrap(),
    );
    let path = dir.join(format!("{name}.mjs"));
    fs::write(&path, script).expect("write mock host");
    path
}

fn wait_state_cond(
    inner: &SupervisorInner,
    timeout: Duration,
    mut pred: impl FnMut(&SupervisorState) -> bool,
    context: &str,
) {
    let deadline = Instant::now() + timeout;
    let mut guard = inner.state.lock().expect("supervisor lock poisoned");
    while !pred(&guard) {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or_else(|| panic!("timed out waiting for supervisor state: {context}"));
        let (next, res) = inner
            .cv
            .wait_timeout(guard, remaining)
            .expect("supervisor lock poisoned");
        guard = next;
        if res.timed_out() && !pred(&guard) {
            panic!("timed out waiting for supervisor state: {context}");
        }
    }
}

fn wait_for_stopped_pid(
    state_rx: &mpsc::Receiver<SupervisedHostState>,
    timeout: Duration,
) -> u32 {
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .expect("timed out waiting for SupervisedHostState::Stopped");
        match state_rx.recv_timeout(remaining) {
            Ok(SupervisedHostState::Stopped { pid, .. }) => return pid,
            Ok(_) => continue,
            Err(err) => panic!("failed waiting for SupervisedHostState::Stopped: {err}"),
        }
    }
}

#[test]
fn launch_held_before_with_launch_state_never_spawns_when_quit_recorded() {
    let tmp = TestDir::new("byok-host-launch-before-lock-quit");
    let spawns_log = tmp.path().join("spawns.log");
    let shutdowns_log = tmp.path().join("shutdowns.log");
    let script = write_mock_host_with_shutdown_log(tmp.path(), "host", &spawns_log, &shutdowns_log);
    let contract = BridgeContract::load().expect("contract loads");
    let lock = MaintenanceLock::new();
    let spawn_calls = Arc::new(AtomicUsize::new(0));

    let sup = Arc::new(HostSupervisor::new(
        HostSupervisorConfig::new(HostCommandSpec::dev_node_host(script), contract)
            .with_maintenance_lock(lock.clone()),
        |_| {},
        || {},
    ));

    let spawn_calls_hook = Arc::clone(&spawn_calls);
    *sup.inner.in_launch_spawn.lock().unwrap() = Some(Arc::new(move |command| {
        spawn_calls_hook.fetch_add(1, Ordering::SeqCst);
        spawn_host_child(command, &[])
    }));

    let (pre_hook, pre_entered_rx, pre_release_tx) = one_shot_barrier();
    *sup.inner.before_launch_reserve.lock().unwrap() = Some(pre_hook);

    sup.start();
    pre_entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("worker must pause before entering with_launch_state");
    assert_eq!(spawn_calls.load(Ordering::SeqCst), 0);

    // MaintenanceLock is not held at the pre-reserve barrier, so begin_quit records quit cleanly.
    assert_eq!(lock.begin_quit(), QuitOutcome::Quit);

    pre_release_tx
        .send(())
        .expect("release pre-with_launch_state barrier");

    wait_state_cond(
        &sup.inner,
        Duration::from_secs(5),
        |st| st.paused && st.stopping && !st.active_run && !st.connecting,
        "worker vetoes launch on recorded quit",
    );

    assert_eq!(
        spawn_calls.load(Ordering::SeqCst),
        0,
        "spawn_host_child must never be called after quit is recorded"
    );
    assert_eq!(count_lines(&spawns_log), 0);
    assert_eq!(
        sup.restart(&lock),
        Err(MaintenanceBusyError),
        "restart must return the existing maintenance_busy outcome after quit"
    );
    assert_eq!(
        MaintenanceBusyError.code(),
        crate::maintenance::MAINTENANCE_BUSY_CODE
    );
    assert_eq!(
        sup.stop(),
        Ok(()),
        "stop after vetoed launch must remain clean"
    );
    assert_eq!(spawn_calls.load(Ordering::SeqCst), 0);
}

#[test]
fn quit_during_in_lock_spawn_blocks_then_drains_child_without_orphan() {
    let tmp = TestDir::new("byok-host-quit-during-in-lock-spawn");
    let spawns_log = tmp.path().join("spawns.log");
    let shutdowns_log = tmp.path().join("shutdowns.log");
    let script = write_mock_host_with_shutdown_log(tmp.path(), "host", &spawns_log, &shutdowns_log);
    let contract = BridgeContract::load().expect("contract loads");
    let lock = MaintenanceLock::new();

    // Register quit observer before launch holds MaintenanceLock to avoid locking during the barrier.
    let (quit_marked_tx, quit_marked_rx) = mpsc::channel();
    lock.on_quit_requested(move || {
        let _ = quit_marked_tx.send(());
    });

    let (state_tx, state_rx) = mpsc::channel();
    let sup = Arc::new(HostSupervisor::new(
        HostSupervisorConfig::new(HostCommandSpec::dev_node_host(script), contract)
            .with_maintenance_lock(lock.clone()),
        move |state| {
            let _ = state_tx.send(state);
        },
        || {},
    ));

    sup.start();
    let first_pid = wait_for_stopped_pid(&state_rx, Duration::from_secs(5));
    assert_eq!(read_logged_pids(&spawns_log), vec![first_pid]);

    // Hold the replacement spawn inside MaintenanceLock::with_launch_state, then pause again
    // after the lock is released and before BridgeClient::connect_with_hello_timeout.
    let (spawn_entered_tx, spawn_entered_rx) = mpsc::channel::<u32>();
    let (spawn_release_tx, spawn_release_rx) = mpsc::channel::<()>();
    let spawn_barrier_state = Arc::new(Mutex::new(Some((spawn_entered_tx, spawn_release_rx))));
    *sup.inner.in_launch_spawn.lock().unwrap() = Some(Arc::new(move |command| {
        let child = spawn_host_child(command, &[])?;
        if let Some((tx, rx)) = spawn_barrier_state.lock().unwrap().take() {
            let _ = tx.send(child.id());
            let _ = rx.recv_timeout(Duration::from_secs(5));
        }
        Ok(child)
    }));

    let (connect_hook, connect_entered_rx, connect_release_tx) = one_shot_barrier();
    *sup.inner.before_connect_hello.lock().unwrap() = Some(connect_hook);

    sup.restart(&lock)
        .expect("restart succeeds before quit is requested");

    let spawned_pid = spawn_entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("replacement launch must pause inside spawn_host_child with MaintenanceLock held");
    assert_ne!(spawned_pid, first_pid);

    let (quit_started_tx, quit_started_rx) = mpsc::channel();
    let (quit_lock_done_tx, quit_lock_done_rx) = mpsc::channel();
    let quit_lock = lock.clone();
    let quit_sup = Arc::clone(&sup);
    let quit_handle = thread::spawn(move || {
        let _ = quit_started_tx.send(());
        let outcome = quit_lock.begin_quit();
        let _ = quit_lock_done_tx.send(outcome);
        let stop_res = quit_sup.stop();
        (outcome, stop_res)
    });

    quit_started_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("quit drain thread must start");
    assert_eq!(
        quit_marked_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty),
        "begin_quit must block while spawn_host_child holds MaintenanceLock"
    );
    assert_eq!(
        quit_lock_done_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty),
        "begin_quit must not complete while spawn_host_child holds MaintenanceLock"
    );

    // Release spawn barrier: with_launch_state returns Child and drops MaintenanceLock before hello.
    spawn_release_tx
        .send(())
        .expect("release in-lock spawn barrier");

    connect_entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("worker must reach pre-hello hook after releasing MaintenanceLock");
    quit_marked_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("begin_quit must acquire MaintenanceLock once spawn releases it");
    assert_eq!(
        quit_lock_done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("begin_quit must finish before BridgeClient::connect_with_hello_timeout"),
        QuitOutcome::Quit
    );

    // Ensure quit drain has entered sup.stop() while the spawned child is still connecting.
    wait_state_cond(
        &sup.inner,
        Duration::from_secs(5),
        |st| st.stopping && st.paused && st.connecting && st.active_run,
        "quit drain enters sup.stop() before hello finishes",
    );

    connect_release_tx
        .send(())
        .expect("release pre-hello barrier so worker hands child to immediate shutdown");

    let (outcome, stop_res) = quit_handle.join().expect("quit thread joins cleanly");
    assert_eq!(outcome, QuitOutcome::Quit);
    assert_eq!(
        stop_res,
        Ok(()),
        "quit drain must take over and cleanly stop the spawned child"
    );

    assert!(
        !is_pid_alive(first_pid),
        "first Host process must not remain alive"
    );
    assert!(
        !is_pid_alive(spawned_pid),
        "spawned replacement Host must not remain an orphan process"
    );
    assert_eq!(read_logged_pids(&spawns_log), vec![first_pid, spawned_pid]);
    assert_eq!(
        read_logged_pids(&shutdowns_log),
        vec![first_pid, spawned_pid]
    );
    {
        let guard = sup.inner.state.lock().unwrap();
        assert!(guard.paused && guard.stopping && !guard.active_run && !guard.connecting);
        assert!(guard.client.is_none());
    }
    assert_eq!(sup.restart(&lock), Err(MaintenanceBusyError));
}

fn write_mock_running_host(dir: &Path, name: &str) -> PathBuf {
    let script = r#"
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'hello') {
    process.stdout.write(
      JSON.stringify({ id: msg.id, result: { bridgeVersion: msg.params.bridgeVersion } }) + '\n'
      + JSON.stringify({ event: 'state', state: { state: 'starting', pid: process.pid } }) + '\n'
      + JSON.stringify({ event: 'state', state: { state: 'running', pid: process.pid, activeWork: 0 } }) + '\n',
    );
  } else if (msg.method === 'status') {
    process.stdout.write(
      JSON.stringify({ id: msg.id, result: { state: 'running', pid: process.pid, activeWork: 0 } }) + '\n',
    );
  } else if (msg.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: null }) + '\n');
    process.exit(0);
  }
});
"#;
    let path = dir.join(format!("{name}.mjs"));
    fs::write(&path, script).expect("write mock running host");
    path
}

#[test]
fn running_state_is_not_published_before_client_accepts_calls() {
    let tmp = TestDir::new("byok-host-running-before-client");
    let script = write_mock_running_host(tmp.path(), "host");
    let contract = BridgeContract::load().expect("contract loads");

    let (state_tx, state_rx) = mpsc::channel();
    let (running_call_tx, running_call_rx) = mpsc::channel::<Result<Value, BridgeError>>();
    let sup_slot: Arc<Mutex<Option<Weak<HostSupervisor>>>> = Arc::new(Mutex::new(None));
    let sup_slot_cb = Arc::clone(&sup_slot);

    let sup = Arc::new(HostSupervisor::new(
        HostSupervisorConfig::new(HostCommandSpec::dev_node_host(script), contract),
        move |state| {
            let _ = state_tx.send(state.clone());
            if matches!(state, SupervisedHostState::Running { .. }) {
                let supervisor = sup_slot_cb
                    .lock()
                    .unwrap()
                    .as_ref()
                    .and_then(Weak::upgrade)
                    .expect("supervisor alive during Running callback");
                let _ = running_call_tx
                    .send(supervisor.call_renderer_forwarded("status", Value::Null));
            }
        },
        || {},
    ));
    *sup_slot.lock().unwrap() = Some(Arc::downgrade(&sup));

    let (hook, entered_rx, release_tx) = one_shot_barrier();
    *sup.inner.before_install_client.lock().unwrap() = Some(hook);

    sup.start();
    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("worker must reach post-connect pre-install barrier");

    if let Ok(leaked) = state_rx.recv_timeout(Duration::from_millis(100)) {
        let call = running_call_rx.recv_timeout(Duration::from_secs(1)).ok();
        let last = sup.last_state();
        drop(release_tx);
        panic!(
            "Host state {leaked:?} published before guard.client was installed \
             (last_state={last:?}, on_state Running call={call:?})"
        );
    }
    assert_eq!(
        sup.last_state(),
        None,
        "last_state must not report Running while guard.client is still None"
    );
    assert_eq!(
        running_call_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty),
        "Running callback must not fire while guard.client is still None"
    );

    release_tx
        .send(())
        .expect("release post-connect pre-install barrier");

    let first = state_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("Starting state arrives after client install");
    let pid = match first {
        SupervisedHostState::Starting { pid } => pid,
        other => panic!("expected Starting first to preserve state order, got {other:?}"),
    };
    let second = state_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("Running state arrives after Starting");
    assert_eq!(
        second,
        SupervisedHostState::Running {
            pid,
            active_work: 0,
        }
    );

    let on_state_reply = running_call_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("Running callback must complete its RPC")
        .expect("immediate RPC inside on_state(Running) must succeed");
    assert_eq!(on_state_reply["state"], "running");
    assert_eq!(on_state_reply["pid"], pid);

    assert_eq!(
        sup.last_state(),
        Some(SupervisedHostState::Running {
            pid,
            active_work: 0,
        })
    );
    let direct_reply = sup
        .call_renderer_forwarded("status", Value::Null)
        .expect("RPC right after observing Running must succeed");
    assert_eq!(direct_reply["state"], "running");
    assert_eq!(direct_reply["pid"], pid);

    sup.stop().expect("supervisor stops cleanly");
}

#[test]
fn stop_before_client_install_suppresses_running_and_shuts_down_cleanly() {
    let tmp = TestDir::new("byok-host-stop-before-client-install");
    let script = write_mock_running_host(tmp.path(), "host");
    let contract = BridgeContract::load().expect("contract loads");

    let (state_tx, state_rx) = mpsc::channel();
    let sup = Arc::new(HostSupervisor::new(
        HostSupervisorConfig::new(HostCommandSpec::dev_node_host(script), contract),
        move |state| {
            let _ = state_tx.send(state);
        },
        || {},
    ));

    let (hook, entered_rx, release_tx) = one_shot_barrier();
    *sup.inner.before_install_client.lock().unwrap() = Some(hook);

    sup.start();
    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("worker must reach post-connect pre-install barrier");

    let stop_sup = Arc::clone(&sup);
    let stop_handle = thread::spawn(move || stop_sup.stop());
    wait_state_cond(
        &sup.inner,
        Duration::from_secs(5),
        |st| st.stopping && st.paused && st.connecting && st.active_run,
        "stop() enters while worker is held before installing client",
    );

    release_tx
        .send(())
        .expect("release barrier so worker shuts down immediately");
    assert_eq!(
        stop_handle.join().unwrap(),
        Ok(()),
        "stop() must drain connected client cleanly"
    );
    assert_eq!(
        state_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty),
        "stopping run must never publish Starting or Running"
    );
    assert_eq!(sup.last_state(), None);
    let guard = sup.inner.state.lock().unwrap();
    assert!(!guard.active_run && !guard.connecting && guard.client.is_none());
}
