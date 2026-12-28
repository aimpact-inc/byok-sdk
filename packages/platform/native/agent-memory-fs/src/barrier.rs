use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::path::{Component, Path, PathBuf};

use serde::Deserialize;

use crate::platform::{self, Directory, Kind, unsafe_entry};
use crate::protocol::{Failure, normalize_surrogates};
use crate::tree::verified_child;

pub(crate) struct Steps<'a> {
    pub sync_directory: &'a dyn Fn(&Directory) -> io::Result<()>,
    pub sync_file: &'a dyn Fn(&File) -> io::Result<()>,
    pub before_final_cas: &'a dyn Fn(),
    pub verify_volume: &'a dyn Fn(&Directory) -> io::Result<()>,
}

pub(crate) const RELEASE: Steps<'static> = Steps {
    sync_directory: &Directory::sync,
    sync_file: &platform::sync_file,
    before_final_cas: &|| {},
    verify_volume: &Directory::verify_volume,
};

pub(crate) fn open_chain(home: &Path, ancestor: &Path, pinned: &Directory, steps: &Steps<'_>) -> Result<(), Failure> {
    let (home, ancestor) = platform::final_paths(home, ancestor, pinned)?;
    let selected = selected_chain(&home, &ancestor)?;
    let failed = |_| Failure::new("io_failure", "home directory barrier failed");
    let chain = if cfg!(windows) {
        selected
    } else {
        let chain = volume_chain(&home, pinned).map_err(failed)?;
        if chain.len() < selected.len() {
            return Err(Failure::new("ancestor_volume_mismatch", "Put the agents directory on the same volume as hostStorageRoot."));
        }
        chain
    };
    sync_chain(&chain, pinned, steps).map_err(failed)
}

pub(crate) fn selected_chain(home: &Path, ancestor: &Path) -> Result<Vec<PathBuf>, Failure> {
    if !home.is_absolute() || !ancestor.is_absolute() || home.strip_prefix(ancestor).is_err() {
        return Err(Failure::ancestor());
    }
    let mut chain = Vec::new();
    for cursor in home.ancestors() {
        chain.push(cursor.to_owned());
        if cursor == ancestor {
            return Ok(chain);
        }
    }
    Err(Failure::ancestor())
}

pub(crate) fn volume_chain(home: &Path, pinned: &Directory) -> io::Result<Vec<PathBuf>> {
    let volume = pinned.metadata()?.identity.volume;
    let mut chain = Vec::new();
    for cursor in home.ancestors() {
        if platform::absolute_stat(cursor, true)?.identity.volume != volume {
            break;
        }
        chain.push(cursor.to_owned());
    }
    Ok(chain)
}

// Keep each parent and child pinned while checking and flushing their
// relationship. Re-flush child before parent after the final name checks.
pub(crate) fn sync_chain(chain: &[PathBuf], expected: &Directory, steps: &Steps<'_>) -> io::Result<()> {
    let wanted = expected.metadata()?;
    let anchor = chain.last().ok_or_else(unsafe_entry)?;
    let before = platform::absolute_stat(anchor, false)?;
    if before.kind != Kind::Directory {
        return Err(unsafe_entry());
    }
    let anchor_root = Directory::absolute(anchor)?;
    if !before.same_file(anchor_root.metadata()?) {
        return Err(unsafe_entry());
    }
    let mut roots = Vec::with_capacity(chain.len());
    let mut path_order = chain.iter().rev().peekable();
    let mut current = anchor_root;
    while let Some(path) = path_order.next() {
        let actual = current.metadata()?;
        if actual.identity.volume != wanted.identity.volume || (path_order.peek().is_none() && !actual.same_file(wanted)) {
            return Err(unsafe_entry());
        }
        (steps.sync_directory)(&current)?;
        let child = path_order.peek().map(|next| {
            let leaf = next.file_name().ok_or_else(unsafe_entry)?;
            verified_child(&current, leaf).map_err(|_| unsafe_entry())
        }).transpose()?;
        roots.push((path, current));
        let Some(child) = child else { break; };
        current = child;
    }
    for pair in roots.windows(2) {
        let (_, parent) = &pair[0];
        let (path, child) = &pair[1];
        let leaf = path.file_name().ok_or_else(unsafe_entry)?;
        if !child.metadata()?.same_file(parent.stat(leaf)?) {
            return Err(unsafe_entry());
        }
    }
    for (_, root) in roots.iter().rev() {
        (steps.sync_directory)(root)?;
    }
    Ok(())
}

pub(crate) fn initialize(home: &Directory, steps: &Steps<'_>) -> Result<(), Failure> {
    fn failed() -> Failure {
        Failure::new("io_failure", "initial directory barrier failed")
    }
    for name in [OsStr::new(".byok"), OsStr::new("notes")] {
        let Some(entry) = platform::missing(home.stat(name)).map_err(|_| failed())? else { continue; };
        if entry.kind != Kind::Directory {
            continue;
        }
        let child = match verified_child(home, name) {
            Err(error) if error.code == "not_found" => continue,
            other => other?,
        };
        (steps.sync_directory)(&child).map_err(|_| failed())?;
        let identity = child.metadata().map_err(|_| failed())?;
        let entry = home.stat(name).map_err(|_| failed())?;
        child.close().map_err(|_| failed())?;
        if !identity.same_file(entry) {
            return Err(failed());
        }
        (steps.sync_directory)(home).map_err(|_| failed())?;
        if !identity.same_file(home.stat(name).map_err(|_| failed())?) {
            return Err(failed());
        }
    }
    Ok(())
}

pub(crate) fn valid_root(root: &str) -> bool {
    root.len() <= 4096 && !root.contains('\0') && Path::new(root).is_absolute()
}

pub(crate) fn root_barrier(input: impl io::Read, steps: &Steps<'_>) -> Result<(), &'static str> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct RootBarrier { root: String }
    const INVALID: &str = "root_barrier_invalid_input";
    const MAX_INPUT: usize = 32 * 1024;
    let mut bytes = Vec::new();
    let mut bounded = input.take((MAX_INPUT + 1) as u64);
    io::Read::read_to_end(&mut bounded, &mut bytes).map_err(|_| INVALID)?;
    if bytes.len() > MAX_INPUT {
        return Err(INVALID);
    }
    let request: RootBarrier = serde_json::from_slice(&normalize_surrogates(&bytes)).map_err(|_| INVALID)?;
    let path = Path::new(&request.root);
    if !valid_root(&request.root) || request.root.contains(['\r', '\n'])
        || path.components().any(|part| part == Component::ParentDir)
        || path.components().collect::<PathBuf>().as_os_str() != path.as_os_str()
    {
        return Err(INVALID);
    }
    if platform::canonical_barrier_root(path).map_err(|_| "root_barrier_noncanonical")?.as_os_str() != path.as_os_str() {
        return Err("root_barrier_noncanonical");
    }
    if cfg!(windows) {
        return Err("root_barrier_unsupported");
    }
    let root = Directory::absolute(path).map_err(|_| "root_barrier_open_failed")?;
    let sync = volume_chain(path, &root).and_then(|chain| sync_chain(&chain, &root, steps));
    let close = root.close();
    sync.map_err(|_| "root_barrier_sync_failed")?;
    close.map_err(|_| "root_barrier_close_failed")
}
