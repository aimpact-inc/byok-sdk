use std::{cell::{Cell, RefCell}, fs, io, path::Path};

use crate::barrier::{RELEASE, Steps, root_barrier, selected_chain, sync_chain};
use crate::platform::{self, Directory};
use crate::session::revision;

use super::{Home, expect_error, helper_entries, mutate, open};

fn fail() -> io::Error {
    io::Error::other("injected barrier failure")
}

#[test]
fn explicit_root_barrier_flushes_only_selected_chain() {
    let home = Home::new();
    let roots = selected_chain(&home.path, &home.base).unwrap();
    let want: Vec<_> = roots.iter().rev().chain(roots.iter()).map(|path| platform::absolute_stat(path, true).unwrap().identity).collect();
    let synced = RefCell::new(Vec::new());
    let sync = |dir: &Directory| {
        synced.borrow_mut().push(dir.metadata()?.identity);
        dir.sync()
    };
    let steps = Steps { sync_directory: &sync, ..RELEASE };
    sync_chain(&roots, &home.pin(), &steps).unwrap();
    assert_eq!(*synced.borrow(), want);
    sync_chain(&selected_chain(&home.path, &home.path).unwrap(), &home.pin(), &steps).unwrap();
    assert_eq!(synced.borrow().len(), want.len() + 2);
}

#[test]
fn explicit_root_barrier_every_flush_is_required() {
    let home = Home::new();
    let roots = selected_chain(&home.path, &home.base).unwrap();
    for failure_at in 1..=2 * roots.len() {
        let calls = Cell::new(0);
        let sync = |dir: &Directory| {
            calls.set(calls.get() + 1);
            if calls.get() == failure_at { return Err(fail()); }
            dir.sync()
        };
        let steps = Steps { sync_directory: &sync, ..RELEASE };
        assert!(sync_chain(&roots, &home.pin(), &steps).is_err());
        assert_eq!(calls.get(), failure_at);
    }
}

#[test]
fn explicit_root_barrier_rejects_invalid_boundary() {
    let home = Home::new();
    for ancestor in [home.base.join("sibling"), home.path.join("notes"), Path::new("homes").to_owned()] {
        assert!(selected_chain(&home.path, &ancestor).is_err());
    }
    let other = Home::new();
    let chain = selected_chain(&home.path, &home.base).unwrap();
    assert!(sync_chain(&chain, &other.pin(), &RELEASE).is_err());
}

#[test]
fn open_requires_every_chain_and_initialization_flush() {
    let fixture = Home::new();
    let chain = if cfg!(windows) { selected_chain(&fixture.path, &fixture.base).unwrap() }
        else { crate::barrier::volume_chain(&fixture.path, &fixture.pin()).unwrap() };
    let local = [fixture.path.join(".byok"), fixture.path.clone(), fixture.path.join("notes"), fixture.path.clone()];
    let want: Vec<_> = chain.iter().rev().chain(chain.iter()).chain(local.iter()).map(|path| platform::absolute_stat(path, true).unwrap().identity).collect();
    let mut delivered = Vec::new();
    for fail_at in 0..=want.len() {
        let flushed = RefCell::new(Vec::new());
        let sync = |dir: &Directory| {
            let mut flushed = flushed.borrow_mut();
            flushed.push(dir.metadata()?.identity);
            if flushed.len() == fail_at { return Err(fail()); }
            dir.sync()
        };
        let steps = Steps { sync_directory: &sync, ..RELEASE };
        if fail_at == 0 {
            fixture.open(&steps).unwrap().close().unwrap();
            delivered.extend_from_slice(&flushed.borrow());
        } else {
            expect_error(fixture.open(&steps), "io_failure");
            assert_eq!(*flushed.borrow(), want[..fail_at]);
        }
    }
    assert_eq!(delivered, want);
    fixture.open(&RELEASE).unwrap().close().unwrap();
}

#[test]
fn root_barrier_refuses_invalid_input_before_flushing() {
    let sync = |_: &Directory| panic!("invalid root reached the barrier");
    let steps = Steps { sync_directory: &sync, ..RELEASE };
    let home = Home::new();
    let missing = serde_json::to_vec(&serde_json::json!({"root":home.path.join("missing")})).unwrap();
    let file = serde_json::to_vec(&serde_json::json!({"root":home.path.join("MEMORY.md")})).unwrap();
    let long = vec![b' '; 32 * 1024 + 1];
    for input in [b"".as_slice(), b"{}", br#"{"root":null}"#, br#"{"root":"relative"}"#,
        br#"{"root":"/invalid\u0000name"}"#, br#"{"root":"/bad\nroot"}"#, br#"{"root":"/a/../b"}"#,
        br#"{"root":"/root","extra":true}"#, br#"{"root":"/root"} {}"#, &long, &missing] {
        assert!(root_barrier(input, &steps).is_err());
    }
    assert!(root_barrier(file.as_slice(), &steps).is_err());
}

#[test]
fn root_barrier_reports_platform_result_and_flush_failures() {
    let home = Home::new();
    let root = platform::canonical_barrier_root(&home.path).unwrap();
    let input = serde_json::to_vec(&serde_json::json!({ "root": root })).unwrap();
    if cfg!(windows) {
        assert_eq!(root_barrier(input.as_slice(), &RELEASE), Err("root_barrier_unsupported"));
        return;
    }
    let chain = crate::barrier::volume_chain(&home.path, &home.pin()).unwrap();
    let expected: Vec<_> = chain.iter().rev().chain(chain.iter()).map(|p| platform::absolute_stat(p, true).unwrap().identity).collect();
    for failure_at in [0, 1, 2, 3] {
        let calls = RefCell::new(Vec::new());
        let sync = |dir: &Directory| {
            calls.borrow_mut().push(dir.metadata()?.identity);
            if calls.borrow().len() == failure_at { return Err(fail()); }
            dir.sync()
        };
        let steps = Steps { sync_directory: &sync, ..RELEASE };
        if failure_at == 0 {
            root_barrier(input.as_slice(), &steps).unwrap();
            assert_eq!(*calls.borrow(), expected);
        } else {
            assert_eq!(root_barrier(input.as_slice(), &steps), Err("root_barrier_sync_failed"));
            assert_eq!(*calls.borrow(), expected[..failure_at]);
        }
    }
}

#[test]
fn home_chain_rejects_swap_and_restore() {
    let home = Home::new();
    let original = home.identity();
    let parent = platform::absolute_stat(home.path.parent().unwrap(), true).unwrap().identity;
    let swapped = Cell::new(false);
    let synced_replacement = Cell::new(false);
    let sync = |dir: &Directory| {
        let current = dir.metadata()?.identity;
        dir.sync()?;
        if current == parent && !swapped.replace(true) {
            fs::rename(&home.path, home.path.with_file_name("moved"))?;
            fs::create_dir(&home.path)?;
        } else if swapped.get() && current == platform::absolute_stat(&home.path, true)?.identity {
            synced_replacement.set(true);
            fs::remove_dir(&home.path)?;
            fs::rename(home.path.with_file_name("moved"), &home.path)?;
        }
        Ok(())
    };
    if cfg!(target_os = "macos") {
        let steps = Steps { sync_directory: &sync, ..RELEASE };
        expect_error(open(&home.path, &home.base, original, &steps), "io_failure");
        assert!(swapped.get());
        assert!(!synced_replacement.get());
    }
}

fn platform_errors() -> [i32; 4] {
    if cfg!(windows) { [5, 1, 50, 1117] } else { [45, 22, 1, 5] }
}

#[test]
fn strict_barrier_failures_never_become_conflict() {
    for error in platform_errors() {
        for at_parent in [false, true] {
            let home = Home::new();
            let armed = Cell::new(false);
            let injected = Cell::new(0);
            let fault = || {
                injected.set(injected.get() + 1);
                Err(io::Error::from_raw_os_error(error))
            };
            let dir_sync = |dir: &Directory| if armed.get() && at_parent { fault() } else { dir.sync() };
            let file_sync = |file: &std::fs::File| if armed.get() && !at_parent { fault() } else { platform::sync_file(file) };
            let steps = Steps { sync_directory: &dir_sync, sync_file: &file_sync, ..RELEASE };
            let session = home.open(&steps).unwrap();
            armed.set(true);
            expect_error(mutate(&session, "replace", "MEMORY.md", &revision(b"old")), "io_failure");
            assert_eq!(injected.get(), 1);
            assert_eq!(fs::read_to_string(home.path.join("MEMORY.md")).unwrap(), if at_parent { "next" } else { "old" });
            assert!(helper_entries(&home.path).is_empty());
        }
    }
}

#[test]
fn final_cas_conflicts_do_not_rename() {
    for operation in ["replace", "delete"] {
        for at_final in [false, true] {
            let home = Home::new();
            let target = home.path.join("MEMORY.md");
            let rival = || fs::write(&target, "rival").unwrap();
            let before_final = || if at_final { rival(); };
            let steps = Steps { before_final_cas: &before_final, ..RELEASE };
            let session = home.open(&steps).unwrap();
            let id = platform::absolute_stat(&target, false).unwrap().identity;
            if !at_final { rival(); }
            expect_error(mutate(&session, operation, "MEMORY.md", &revision(b"old")), "revision_conflict");
            assert_eq!(platform::absolute_stat(&target, false).unwrap().identity, id);
            assert_eq!(fs::read_to_string(&target).unwrap(), "rival");
            assert!(helper_entries(&home.path).is_empty());
        }
    }
}

#[test]
fn delete_and_append_barrier_failures_are_io() {
    for errno in platform_errors() {
        for operation in ["delete", "append"] {
            for failure_at in [1, 2] {
                let home = Home::new();
                let armed = Cell::new(false);
                let calls = Cell::new(0);
                let count = || {
                    if armed.get() {
                        calls.set(calls.get() + 1);
                        if calls.get() == failure_at { return Err(io::Error::from_raw_os_error(errno)); }
                    }
                    Ok(())
                };
                let dir_sync = |dir: &Directory| { count()?; dir.sync() };
                let file_sync = |file: &std::fs::File| { count()?; platform::sync_file(file) };
                let steps = Steps { sync_directory: &dir_sync, sync_file: &file_sync, ..RELEASE };
                let session = home.open(&steps).unwrap();
                let path = if operation == "delete" { "MEMORY.md" } else { "notes/new.md" };
                armed.set(true);
                expect_error(mutate(&session, operation, path, &revision(b"old")), "io_failure");
                assert_eq!(calls.get(), failure_at);
            }
        }
    }
}

#[test]
fn ledger_replace_strict_order_and_failure_windows() {
    for window in ["success", "temp", "parent"] {
        let home = Home::new();
        let armed = Cell::new(false);
        let order = RefCell::new(Vec::new());
        let record = |step| {
            if armed.get() {
                order.borrow_mut().push(step);
                if window == step { return Err(fail()); }
            }
            Ok(())
        };
        let dir_sync = |dir: &Directory| { record("parent")?; dir.sync() };
        let file_sync = |file: &std::fs::File| { record("temp")?; platform::sync_file(file) };
        let steps = Steps { sync_directory: &dir_sync, sync_file: &file_sync, ..RELEASE };
        let session = home.open(&steps).unwrap();
        let path = ".byok/agent-memory-intents-v1.json";
        armed.set(true);
        let result = mutate(&session, "replace", path, &revision(b""));
        if window == "success" { result.unwrap(); } else { expect_error(result, "io_failure"); }
        if window == "temp" {
            assert!(!home.path.join(path).exists());
            assert_eq!(*order.borrow(), ["temp"]);
        } else {
            assert_eq!(fs::read_to_string(home.path.join(path)).unwrap(), "next");
            assert_eq!(*order.borrow(), ["temp", "parent"]);
        }
        assert!(helper_entries(&home.path.join(".byok")).is_empty());
    }
}
