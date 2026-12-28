use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::File;

use serde::Serialize;

use crate::platform::{self, Access, Directory, Kind, Metadata};
use crate::protocol::{EntryKind, Failure, WalkEntry};
use crate::temporary::is_reserved;

pub(crate) const MAX_WALK: i64 = 512;

pub(crate) fn valid_path(path: &str) -> bool {
    !path.is_empty() && path.len() <= 1024
        && path.split('/').all(|name| valid_segment(name) && portable_segment(name) && !is_reserved(name))
}

fn valid_segment(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['\0', '/', '\\'])
}

pub(crate) fn portable_segment(name: &str) -> bool {
    if name.contains(':') || name.ends_with(['.', ' ']) {
        return false;
    }
    let base = name.split('.').next().unwrap_or_default().trim_end_matches(' ').to_uppercase();
    if matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") {
        return false;
    }
    let suffix = base.strip_prefix("COM").or_else(|| base.strip_prefix("LPT"));
    !matches!(suffix, Some("0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
}

pub(crate) struct Parent<'a> {
    root: &'a Directory,
    children: Vec<Directory>,
}

impl<'a> Parent<'a> {
    pub fn open(root: &'a Directory, relative: &'a str) -> Result<(Self, &'a OsStr), Failure> {
        let mut parent = Self { root, children: Vec::new() };
        let mut segments = relative.split('/').enumerate().peekable();
        loop {
            let (index, name) = segments.next().expect("validated path has a segment");
            if index > 0 {
                require_unique(parent.directory(), name)?;
            }
            let name = OsStr::new(name);
            if segments.peek().is_none() {
                return Ok((parent, name));
            }
            let child = verified_child(parent.directory(), name)?;
            parent.children.push(child);
        }
    }

    pub fn directory(&self) -> &Directory {
        self.children.last().unwrap_or(self.root)
    }
}

impl Drop for Parent<'_> {
    fn drop(&mut self) {
        while self.children.pop().is_some() {}
    }
}

fn require_unique(parent: &Directory, name: &str) -> Result<(), Failure> {
    let folded = name.to_ascii_lowercase();
    for entry in parent.entries().map_err(|_| Failure::io())? {
        if entry.name != name && entry.name.to_string_lossy().eq_ignore_ascii_case(&folded) {
            return Err(Failure::unsafe_path());
        }
    }
    Ok(())
}

pub(crate) fn verified_child(parent: &Directory, name: &OsStr) -> Result<Directory, Failure> {
    let before = platform::missing(parent.stat(name)).map_err(|_| Failure::io())?.ok_or_else(Failure::not_found)?;
    if before.kind != Kind::Directory {
        return Err(Failure::unsafe_path());
    }
    require_volume(parent, before)?;
    let child = parent.child(name).map_err(|_| Failure::unsafe_path())?;
    verify_after_open(parent, name, before, child.metadata())?;
    Ok(child)
}

pub(crate) fn require_volume(parent: &Directory, entry: Metadata) -> Result<(), Failure> {
    if cfg!(windows) {
        // Windows admits local NTFS and the type checks reject volume mount points.
        return Ok(());
    }
    let parent = parent.metadata().map_err(|_| Failure::io())?;
    #[cfg(all(test, target_os = "macos"))]
    if REFUSED_VOLUME_ENTRY.get() == Some(entry.identity) {
        return Err(Failure::unsafe_path());
    }
    if parent.identity.volume != entry.identity.volume {
        return Err(Failure::unsafe_path());
    }
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
thread_local! {
    pub(crate) static REFUSED_VOLUME_ENTRY: std::cell::Cell<Option<platform::Identity>> = const { std::cell::Cell::new(None) };
}

#[cfg(all(test, windows))]
type FilePathCheckHook = Box<dyn FnOnce()>;

#[cfg(all(test, windows))]
thread_local! {
    pub(crate) static AFTER_FILE_PATH_CHECK: std::cell::Cell<Option<FilePathCheckHook>> = const { std::cell::Cell::new(None) };
}

fn verify_after_open(parent: &Directory, name: &OsStr, before: Metadata, after: std::io::Result<Metadata>) -> Result<Metadata, Failure> {
    let after = after.map_err(|_| Failure::unsafe_path())?;
    let post = parent.stat(name).map_err(|_| Failure::unsafe_path())?;
    if after.kind != before.kind || post.kind != before.kind || !before.same_file(after) || !before.same_file(post) {
        return Err(Failure::unsafe_path());
    }
    #[cfg(all(test, windows))]
    if before.kind == Kind::File && let Some(hook) = AFTER_FILE_PATH_CHECK.take() {
        hook();
    }
    Ok(after)
}

fn open_existing(parent: &Directory, name: &OsStr, access: Access) -> Result<Option<(File, Metadata)>, Failure> {
    let Some(before) = platform::missing(parent.stat(name)).map_err(|_| Failure::io())? else { return Ok(None); };
    if before.kind != Kind::File {
        return Err(Failure::unsafe_path());
    }
    require_volume(parent, before)?;
    let file = parent.file(name, access).map_err(|_| Failure::unsafe_path())?;
    let after = verify_after_open(parent, name, before, platform::file_metadata(&file))?;
    Ok(Some((file, after)))
}

pub(crate) fn open_single_link(parent: &Directory, name: &OsStr, access: Access) -> Result<Option<(File, Metadata)>, Failure> {
    let opened = open_existing(parent, name, access)?;
    if let Some((file, metadata)) = &opened {
        let links = platform::file_link_count(file, *metadata).map_err(|_| Failure::unsafe_path())?;
        if links > 1 {
            return Err(Failure::unsafe_path());
        }
    }
    Ok(opened)
}

#[derive(Default, Debug, Serialize)]
pub(crate) struct WalkResult {
    pub paths: Vec<String>,
    pub entries: Vec<WalkEntry>,
}

pub(crate) fn walk(root: &Directory, prefix: &str, limit: i64) -> Result<WalkResult, Failure> {
    if !valid_path(prefix) || !(1..=MAX_WALK).contains(&limit) {
        return Err(Failure::invalid());
    }
    let (parent, name) = Parent::open(root, prefix)?;
    let directory = verified_child(parent.directory(), name)?;
    let mut result = WalkResult::default();
    walk_pinned(&directory, prefix, limit as usize, &mut result)?;
    result.paths.sort_unstable();
    Ok(result)
}

fn walk_pinned(directory: &Directory, prefix: &str, limit: usize, result: &mut WalkResult) -> Result<(), Failure> {
    let mut entries = directory.entries().map_err(|_| Failure::io())?;
    entries.sort_by(|a, b| platform::exact_name(&a.name).cmp(platform::exact_name(&b.name)));
    let mut folded = HashMap::new();
    for entry in &entries {
        *folded.entry(entry.name.to_string_lossy().to_ascii_lowercase()).or_insert(0_usize) += 1;
    }
    for entry in entries {
        let name = entry.name.to_string_lossy();
        if !valid_segment(&name) {
            return Err(Failure::unsafe_path());
        }
        if result.entries.len() >= limit {
            return Err(Failure::new("entry_limit", "walk exceeds the requested entry limit"));
        }
        if entry.kind == Kind::Symlink {
            return Err(Failure::unsafe_path());
        }
        let path = format!("{prefix}/{name}");
        if !portable_segment(&name) || folded[&name.to_ascii_lowercase()] > 1 {
            let kind = match entry.kind {
                Kind::Directory => EntryKind::OpaqueDirectory,
                Kind::File => EntryKind::File,
                _ => EntryKind::Other,
            };
            record(result, path, kind);
            continue;
        }
        let info = directory.stat(&entry.name).map_err(|_| Failure::io())?;
        match info.kind {
            Kind::Directory => {
                let child = verified_child(directory, &entry.name)?;
                record(result, path.clone(), EntryKind::Directory);
                walk_pinned(&child, &path, limit, result)?;
            }
            Kind::File => {
                let (file, after) = open_existing(directory, &entry.name, Access::Read)
                    .map_err(|_| Failure::unsafe_path())?.ok_or_else(Failure::unsafe_path)?;
                if !info.same_file(after) {
                    return Err(Failure::unsafe_path());
                }
                let links = platform::file_link_count(&file, after).map_err(|_| Failure::io())?;
                if links <= 1 {
                    result.paths.push(path.clone());
                }
                record(result, path, EntryKind::File);
            }
            Kind::Other | Kind::Symlink => return Err(Failure::unsafe_path()),
        }
    }
    Ok(())
}

fn record(result: &mut WalkResult, path: String, kind: EntryKind) {
    result.entries.push(WalkEntry { path, kind: kind.name().to_owned() });
}
