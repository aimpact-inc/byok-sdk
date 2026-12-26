use std::{fs, os::unix::fs::symlink};

use crate::barrier::RELEASE;
use crate::protocol::WalkEntry;
use crate::restore::cleanup;
use crate::tree::walk;

use super::{Home, expect_error, mutate, revision};

#[test]
fn nested_mount_refuses_operations_and_cleanup() {
    use crate::platform::absolute_stat;
    use crate::tree::REFUSED_VOLUME_ENTRY;
    for (mounted, leaf) in [("notes", "notes/sub/entry.md"), ("notes/sub", "notes/sub/entry.md"),
        ("notes/sub/entry.md", "notes/sub/entry.md")] {
        let home = Home::new();
        fs::create_dir(home.path.join("notes/sub")).unwrap();
        fs::write(home.path.join(leaf), b"mount sentinel").unwrap();
        let session = home.open(&RELEASE).unwrap();
        let id = absolute_stat(&home.path.join(mounted), false).unwrap().identity;
        REFUSED_VOLUME_ENTRY.set(Some(id));
        for op in ["read", "observe", "replace", "delete", "append"] {
            expect_error(mutate(&session, op, leaf, &revision(b"mount sentinel")), "unsafe_path");
        }
        expect_error(walk(&home.pin(), "notes", 512), "unsafe_path");
        expect_error(cleanup(&home.pin(), &["MEMORY.md".into()], &[], &RELEASE), "unsafe_path");
        assert_eq!(fs::read(home.path.join(leaf)).unwrap(), b"mount sentinel");
        REFUSED_VOLUME_ENTRY.set(None);
    }
}

fn clean(home: &Home, entries: &[WalkEntry], paths: &[&str]) -> usize {
    let files = std::iter::once("MEMORY.md").chain(paths.iter().copied()).map(str::to_owned).collect::<Vec<_>>();
    cleanup(&home.pin(), &files, entries, &RELEASE).unwrap().deleted
}

#[test]
fn walk_records_everything_it_sees_and_lists_the_same_files() {
    let home = Home::new();
    let notes = home.path.join("notes");
    fs::create_dir(notes.join("sub")).unwrap();
    fs::write(notes.join("sub/a.md"), "listed").unwrap();
    fs::write(notes.join("linked.md"), "two links").unwrap();
    fs::hard_link(notes.join("linked.md"), home.base.join("other")).unwrap();
    fs::create_dir(notes.join("con")).unwrap();
    fs::write(notes.join("con/not-seen.md"), "not entered").unwrap();
    fs::write(notes.join("con.md"), "not listed").unwrap();
    let _other = std::os::unix::net::UnixListener::bind(notes.join("nul.md")).unwrap();
    let result = walk(&home.pin(), "notes", 512).unwrap();
    assert_eq!(result.paths, ["notes/sub/a.md"]);
    let entries: Vec<_> = result.entries.iter().map(|entry| (entry.path.as_str(), entry.kind.as_str())).collect();
    assert_eq!(entries, [("notes/con", "opaque-directory"), ("notes/con.md", "file"), ("notes/linked.md", "file"),
        ("notes/nul.md", "other"), ("notes/sub", "directory"), ("notes/sub/a.md", "file")]);
}

#[test]
fn cleanup_deletes_only_changes_to_the_record() {
    let home = Home::new();
    let notes = home.path.join("notes");
    let outside = home.base.join("sentinel");
    fs::write(&outside, b"outside").unwrap();
    for dir in ["sub", "many", "retyped-directory", "con"] {
        fs::create_dir(notes.join(dir)).unwrap();
    }
    for path in ["kept.md", "sub/kept.md", "old.json", "retyped.md", "gained-link.md", "con/opaque.md", "case.md"] {
        fs::write(notes.join(path), path).unwrap();
    }
    fs::hard_link(&outside, notes.join("linked.md")).unwrap();
    let record = walk(&home.pin(), "notes", 512).unwrap();
    for path in ["new.md", "data.json", "con/also-opaque.md"] { fs::write(notes.join(path), path).unwrap(); }
    fs::write(notes.join("not-utf8.md"), [0xff, 0xfe]).unwrap();
    fs::write(notes.join("big.md"), vec![b'x'; crate::session::MAX_LOCAL_LOG + 1]).unwrap();
    fs::create_dir_all(notes.join("tree/below")).unwrap();
    fs::write(notes.join("tree/below/a.txt"), b"new").unwrap();
    for index in 0..513 { fs::write(notes.join(format!("many/n{index}.md")), b"new").unwrap(); }
    symlink(&outside, notes.join("link.md")).unwrap();
    symlink(&home.base, notes.join("sub/link")).unwrap();
    let _other = std::os::unix::net::UnixListener::bind(notes.join("pipe.md")).unwrap();
    fs::hard_link(notes.join("gained-link.md"), home.base.join("second")).unwrap();
    fs::remove_file(notes.join("retyped.md")).unwrap();
    fs::create_dir(notes.join("retyped.md")).unwrap();
    fs::remove_dir(notes.join("retyped-directory")).unwrap();
    fs::write(notes.join("retyped-directory"), b"retyped").unwrap();
    let case_sensitive = !notes.join("CASE.md").exists();
    if case_sensitive { fs::write(notes.join("CASE.md"), b"new").unwrap(); }
    assert_eq!(clean(&home, &record.entries, &["notes/kept.md", "notes/sub/kept.md", "notes/gained-link.md", "notes/case.md"]), 524 + usize::from(case_sensitive));
    for path in ["new.md", "not-utf8.md", "data.json", "big.md", "tree", "link.md", "sub/link", "pipe.md", "gained-link.md", "retyped.md", "retyped-directory"] {
        assert!(fs::symlink_metadata(notes.join(path)).is_err(), "{path} still exists");
    }
    assert_eq!(fs::read_dir(notes.join("many")).unwrap().count(), 0);
    assert_eq!(fs::read(&outside).unwrap(), b"outside");
    assert_eq!(fs::read(home.base.join("second")).unwrap(), b"gained-link.md");
    assert!(home.path.join("MEMORY.md").exists());
    for path in ["kept.md", "sub/kept.md", "old.json", "con/opaque.md", "con/also-opaque.md", "case.md"] {
        assert_eq!(fs::read(notes.join(path)).unwrap(), path.as_bytes());
    }
    assert!(notes.join("linked.md").exists());
}

#[test]
fn cleanup_preserves_opaque_directory_after_its_case_pair_goes() {
    let home = Home::new();
    let notes = home.path.join("notes");
    fs::create_dir(notes.join("pair")).unwrap();
    if notes.join("PAIR").exists() {
        assert!(std::env::var_os("BYOK_HELPER_FIXTURES").is_none(), "CI case-sensitive fixture folds case");
        return;
    }
    fs::create_dir(notes.join("PAIR")).unwrap();
    fs::write(notes.join("pair/held.md"), b"opaque").unwrap();
    let record = walk(&home.pin(), "notes", 512).unwrap();
    fs::remove_dir(notes.join("PAIR")).unwrap();
    assert_eq!(clean(&home, &record.entries, &[]), 0);
    assert_eq!(fs::read(notes.join("pair/held.md")).unwrap(), b"opaque");
}

#[test]
fn cleanup_clears_wrong_root_entry_types() {
    let home = Home::new();
    let outside = home.base.join("sentinel");
    let notes = home.path.join("notes");
    let memory = home.path.join("MEMORY.md");
    fs::write(&outside, b"outside").unwrap();
    fs::remove_file(&memory).unwrap();
    fs::remove_dir(&notes).unwrap();
    symlink(&outside, &memory).unwrap();
    symlink(&home.base, &notes).unwrap();
    assert_eq!(clean(&home, &[], &[]), 2);
    assert!(fs::symlink_metadata(&memory).is_err());
    assert!(fs::symlink_metadata(&notes).is_err());
    assert_eq!(fs::read(&outside).unwrap(), b"outside");
    fs::create_dir(&memory).unwrap();
    fs::write(memory.join("stray"), b"stray").unwrap();
    fs::write(&notes, b"wrong type").unwrap();
    assert_eq!(clean(&home, &[], &[]), 2);
    assert_eq!(clean(&home, &[], &[]), 0);
}

#[test]
fn cleanup_takes_only_exact_names_in_the_home_root() {
    let home = Home::new();
    if home.path.join("Notes").exists() {
        assert!(std::env::var_os("BYOK_HELPER_FIXTURES").is_none(), "CI case-sensitive fixture folds case");
        return;
    }
    fs::create_dir(home.path.join("Notes")).unwrap();
    fs::write(home.path.join("Notes/older.md"), "keep").unwrap();
    fs::write(home.path.join("memory.md"), "keep").unwrap();
    assert_eq!(clean(&home, &[], &[]), 0);
    assert!(home.path.join("Notes/older.md").exists());
    assert!(home.path.join("memory.md").exists());
}

#[test]
fn cleanup_refuses_invalid_record() {
    let home = Home::new();
    fs::write(home.path.join("notes/new.md"), b"new").unwrap();
    let root = home.pin();
    for (files, entries) in [
        (vec!["notes/kept.md"], vec![("notes/kept.md", "file")]),
        (vec!["MEMORY.md", "MEMORY.md"], vec![]),
        (vec!["MEMORY.md", "notes/kept.md"], vec![]),
        (vec!["MEMORY.md", "notes/kept.md"], vec![("notes/kept.md", "directory")]),
        (vec!["MEMORY.md"], vec![("other/kept.md", "file")]),
        (vec!["MEMORY.md"], vec![("notes/kept.md", "symlink")]),
        (vec!["MEMORY.md"], vec![("notes/kept.md", "file"), ("notes/kept.md", "file")]),
    ] {
        let files = files.into_iter().map(str::to_owned).collect::<Vec<_>>();
        let entries = entries.into_iter().map(|(path, kind)| WalkEntry { path: path.to_owned(), kind: kind.to_owned() }).collect::<Vec<_>>();
        expect_error(cleanup(&root, &files, &entries, &RELEASE), "invalid_request");
    }
    assert_eq!(fs::read(home.path.join("notes/new.md")).unwrap(), b"new");
}
