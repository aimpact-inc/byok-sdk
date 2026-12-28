use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;

use serde::Serialize;

use crate::barrier::Steps;
use crate::platform::{self, Directory, Kind, Metadata};
use crate::protocol::{EntryKind, Failure, WalkEntry};
use crate::tree::{require_volume, verified_child};

#[derive(Debug, Serialize)]
pub(crate) struct CleanupResult {
    pub deleted: usize,
}

struct Record<'a> {
    kinds: HashMap<&'a str, EntryKind>,
    files: HashSet<&'a str>,
}

impl<'a> Record<'a> {
    fn parse(files: &'a [String], entries: &'a [WalkEntry]) -> Option<Self> {
        let mut kinds = HashMap::with_capacity(entries.len());
        let mut listed = HashSet::with_capacity(files.len());
        for entry in entries {
            if !entry.path.starts_with("notes/") || kinds.insert(entry.path.as_str(), EntryKind::parse(&entry.kind)?).is_some() {
                return None;
            }
        }
        for file in files {
            if !listed.insert(file.as_str()) || (file != "MEMORY.md" && kinds.get(file.as_str()) != Some(&EntryKind::File)) {
                return None;
            }
        }
        listed.contains("MEMORY.md").then_some(Self { kinds, files: listed })
    }

    fn stays(&self, path: &str, metadata: Metadata) -> bool {
        match self.kinds.get(path).copied() {
            Some(EntryKind::Directory | EntryKind::OpaqueDirectory) => metadata.kind == Kind::Directory,
            Some(EntryKind::Other) => metadata.kind == Kind::Other,
            Some(EntryKind::File) => metadata.kind == Kind::File && (!self.files.contains(path) || metadata.links == 1),
            None => false,
        }
    }

    fn clean(&self, directory: &Directory, prefix: &str, steps: &Steps<'_>) -> Result<usize, Failure> {
        let mut removed = 0;
        let mut descendants = 0;
        for entry in directory.entries().map_err(|_| Failure::io())? {
            let path = entry.name.to_str().map(|name| format!("{prefix}/{name}"));
            let metadata = directory.stat(&entry.name).map_err(|_| Failure::io())?;
            let Some(path) = path.filter(|path| self.stays(path, metadata)) else {
                remove_entry(directory, &entry.name, metadata)?;
                removed += 1;
                continue;
            };
            if self.kinds.get(path.as_str()) == Some(&EntryKind::Directory) {
                let child = verified_child(directory, &entry.name)?;
                descendants += self.clean(&child, &path, steps)?;
            }
        }
        if removed > 0 {
            (steps.sync_directory)(directory).map_err(|_| Failure::io())?;
        }
        Ok(removed + descendants)
    }
}

fn remove_entry(parent: &Directory, name: &OsStr, metadata: Metadata) -> Result<(), Failure> {
    require_volume(parent, metadata)?;
    if metadata.kind == Kind::Directory {
        let child = verified_child(parent, name)?;
        for entry in child.entries().map_err(|_| Failure::io())? {
            let metadata = child.stat(&entry.name).map_err(|_| Failure::io())?;
            remove_entry(&child, &entry.name, metadata)?;
        }
        parent.remove(name, metadata.kind).map_err(|_| Failure::io())?;
        return Ok(());
    }
    parent.remove(name, metadata.kind).map_err(|_| Failure::io())
}

pub(crate) fn cleanup(root: &Directory, files: &[String], entries: &[WalkEntry], steps: &Steps<'_>) -> Result<CleanupResult, Failure> {
    let record = Record::parse(files, entries).ok_or_else(Failure::invalid)?;
    if cfg!(windows) {
        return Err(Failure::new("unsupported", "operation is not supported on this platform"));
    }
    let mut removed = 0;
    let mut descendants = 0;
    for root_name in ["MEMORY.md", "notes"] {
        let name = OsStr::new(root_name);
        let Some(metadata) = platform::missing(root.stat(name)).map_err(|_| Failure::io())? else { continue; };
        let wanted = if root_name == "MEMORY.md" { metadata.kind == Kind::File && metadata.links == 1 } else { metadata.kind == Kind::Directory };
        if !wanted {
            remove_entry(root, name, metadata)?;
            removed += 1;
        } else if root_name == "notes" {
            let child = verified_child(root, name)?;
            descendants += record.clean(&child, root_name, steps)?;
        }
    }
    if removed > 0 {
        (steps.sync_directory)(root).map_err(|_| Failure::io())?;
    }
    Ok(CleanupResult { deleted: removed + descendants })
}
