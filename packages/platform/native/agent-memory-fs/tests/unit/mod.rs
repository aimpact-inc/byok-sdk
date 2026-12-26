mod barrier;
mod names;
mod temporary;
#[cfg(target_os = "macos")]
mod darwin;
#[cfg(target_os = "macos")]
mod restore;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
mod crash_windows;

use std::{fs, path::{Path, PathBuf}};

use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};

use crate::barrier::Steps;
use crate::platform::{self, Directory};
use crate::protocol::{Failure, RootIdentity};
use crate::session::{MAX_LOCAL_LOG, Session, revision};

struct Home {
    _scratch: tempfile::TempDir,
    base: PathBuf,
    path: PathBuf,
}

impl Home {
    fn new() -> Self {
        let scratch = match std::env::var_os("BYOK_HELPER_FIXTURES") {
            Some(root) => tempfile::tempdir_in(root),
            None => tempfile::tempdir(),
        }.unwrap();
        let base = fs::canonicalize(scratch.path()).unwrap();
        let path = base.join("host/homes/agent");
        fs::create_dir_all(path.join("notes")).unwrap();
        fs::create_dir(path.join(".byok")).unwrap();
        fs::write(path.join("MEMORY.md"), "old").unwrap();
        Self { _scratch: scratch, base, path }
    }

    fn identity(&self) -> RootIdentity {
        identity(&self.path)
    }

    fn open<'a>(&self, steps: &'a Steps<'a>) -> Result<Session<'a>, Failure> {
        open(&self.path, &self.base, self.identity(), steps)
    }

    fn pin(&self) -> Directory {
        Directory::absolute(&self.path).unwrap()
    }
}

fn identity(path: &Path) -> RootIdentity {
    RootIdentity::from_native(platform::absolute_stat(path, false).unwrap().identity)
}

fn open<'a>(path: &Path, base: &Path, identity: RootIdentity, steps: &'a Steps<'a>) -> Result<Session<'a>, Failure> {
    Session::open(path.to_str().unwrap(), base.to_str().unwrap(), identity, steps)
}

fn expect_error<T>(result: Result<T, Failure>, code: &str) {
    match result {
        Ok(_) => panic!("expected {code}; operation succeeded"),
        Err(error) => assert_eq!(error.code, code, "{error:?}"),
    }
}

fn mutate(session: &Session<'_>, operation: &str, path: &str, expected: &str) -> Result<(), Failure> {
    match operation {
        "replace" => session.replace(path, expected, &STANDARD_NO_PAD.encode("next"), MAX_LOCAL_LOG as i64).map(drop),
        "delete" => session.delete(path, expected),
        "append" => session.append(path, b"next", MAX_LOCAL_LOG as i64).map(drop),
        "observe" => session.observe(path).map(drop),
        "read" => session.read(path, MAX_LOCAL_LOG as i64).map(drop),
        _ => panic!("unrecognized fixture operation {operation}"),
    }
}

fn helper_entries(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().path()).filter(|path| {
        path.file_name().unwrap().to_str().is_some_and(crate::temporary::is_reserved)
    }).collect()
}

#[test]
fn tagged_identity_rejects_mixed_fields_and_overflow() {
    use serde_json::json;
    for (value, valid) in [
        (json!({"kind":"unix","dev":"18446744073709551615","ino":"9007199254740993"}), true),
        (json!({"kind":"windows","volumeSerial":"4294967295","fileIndex":"18446744073709551615"}), true),
        (json!({"kind":"windows","volumeSerial":"0","fileIndex":"0"}), true),
        (json!({"kind":"unix","dev":"1","ino":"2","fileIndex":"2"}), false),
        (json!({"kind":"windows","volumeSerial":"1","fileIndex":"2","dev":"1"}), false),
        (json!({"dev":"1","ino":"2"}), false),
        (json!({"kind":"windows","volumeSerial":"4294967296","fileIndex":"1"}), false),
        (json!({"kind":"windows","volumeSerial":"1","fileIndex":"18446744073709551616"}), false),
        (json!({"kind":"unix","dev":"18446744073709551616","ino":"1"}), false),
        (json!({"kind":"unix","dev":"01","ino":"2"}), false),
        (json!({"kind":"unix","dev":"1","ino":"-2"}), false),
        (json!({"kind":"unix","dev":"+1","ino":"2"}), false),
    ] {
        assert_eq!(serde_json::from_value::<RootIdentity>(value.clone()).unwrap().valid(), valid, "{value}");
    }
}
