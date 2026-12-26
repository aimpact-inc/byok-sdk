use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use serde::Serialize;
use sha2::{Digest, Sha256};

pub(crate) use crate::barrier::Steps;
use crate::barrier::{self, valid_root};
use crate::platform::{self, Access, Directory, Kind};
use crate::protocol::{Failure, Request, RootIdentity};
use crate::restore;
use crate::temporary::{self, Replacement, push_hex, random_name};
use crate::tree::{self, Parent, WalkResult, open_single_link, valid_path};

const MAX_FILE: usize = 256 * 1024;
pub(crate) const MAX_LOCAL_LOG: usize = 1024 * 1024;

pub(crate) struct Session<'a> {
    root: Directory,
    identity: RootIdentity,
    steps: &'a Steps<'a>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileState {
    pub exists: bool,
    pub content_base64: String,
    pub revision: String,
    pub byte_count: usize,
}

#[derive(Debug, Serialize)]
pub(crate) struct Observation {
    pub exists: bool,
    pub revision: String,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub(crate) enum ResultValue {
    State(FileState),
    Observed(Observation),
    Deleted { deleted: bool },
    Walked(WalkResult),
    Cleaned(restore::CleanupResult),
}

fn unsafe_root() -> Failure {
    Failure::new("unsafe_root", "root is unavailable or unsafe")
}

impl<'a> Session<'a> {
    pub fn open(root: &str, ancestor: &str, expected: RootIdentity, steps: &'a Steps<'a>) -> Result<Self, Failure> {
        if !expected.valid() {
            return Err(Failure::invalid());
        }
        if !valid_root(root) {
            return Err(Failure::new("invalid_root", "root is invalid"));
        }
        if !valid_root(ancestor) {
            return Err(Failure::ancestor());
        }
        let path = Path::new(root);
        let before = platform::absolute_stat(path, false).map_err(|_| unsafe_root())?;
        if before.kind != Kind::Directory {
            return Err(unsafe_root());
        }
        let root = Directory::absolute(path).map_err(|_| unsafe_root())?;
        let after = root.metadata().map_err(|_| unsafe_root())?;
        let post = platform::absolute_stat(path, false).map_err(|_| unsafe_root())?;
        if after.kind != Kind::Directory || post.kind != Kind::Directory || !before.same_file(after) || !before.same_file(post) {
            return Err(unsafe_root());
        }
        (steps.verify_volume)(&root).map_err(|_| unsafe_root())?;
        let identity = RootIdentity::from_native(after.identity);
        if identity != expected {
            return Err(Failure::new("root_identity_mismatch", "root identity does not match"));
        }
        barrier::open_chain(path, Path::new(ancestor), &root, steps)?;
        barrier::initialize(&root, steps)?;
        let post = platform::absolute_stat(path, false).map_err(|_| Failure::new("unsafe_root", "root changed"))?;
        if !after.same_file(post) {
            return Err(Failure::new("unsafe_root", "root changed"));
        }
        Ok(Self { root, identity, steps })
    }

    pub fn identity(&self) -> &RootIdentity {
        &self.identity
    }

    pub fn close(self) -> io::Result<()> {
        self.root.close()
    }

    pub fn handle(&self, request: Request) -> Result<ResultValue, Failure> {
        if !matches!(self.root.metadata(), Ok(current) if current.kind == Kind::Directory && RootIdentity::from_native(current.identity) == self.identity) {
            return Err(Failure::new("root_identity_mismatch", "root identity no longer matches"));
        }
        match request {
            Request::Read { path, max_bytes, .. } => self.read(&path, max_bytes).map(ResultValue::State),
            Request::Observe { path, .. } => self.observe(&path).map(ResultValue::Observed),
            Request::Replace { path, expected_revision, content_base64, max_bytes, .. } => self.replace(&path, &expected_revision, &content_base64, max_bytes).map(ResultValue::State),
            Request::Delete { path, expected_revision, .. } => self.delete(&path, &expected_revision).map(|()| ResultValue::Deleted { deleted: true }),
            Request::Append { path, content, max_bytes, .. } => self.append(&path, content.as_bytes(), max_bytes).map(ResultValue::State),
            Request::Walk { path, max_entries, .. } => tree::walk(&self.root, &path, max_entries).map(ResultValue::Walked),
            Request::Cleanup { files, entries, .. } => restore::cleanup(&self.root, &files, &entries, self.steps).map(ResultValue::Cleaned),
            Request::Open { .. } | Request::Close { .. } => Err(Failure::invalid()),
        }
    }

    pub fn read(&self, relative: &str, limit: i64) -> Result<FileState, Failure> {
        let limit = path_limit(relative, limit)?;
        let (parent, name) = Parent::open(&self.root, relative)?;
        read_state(parent.directory(), name, limit)
    }

    pub fn observe(&self, relative: &str) -> Result<Observation, Failure> {
        if !valid_path(relative) {
            return Err(Failure::invalid());
        }
        match Parent::open(&self.root, relative) {
            Ok((parent, name)) => observe(parent.directory(), name),
            Err(error) if error.code == "not_found" => Ok(absent()),
            Err(error) => Err(error),
        }
    }

    pub fn replace(&self, relative: &str, expected: &str, content: &str, limit: i64) -> Result<FileState, Failure> {
        let limit = path_limit(relative, limit)?;
        let content = STANDARD_NO_PAD.decode(content.replace(['\r', '\n'], "")).map_err(|_| Failure::invalid())?;
        if !valid_revision(expected) || content.len() > limit || std::str::from_utf8(&content).is_err() {
            return Err(Failure::invalid());
        }
        let (parent, name) = Parent::open(&self.root, relative)?;
        let parent = parent.directory();
        temporary::cleanup(parent, self.steps)?;
        compare(parent, name, expected, false)?;
        let (replacement, mut file) = Replacement::create(parent)?;
        file.write_all(&content).map_err(|_| Failure::io())?;
        (self.steps.sync_file)(&file).map_err(|_| Failure::io())?;
        platform::close_file(file).map_err(|_| Failure::io())?;
        (self.steps.before_final_cas)();
        compare(parent, name, expected, false)?;
        replacement.install(name)?;
        (self.steps.sync_directory)(parent).map_err(|_| Failure::io())?;
        read_state(parent, name, limit)
    }

    pub fn delete(&self, relative: &str, expected: &str) -> Result<(), Failure> {
        if !valid_path(relative) || !valid_revision(expected) {
            return Err(Failure::invalid());
        }
        let (parent, name) = Parent::open(&self.root, relative)?;
        let parent = parent.directory();
        temporary::cleanup(parent, self.steps)?;
        compare(parent, name, expected, true)?;
        (self.steps.before_final_cas)();
        compare(parent, name, expected, true)?;
        let tombstone = random_name("delete")?;
        parent.rename(name, &tombstone).map_err(|_| Failure::io())?;
        (self.steps.sync_directory)(parent).map_err(|_| Failure::io())?;
        parent.remove(&tombstone, Kind::File).map_err(|_| Failure::io())?;
        (self.steps.sync_directory)(parent).map_err(|_| Failure::io())
    }

    pub fn append(&self, relative: &str, content: &[u8], limit: i64) -> Result<FileState, Failure> {
        let limit = path_limit(relative, limit)?;
        if content.len() > limit || content.len() > MAX_FILE {
            return Err(size_limit());
        }
        let (parent, name) = Parent::open(&self.root, relative)?;
        let parent = parent.directory();
        temporary::cleanup(parent, self.steps)?;
        let (mut file, created) = match open_single_link(parent, name, Access::Append)? {
            Some((file, info)) => {
                if info.size.saturating_add(content.len() as u64) > limit as u64 {
                    return Err(size_limit());
                }
                (file, false)
            }
            None => {
                let file = parent.file(name, Access::Create).map_err(|_| Failure::io())?;
                let info = platform::file_metadata(&file).map_err(|_| Failure::unsafe_path())?;
                let post = parent.stat(name).map_err(|_| Failure::unsafe_path())?;
                if info.kind != Kind::File || post.kind != Kind::File || !info.same_file(post) {
                    return Err(Failure::unsafe_path());
                }
                (file, true)
            }
        };
        let written = file.write_all(content);
        let synced = (self.steps.sync_file)(&file);
        let closed = platform::close_file(file);
        written.and(synced).and(closed).map_err(|_| Failure::io())?;
        if created {
            (self.steps.sync_directory)(parent).map_err(|_| Failure::io())?;
        }
        let mut state = read_state(parent, name, limit)?;
        state.content_base64.clear();
        Ok(state)
    }
}

fn path_limit(relative: &str, limit: i64) -> Result<usize, Failure> {
    if !valid_path(relative) || !(0..=MAX_LOCAL_LOG as i64).contains(&limit) {
        return Err(Failure::invalid());
    }
    Ok(limit as usize)
}

fn valid_revision(revision: &str) -> bool {
    revision.strip_prefix("sha256:").is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

fn size_limit() -> Failure {
    Failure::new("size_limit", "file exceeds the requested byte limit")
}

fn file_changed() -> Failure {
    Failure::new("file_changed", "file changed while it was read")
}

pub(crate) fn revision(data: &[u8]) -> String {
    push_hex("sha256:".to_owned(), &Sha256::digest(data))
}

fn absent() -> Observation {
    Observation { exists: false, revision: revision(&[]) }
}

fn file_state(data: Option<&[u8]>) -> FileState {
    let bytes = data.unwrap_or_default();
    FileState {
        exists: data.is_some(),
        content_base64: STANDARD_NO_PAD.encode(bytes),
        revision: revision(bytes),
        byte_count: bytes.len(),
    }
}

fn read_state(parent: &Directory, name: &OsStr, limit: usize) -> Result<FileState, Failure> {
    let Some((mut file, before)) = open_single_link(parent, name, Access::Read)? else { return Ok(file_state(None)); };
    if before.size > limit as u64 {
        return Err(size_limit());
    }
    let mut bytes = vec![0; before.size as usize];
    file.read_exact(&mut bytes).map_err(|_| Failure::io())?;
    let after = platform::file_metadata(&file).map_err(|_| file_changed())?;
    if !before.same_contents(after) {
        return Err(file_changed());
    }
    if std::str::from_utf8(&bytes).is_err() {
        return Err(Failure::new("invalid_content", "file is not valid UTF-8"));
    }
    Ok(file_state(Some(&bytes)))
}

fn observe(parent: &Directory, name: &OsStr) -> Result<Observation, Failure> {
    let Some((file, before)) = open_single_link(parent, name, Access::Read)? else { return Ok(absent()); };
    let mut hash = Sha256::new();
    let bytes = hash_file(&file, &mut hash).map_err(|_| Failure::io())?;
    let after = platform::file_metadata(&file).map_err(|_| file_changed())?;
    if !before.same_contents(after) || before.size != bytes {
        return Err(file_changed());
    }
    Ok(Observation { exists: true, revision: push_hex("sha256:".to_owned(), &hash.finalize()) })
}

fn hash_file(mut input: &File, hash: &mut Sha256) -> io::Result<u64> {
    let mut buffer = [0; 32 * 1024];
    let mut bytes = 0;
    loop {
        match input.read(&mut buffer) {
            Ok(0) => return Ok(bytes),
            Ok(count) => {
                hash.update(&buffer[..count]);
                bytes += count as u64;
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
}

fn compare(parent: &Directory, name: &OsStr, expected: &str, must_exist: bool) -> Result<(), Failure> {
    let actual = observe(parent, name)?;
    if (must_exist && !actual.exists) || actual.revision != expected {
        return Err(Failure::conflict(actual.revision));
    }
    Ok(())
}
