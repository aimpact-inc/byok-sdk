use std::{cell::Cell, fs, io, os::unix::fs::symlink, path::Path};

use rustix::fs as unix;
use rustix::io::Errno;

use crate::barrier::{RELEASE, Steps, root_barrier};
use crate::platform::{self, Directory};
use crate::tree::verified_child;

use super::{Home, expect_error, identity, mutate, open, revision};

#[test]
fn darwin_root_identity_matches_libuv_unsigned_device_widening() {
    let fixture = Home::new();
    let mut stat = unix::stat(&fixture.path).unwrap();
    stat.st_dev = -1;
    stat.st_ino = 42;
    let metadata = platform::metadata_from_stat(stat);
    let identity = crate::protocol::RootIdentity::from_native(metadata.identity);
    assert_eq!(identity.dev, "18446744073709551615");
    assert_eq!(identity.ino, "42");
    assert!(identity.valid());
}

#[test]
fn darwin_root_volume_binds_fstatfs() {
    let home = Home::new();
    home.pin().verify_volume().unwrap();
    home.open(&RELEASE).unwrap().close().unwrap();
}

#[test]
fn darwin_open_refuses_nonlocal_or_unproved_volume() {
    let home = Home::new();
    for failure in [io::ErrorKind::Unsupported, io::ErrorKind::Other] {
        let volume = |_: &Directory| Err(io::Error::from(failure));
        let steps = Steps { verify_volume: &volume, ..RELEASE };
        expect_error(home.open(&steps), "unsafe_root");
    }
}

#[test]
fn darwin_open_refuses_real_nonlocal_mount() {
    if std::env::var_os("BYOK_REQUIRE_DARWIN_NONLOCAL_VOLUME").is_none() { return; }
    let mount = Path::new("/System/Volumes/Data/home");
    const MNT_LOCAL: u32 = 0x1000;
    let filesystem = unix::fstatfs(fs::File::open(mount).unwrap()).unwrap();
    assert_eq!(filesystem.f_flags & MNT_LOCAL, 0, "fixture must be a non-local mount");
    let pinned = Directory::absolute(mount).unwrap();
    assert!(pinned.verify_volume().is_err());
    expect_error(open(mount, mount.parent().unwrap(), identity(mount), &RELEASE), "unsafe_root");
}

#[test]
fn darwin_strict_sync_primitive() {
    let home = Home::new();
    let file = fs::OpenOptions::new().write(true).open(home.path.join("MEMORY.md")).unwrap();
    let calls = Cell::new(0);
    platform::full_sync_with(|| {
        calls.set(calls.get() + 1);
        if calls.get() == 1 { return Err(Errno::INTR); }
        unix::fcntl_fullfsync(&file)
    }).unwrap();
    assert_eq!(calls.get(), 2);
    for error in [Errno::NOTSUP, Errno::INVAL, Errno::PERM, Errno::IO] {
        let calls = Cell::new(0);
        let actual = platform::full_sync_with(|| { calls.set(calls.get() + 1); Err(error) }).unwrap_err();
        assert_eq!(actual.raw_os_error(), Some(error.raw_os_error()));
        assert_eq!(calls.get(), 1);
    }
    platform::sync_file(&file).unwrap();
    home.pin().sync().unwrap();
    println!("F_FULLFSYNC accepted on the native fixture file and directory");
}

#[test]
fn root_barrier_refuses_noncanonical_root_symlink() {
    let home = Home::new();
    let linked = home.base.join("link");
    symlink(home.path.parent().unwrap(), &linked).unwrap();
    let steps = Steps { sync_directory: &|_: &Directory| panic!("a noncanonical root reached the barrier"), ..RELEASE };
    for root in [linked.clone(), linked.join("agent")] {
        let input = serde_json::to_vec(&serde_json::json!({"root":root})).unwrap();
        assert_eq!(root_barrier(input.as_slice(), &steps), Err("root_barrier_noncanonical"));
    }
}

#[test]
fn darwin_real_nested_mount_and_ancestor_refusal() {
    if std::env::var_os("BYOK_REQUIRE_DARWIN_NONLOCAL_VOLUME").is_none() { return; }
    let system = Directory::absolute(Path::new("/")).unwrap();
    let mount = Directory::absolute(Path::new("/dev")).unwrap();
    assert_ne!(system.metadata().unwrap().identity.volume, mount.metadata().unwrap().identity.volume);
    expect_error(verified_child(&system, std::ffi::OsStr::new("dev")), "unsafe_path");
    expect_error(crate::tree::walk(&system, "dev", 3), "unsafe_path");
    // `/dev` on the runner rejects local ADMISSION first if it fails MNT_LOCAL.
    // Inject the later volume-boundary case using the real device comparison.
    let flush = |_: &Directory| panic!("cross-volume selected ancestor reached a barrier");
    let steps = Steps { sync_directory: &flush, ..RELEASE };
    expect_error(crate::barrier::open_chain(Path::new("/dev"), Path::new("/"), &mount, &steps), "ancestor_volume_mismatch");
}

#[test]
fn pinned_root_parent_and_leaf_symlink_swaps_cannot_touch_outside_sentinel() {
    for placement in ["root", "parent", "leaf"] {
        let home = Home::new();
        let outside = home.base.join("outside");
        let sentinel = outside.join("entry.md");
        fs::create_dir(&outside).unwrap();
        fs::write(&sentinel, b"outside").unwrap();
        let before = home.identity();
        match placement {
            "root" => {
                fs::rename(&home.path, home.path.with_file_name("moved")).unwrap();
                symlink(&outside, &home.path).unwrap();
                expect_error(open(&home.path, &home.base, before, &RELEASE), "unsafe_root");
            }
            "parent" => {
                let active = home.open(&RELEASE).unwrap();
                fs::rename(home.path.join("notes"), home.path.join("notes-real")).unwrap();
                symlink(&outside, home.path.join("notes")).unwrap();
                expect_error(mutate(&active, "replace", "notes/entry.md", &revision(b"outside")), "unsafe_path");
            }
            _ => {
                let active = home.open(&RELEASE).unwrap();
                let entry = home.path.join("notes/entry.md");
                fs::write(&entry, b"inside").unwrap();
                assert!(active.read("notes/entry.md", 1024).unwrap().exists);
                fs::remove_file(&entry).unwrap();
                symlink(&sentinel, &entry).unwrap();
                expect_error(mutate(&active, "replace", "notes/entry.md", &revision(b"inside")), "unsafe_path");
            }
        }
        assert_eq!(fs::read(&sentinel).unwrap(), b"outside");
    }
}
