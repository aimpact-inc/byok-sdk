use std::{cell::{Cell, RefCell}, fs, io, path::{Path, PathBuf}, process::Command};

use crate::barrier::{RELEASE, Steps};
use crate::platform::{self, Directory};
use crate::restore::cleanup;
use crate::tree::{AFTER_FILE_PATH_CHECK, walk};

use super::{Home, expect_error, identity, mutate, open, revision};

fn dos(path: &Path) -> &str {
    let text = path.to_str().unwrap();
    text.strip_prefix(r"\\?\").unwrap_or(text)
}

fn junction(link: &Path, target: &Path) {
    let output = Command::new("cmd.exe").args(["/d", "/c", "mklink", "/J", dos(link), dos(target)]).output().unwrap();
    assert!(output.status.success(), "mklink output: {output:?}");
    use std::os::windows::fs::MetadataExt;
    assert_ne!(fs::symlink_metadata(link).unwrap().file_attributes() & 0x400, 0);
}

fn outside(home: &Home) -> PathBuf {
    let outside = home.base.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("entry.md"), b"outside").unwrap();
    outside
}

fn unchanged(outside: &Path) {
    assert_eq!(fs::read(outside.join("entry.md")).unwrap(), b"outside");
    assert_eq!(fs::read_dir(outside).unwrap().count(), 1);
}

#[test]
fn windows_root_identity_uses_native_handle_fields() {
    let home = Home::new();
    let metadata = home.pin().metadata().unwrap();
    let expected = home.identity();
    assert_eq!(expected.kind, "windows");
    assert_eq!(expected.volume_serial, metadata.identity.volume.to_string());
    assert_eq!(expected.file_index, metadata.identity.index.to_string());
    assert_eq!(home.pin().filesystem().unwrap(), "NTFS");
}

#[test]
fn windows_link_count_follows_path_identity_check() {
    for append in [true, false] {
        let home = Home::new();
        let session = home.open(&RELEASE).unwrap();
        let leaf = home.path.join("notes/entry.md");
        let alias = home.path.join("alias.md");
        fs::write(&leaf, b"original").unwrap();
        let (source, link) = (leaf.clone(), alias.clone());
        AFTER_FILE_PATH_CHECK.set(Some(Box::new(move || fs::hard_link(source, link).unwrap())));

        if append {
            expect_error(session.append("notes/entry.md", b"next", 1024), "unsafe_path");
            assert_eq!(fs::read(&leaf).unwrap(), b"original");
        } else {
            let walked = walk(&home.pin(), "notes", 3).unwrap();
            assert!(walked.paths.is_empty());
            assert_eq!(walked.entries.len(), 1);
            assert_eq!(walked.entries[0].path, "notes/entry.md");
        }
        assert_eq!(fs::read(alias).unwrap(), b"original");
        session.close().unwrap();
    }
}

#[test]
fn windows_refuses_restore_cleanup() {
    let home = Home::new();
    fs::write(home.path.join("notes/new.md"), b"new").unwrap();
    expect_error(cleanup(&home.pin(), &["MEMORY.md".into()], &[], &RELEASE), "unsupported");
    assert_eq!(fs::read(home.path.join("notes/new.md")).unwrap(), b"new");
}

#[test]
fn windows_open_admits_only_local_ntfs() {
    let home = Home::new();
    for filesystem in [Some("ReFS"), Some("FAT32"), Some("exFAT"), None] {
        let volume = |_: &Directory| platform::require_local_ntfs(|| Ok(false), || {
            filesystem.map(str::to_owned).ok_or_else(|| io::Error::other("filesystem query failed"))
        });
        let steps = Steps { verify_volume: &volume, ..RELEASE };
        expect_error(home.open(&steps), "unsafe_root");
    }
    for remote in [Some(true), None] {
        let volume = |_: &Directory| platform::require_local_ntfs(
            || remote.ok_or_else(|| io::Error::other("remote query failed")),
            || panic!("remote or unproved volume reached the filesystem query"),
        );
        let steps = Steps { verify_volume: &volume, ..RELEASE };
        expect_error(home.open(&steps), "unsafe_root");
    }
    home.open(&RELEASE).unwrap().close().unwrap();
}

#[test]
fn windows_directory_flush_diagnostics_only() {
    platform::directory_flush_diagnostics(&Home::new().path);
}

#[test]
fn windows_remote_volume_query_on_smb_loopback() {
    let (Some(local), Some(remote)) = (std::env::var_os("BYOK_NTFS_SMB_LOCAL"), std::env::var_os("BYOK_NTFS_SMB_SHARE")) else {
        assert!(std::env::var_os("BYOK_REQUIRE_SMB_LOOPBACK_TEST").is_none());
        return;
    };
    let scratch = tempfile::tempdir_in(&local).unwrap();
    let home = scratch.path();
    let real = Directory::absolute(home).unwrap();
    assert!(!real.is_remote().unwrap());
    let remote = Path::new(&remote).join(home.file_name().unwrap());
    let share = Directory::absolute(&remote).unwrap();
    assert!(share.is_remote().unwrap());
    assert_eq!(share.filesystem().unwrap(), "NTFS");
    let relative = crate::protocol::RootIdentity::from_native(real.metadata().unwrap().identity);
    expect_error(open(&remote, remote.parent().unwrap(), relative, &RELEASE), "unsafe_root");
    println!("SMB loopback reports NTFS and fails pinned-handle volume admission");
}

#[test]
fn windows_final_directory_name_normalization() {
    for (source, expected) in [(r"\\?\C:\Root\Home", r"C:\Root\Home"), (r"\\?\C:\", r"C:\"), (r"\\?\UNC\Server\Share\Root", r"\\Server\Share\Root")] {
        assert_eq!(platform::normalize_final_name(source).unwrap(), Path::new(expected));
    }
    for source in [r"C:\Root", r"\\?\C:relative", r"\\?\Volume{unknown}\Root"] {
        expect_error(platform::normalize_final_name(source), "root_resolution_failed");
    }
}

#[test]
fn windows_open_with_junction_fixtures() {
    for placement in ["ordinary", "root", "ancestor", "notes", ".byok"] {
        let home = Home::new();
        let outside = outside(&home);
        let resolved = home.identity();
        match placement {
            "root" => {
                let link = home.base.join("junction-home");
                junction(&link, &outside);
                expect_error(open(&link, &home.base, identity(&outside), &RELEASE), "unsafe_root");
            }
            "ancestor" => {
                let link = home.base.join("junction-parent");
                let parent = home.path.parent().unwrap();
                junction(&link, parent);
                let requested = link.join("agent");
                let active = open(&requested, &home.base, resolved, &RELEASE).unwrap();
                let pinned = Directory::absolute(&requested).unwrap();
                let names = platform::final_paths(&requested, parent, &pinned).unwrap();
                assert_eq!(platform::absolute_stat(&names.0, true).unwrap().identity, pinned.metadata().unwrap().identity);
                assert_eq!(crate::barrier::selected_chain(&names.0, &names.1).unwrap().len(), 2);
                mutate(&active, "replace", "MEMORY.md", &revision(b"old")).unwrap();
                assert_eq!(fs::read(home.path.join("MEMORY.md")).unwrap(), b"next");
            }
            "ordinary" => {
                let active = home.open(&RELEASE).unwrap();
                mutate(&active, "replace", "MEMORY.md", &revision(b"old")).unwrap();
                assert_eq!(fs::read(home.path.join("MEMORY.md")).unwrap(), b"next");
            }
            dir => {
                let link = home.path.join(dir);
                fs::remove_dir(&link).unwrap();
                junction(&link, &outside);
                let active = home.open(&RELEASE).unwrap();
                refuse_inside(&home, &active, dir);
            }
        }
        unchanged(&outside);
    }
}

fn refuse_inside(home: &Home, active: &crate::session::Session<'_>, dir: &str) {
    for op in ["read", "replace", "delete", "append", "observe"] {
        expect_error(mutate(active, op, &format!("{dir}/entry.md"), &revision(b"outside")), "unsafe_path");
    }
    expect_error(walk(&home.pin(), dir, 8), "unsafe_path");
}

#[test]
fn windows_reparse_parent_swap_cannot_touch_outside_sentinel() {
    let home = Home::new();
    let outside = outside(&home);
    let active = home.open(&RELEASE).unwrap();
    fs::rename(home.path.join("notes"), home.path.join("notes-real")).unwrap();
    junction(&home.path.join("notes"), &outside);
    refuse_inside(&home, &active, "notes");
    unchanged(&outside);
}

fn leaf_swap(make: impl FnOnce(&Path, &Path)) {
    let home = Home::new();
    let outside = outside(&home);
    let active = home.open(&RELEASE).unwrap();
    let entry = home.path.join("notes/entry.md");
    fs::write(&entry, b"inside").unwrap();
    assert!(active.read("notes/entry.md", 1024).unwrap().exists);
    fs::remove_file(&entry).unwrap();
    make(&entry, &outside);
    refuse_inside(&home, &active, "notes");
    unchanged(&outside);
}

#[test]
fn windows_reparse_leaf_swap_cannot_touch_outside_sentinel() {
    leaf_swap(junction);
}

#[test]
fn windows_reparse_swaps_with_symlinks() {
    use std::os::windows::fs::{symlink_dir, symlink_file};
    leaf_swap(|entry, outside| symlink_file(outside.join("entry.md"), entry).unwrap());
    leaf_swap(|entry, outside| symlink_dir(outside, entry).unwrap());
    let home = Home::new();
    let outside = outside(&home);
    let active = home.open(&RELEASE).unwrap();
    fs::rename(home.path.join("notes"), home.path.join("notes-real")).unwrap();
    symlink_dir(&outside, home.path.join("notes")).unwrap();
    refuse_inside(&home, &active, "notes");
    unchanged(&outside);
    drop(active);
    let root = home.base.join("symlink-root");
    symlink_dir(&outside, &root).unwrap();
    expect_error(open(&root, &home.base, identity(&outside), &RELEASE), "unsafe_root");
    unchanged(&outside);
}

#[test]
fn windows_pinned_home_swap_cannot_redirect_writes() {
    let home = Home::new();
    let outside = outside(&home);
    let active = home.open(&RELEASE).unwrap();
    let moved = home.path.with_file_name("moved");
    let pinned = match fs::rename(&home.path, &moved) {
        Ok(()) => { junction(&home.path, &outside); &moved }
        Err(error) if matches!(error.raw_os_error(), Some(5 | 32)) => &home.path,
        Err(error) => panic!("unexpected rename refusal: {error:?}"),
    };
    mutate(&active, "replace", "notes/entry.md", &revision(b"")).unwrap();
    assert_eq!(fs::read(pinned.join("notes/entry.md")).unwrap(), b"next");
    unchanged(&outside);
}

#[test]
fn windows_memory_result_barrier_fails_closed_on_ntfs() {
    for operation in ["replace", "delete"] {
        for existing in [false, true] {
            if operation == "delete" && !existing { continue; }
            let home = Home::new();
            let target = home.path.join("notes/entry.md");
            let base = if existing { fs::write(&target, b"old").unwrap(); b"old".as_slice() } else { b"" };
            let armed = Cell::new(false);
            let observations = RefCell::new(Vec::new());
            let directory_sync = |dir: &Directory| {
                let start = std::time::Instant::now();
                let result = dir.sync();
                if armed.get() { observations.borrow_mut().push((result.as_ref().err().map(io::Error::raw_os_error), start.elapsed())); }
                result
            };
            let steps = Steps { sync_directory: &directory_sync, ..RELEASE };
            let active = home.open(&steps).unwrap();
            assert_eq!(home.pin().filesystem().unwrap(), "NTFS");
            armed.set(true);
            let mutation = mutate(&active, operation, "notes/entry.md", &revision(base));
            if operation == "delete" { assert!(!target.exists()); } else { assert_eq!(fs::read(&target).unwrap(), b"next"); }
            let observations = observations.borrow();
            assert!(!observations.is_empty());
            if observations.iter().any(|(result, _)| result.is_some()) { expect_error(mutation, "io_failure"); } else { mutation.unwrap(); }
            println!("NTFS {operation} existing={existing} directory barriers {observations:?}");
        }
    }
}

#[test]
fn windows_append_runs_real_barriers_on_ntfs() {
    for existing in [false, true] {
        let home = Home::new();
        let target = home.path.join("notes/log.md");
        if existing { fs::write(&target, b"old").unwrap(); }
        let armed = Cell::new(false);
        let order = RefCell::new(Vec::new());
        let directory_sync = |dir: &Directory| { if armed.get() { order.borrow_mut().push("parent"); } dir.sync() };
        let file_sync = |file: &fs::File| { if armed.get() { order.borrow_mut().push("file"); } platform::sync_file(file) };
        let steps = Steps { sync_directory: &directory_sync, sync_file: &file_sync, ..RELEASE };
        let active = home.open(&steps).unwrap();
        armed.set(true);
        active.append("notes/log.md", b"+new", 1024).unwrap();
        assert_eq!(fs::read(&target).unwrap(), if existing { b"old+new".as_slice() } else { b"+new" });
        assert_eq!(*order.borrow(), if existing { &["file"][..] } else { &["file", "parent"][..] });
    }
}

#[test]
fn windows_home_chain_probe_diagnostics_only() {
    let fixture = Home::new();
    let pinned = fixture.pin();
    let (home, ancestor) = platform::final_paths(&fixture.path, &fixture.base, &pinned).unwrap();
    for (depth, path) in crate::barrier::selected_chain(&home, &ancestor).unwrap().iter().enumerate() {
        let root = Directory::absolute(path).unwrap();
        let start = std::time::Instant::now();
        let flush = root.sync();
        println!("NTFS directory depth={depth} volume={} flush={flush:?} elapsed={:?}", root.metadata().unwrap().identity.volume, start.elapsed());
        if depth == 0 { flush.unwrap(); }
    }
}
