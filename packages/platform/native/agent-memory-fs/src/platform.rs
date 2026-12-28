use std::ffi::{OsStr, OsString};
use std::io;

#[cfg(target_os = "macos")]
mod darwin;
#[cfg(target_os = "macos")]
pub(crate) use darwin::*;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(crate) use windows::*;

#[cfg(not(any(target_os = "macos", all(windows, target_arch = "x86_64"))))]
compile_error!("agent-memory-fs requires macOS or Windows x64");

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Kind {
    Directory,
    File,
    Symlink,
    Other,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Identity {
    pub volume: u64,
    pub index: u64,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Metadata {
    pub identity: Identity,
    pub kind: Kind,
    pub links: u64,
    pub size: u64,
    pub modified: (i64, i64),
}

impl Metadata {
    pub fn same_file(self, other: Self) -> bool {
        self.identity == other.identity
    }

    pub fn same_contents(self, after: Self) -> bool {
        after.kind == Kind::File
            && self.same_file(after)
            && self.size == after.size
            && self.modified == after.modified
    }
}

pub(crate) struct Entry {
    pub name: OsString,
    pub kind: Kind,
}

#[derive(Clone, Copy)]
pub(crate) enum Access {
    Read,
    Append,
    Create,
}

pub(crate) fn missing<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

pub(crate) fn unsafe_entry() -> io::Error {
    io::Error::other("unsafe filesystem entry")
}

pub(crate) fn dot() -> &'static OsStr {
    OsStr::new(".")
}
