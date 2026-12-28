use std::{fs, path::Path};

use crate::barrier::RELEASE;
use crate::session::revision;
use crate::tree::{portable_segment, walk};

use super::{Home, expect_error, mutate};

#[test]
fn portable_segment_refuses_windows_alias_names() {
    for name in ["CON", "con", "CON.md", "nul.x.md", "Aux", "prn.txt", "COM0", "com9.md", "LPT5", "lpt0.md", "COM¹", "CONIN$", "conout$.md", "con .md", "MEMORY.md:x", "a.md:s", "a:b", "x.", "notes.", "a.md.", "a ", "a.md "] {
        assert!(!portable_segment(name), "{name:?}");
    }
    for name in ["CONSOLE.md", "COM10", "LPT", "com.md", "x.md", "nul-x.md", "auxiliary.md", "a.b", ".byok", "MEMORY.md"] {
        assert!(portable_segment(name), "{name:?}");
    }
}

#[test]
fn requests_refuse_windows_alias_names() {
    let home = Home::new();
    let session = home.open(&RELEASE).unwrap();
    for path in ["MEMORY.md:x", "notes/a.md:s", "notes/CON.md", "notes/con", "notes/nul.x.md", "notes/x./a.md", "notes/a.md.", "notes/a "] {
        for operation in ["read", "replace", "delete", "append"] {
            expect_error(mutate(&session, operation, path, &revision(b"")), "invalid_request");
        }
        expect_error(walk(&home.pin(), path, 8), "invalid_request");
    }
}

fn assert_entry(path: &Path) {
    let name = path.file_name().unwrap();
    assert!(fs::read_dir(path.parent().unwrap()).unwrap().any(|entry| entry.unwrap().file_name() == name));
}

#[test]
fn walk_leaves_out_windows_alias_names() {
    let home = Home::new();
    let notes = home.path.join("notes");
    let dotted = notes.join("x.");
    fs::create_dir(&dotted).unwrap();
    for name in ["CON.md", "nul.x.md", "trailing.md.", "plain.md", "x./inner.md"] {
        let path = notes.join(name);
        fs::write(&path, "entry").unwrap();
        assert_entry(&path);
    }
    assert_entry(&dotted);
    let root = home.pin();
    let result = walk(&root, "notes", 5).unwrap();
    assert_eq!(result.paths, ["notes/plain.md"]);
    assert_eq!(result.entries.len(), 5);
    expect_error(walk(&root, "notes", 4), "entry_limit");
    for name in ["CON.md", "nul.x.md", "trailing.md.", "x./inner.md"] {
        fs::remove_file(notes.join(name)).unwrap();
    }
    fs::remove_dir(dotted).unwrap();
}

#[test]
fn names_that_differ_only_in_case_are_refused() {
    let home = Home::new();
    let notes = home.path.join("notes");
    fs::write(notes.join("Upper.md"), b"upper").unwrap();
    fs::create_dir(notes.join("Dir")).unwrap();
    fs::write(notes.join("Dir/a.md"), b"nested").unwrap();
    let folds_case = notes.join("UPPER.md").exists();
    let mut refused = vec!["notes/upper.md", "notes/UPPER.md", "notes/dir/a.md", "notes/DIR/a.md"];
    if !folds_case {
        fs::write(notes.join("upper.md"), b"lower").unwrap();
        refused.push("notes/Upper.md");
    }
    let active = home.open(&RELEASE).unwrap();
    for path in refused {
        for op in ["read", "replace", "delete", "append"] {
            expect_error(mutate(&active, op, path, &revision(b"")), "unsafe_path");
        }
    }
    let mut wanted = vec!["notes/Dir/a.md"];
    if folds_case {
        assert!(active.read("notes/Upper.md", 1024).unwrap().exists);
        wanted.push("notes/Upper.md");
    }
    assert_eq!(walk(&home.pin(), "notes", 8).unwrap().paths, wanted);
    assert_eq!(fs::read(notes.join("Upper.md")).unwrap(), b"upper");
    assert_eq!(fs::read(notes.join("Dir/a.md")).unwrap(), b"nested");
}

#[test]
fn hard_linked_files_are_refused_and_left_out_of_walk() {
    let home = Home::new();
    let outside = home.base.join("outside.md");
    let notes = home.path.join("notes");
    fs::write(&outside, b"outside").unwrap();
    fs::write(notes.join("first.md"), b"twin").unwrap();
    fs::write(notes.join("plain.md"), b"plain").unwrap();
    fs::hard_link(&outside, notes.join("linked.md")).unwrap();
    fs::hard_link(notes.join("first.md"), notes.join("second.md")).unwrap();
    let active = home.open(&RELEASE).unwrap();
    for (leaf, bytes) in [("linked.md", b"outside".as_slice()), ("first.md", b"twin"), ("second.md", b"twin")] {
        for op in ["read", "replace", "delete", "append"] {
            expect_error(mutate(&active, op, &format!("notes/{leaf}"), &revision(bytes)), "unsafe_path");
        }
    }
    assert_eq!(walk(&home.pin(), "notes", 4).unwrap().paths, ["notes/plain.md"]);
    expect_error(walk(&home.pin(), "notes", 3), "entry_limit");
    assert_eq!(fs::read(&outside).unwrap(), b"outside");
    let mut files: Vec<_> = fs::read_dir(notes).unwrap().map(|entry| entry.unwrap().file_name()).collect();
    files.sort_unstable();
    assert_eq!(files, ["first.md", "linked.md", "plain.md", "second.md"]);
}

#[test]
fn colon_names_are_refused_and_left_out_of_walk() {
    let home = Home::new();
    let notes = home.path.join("notes");
    fs::write(notes.join("plain.md"), b"plain").unwrap();
    fs::write(notes.join("plain.md:hidden"), b"hidden").unwrap();
    assert_eq!(fs::read(notes.join("plain.md:hidden")).unwrap(), b"hidden");
    let active = home.open(&RELEASE).unwrap();
    for op in ["read", "replace", "delete", "append"] {
        expect_error(mutate(&active, op, "notes/plain.md:hidden", &revision(b"")), "invalid_request");
    }
    assert_eq!(walk(&home.pin(), "notes", 8).unwrap().paths, ["notes/plain.md"]);
    assert_eq!(fs::read(notes.join("plain.md")).unwrap(), b"plain");
}
