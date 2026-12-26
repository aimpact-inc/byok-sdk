use std::ffi::{OsStr, OsString};
use std::fmt::Write;
use std::fs::File;
use std::io;

use crate::barrier::Steps;
use crate::platform::{self, Access, Directory, Kind};
use crate::protocol::Failure;
use crate::tree::open_single_link;

const STEM: &str = ".byok-agent-memory-";

pub(crate) fn is_reserved(name: &str) -> bool {
    let Some(suffix) = name.strip_prefix(STEM) else { return false; };
    let Some(encoded) = suffix.strip_prefix("replace-").or_else(|| suffix.strip_prefix("delete-")) else { return false; };
    let Some(hex) = encoded.strip_suffix(".tmp") else { return false; };
    hex.len() == 32 && hex.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn push_hex(mut output: String, bytes: &[u8]) -> String {
    output.reserve(bytes.len() * 2);
    for byte in bytes {
        write!(output, "{byte:02x}").expect("writing to String is infallible");
    }
    output
}

pub(crate) fn random_name(kind: &str) -> Result<OsString, Failure> {
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|_| Failure::io())?;
    let mut name = push_hex(format!("{STEM}{kind}-"), &random);
    name.push_str(".tmp");
    Ok(name.into())
}

pub(crate) struct Replacement<'a> {
    parent: &'a Directory,
    pub name: OsString,
    installed: bool,
}

impl<'a> Replacement<'a> {
    pub fn create(parent: &'a Directory) -> Result<(Self, File), Failure> {
        for _ in 0..8 {
            let name = random_name("replace")?;
            let file = match parent.file(&name, Access::Create) {
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                result => result.map_err(|_| Failure::io())?,
            };
            if !matches!(platform::file_metadata(&file), Ok(info) if info.kind == Kind::File) {
                drop(file);
                let _ = parent.remove(&name, Kind::File);
                return Err(Failure::io());
            }
            return Ok((Self { parent, name, installed: false }, file));
        }
        Err(Failure::io())
    }

    pub fn install(mut self, destination: &OsStr) -> Result<(), Failure> {
        self.parent.rename(&self.name, destination).map_err(|_| Failure::io())?;
        self.installed = true;
        Ok(())
    }
}

impl Drop for Replacement<'_> {
    fn drop(&mut self) {
        if !self.installed {
            let _ = self.parent.remove(&self.name, Kind::File);
        }
    }
}

pub(crate) fn cleanup(parent: &Directory, steps: &Steps<'_>) -> Result<(), Failure> {
    let mut removed = false;
    for entry in parent.entries().map_err(|_| Failure::io())? {
        if !entry.name.to_str().is_some_and(is_reserved) {
            continue;
        }
        let (file, _) = open_single_link(parent, &entry.name, Access::Read)?
            .ok_or_else(|| Failure::new("unsafe_path", "temporary file changed"))?;
        platform::close_file(file).map_err(|_| Failure::io())?;
        parent.remove(&entry.name, Kind::File).map_err(|_| Failure::io())?;
        removed = true;
    }
    if removed {
        (steps.sync_directory)(parent).map_err(|_| Failure::new("io_failure", "temporary cleanup barrier failed"))?;
    }
    Ok(())
}
