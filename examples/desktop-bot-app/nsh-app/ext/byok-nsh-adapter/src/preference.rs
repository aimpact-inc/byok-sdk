//! The user's yes-or-no choices that the shell itself acts on, each on unless the user turned it off.
//!
//! The shell keeps each choice in the app data folder, beside `updates/`, so it holds while the Host cannot start.

use std::fs;
use std::io::{self, Write};
use std::path::Path;

use nsh_core::element::JsError;
use serde_json::{Map, Value};

/// One choice: its file, and the field of that file's JSON object that holds it.
pub(crate) struct Preference {
    file: &'static str,
    field: &'static str,
    /// The code of the error that a failed save gives the UI.
    save_failed: &'static str,
}

/// Whether the app checks for and downloads updates by itself (#2929).
pub(crate) const AUTO_UPDATE: Preference = Preference {
    file: "update-preference.json",
    field: "automatic",
    save_failed: "update_preference_failed",
};

/// Whether the computer stays awake while Bots work.
pub(crate) const KEEP_AWAKE: Preference = Preference {
    file: "keep-awake-preference.json",
    field: "enabled",
    save_failed: "keep_awake_preference_failed",
};

impl Preference {
    /// The stored choice; a missing or unreadable file means the default, on.
    pub(crate) fn read(&self, data_dir: Option<&Path>) -> bool {
        let Some(path) = data_dir.map(|dir| dir.join(self.file)) else {
            return true;
        };
        let stored = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<Value>(&bytes)
                .ok()
                .and_then(|value| value.get(self.field)?.as_bool()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return true,
            Err(err) => {
                log::warn!("Cannot read {}: {err}", path.display());
                return true;
            }
        };
        stored.unwrap_or_else(|| {
            log::warn!("Ignoring unreadable {}", path.display());
            true
        })
    }

    /// Writes the choice through a temporary file and a rename, so a crash leaves the old or the new choice.
    pub(crate) fn save(&self, data_dir: Option<&Path>, on: bool) -> Result<bool, JsError> {
        let dir = data_dir.ok_or_else(|| {
            JsError::Error("The app has no data folder to keep the choice in".to_owned())
                .with_code(self.save_failed)
        })?;
        self.write(dir, on).map_err(|err| {
            JsError::Error(format!("Cannot save the choice: {err}")).with_code(self.save_failed)
        })?;
        Ok(on)
    }

    fn write(&self, dir: &Path, on: bool) -> io::Result<()> {
        fs::create_dir_all(dir)?;
        let temp = dir.join(format!("{}.tmp", self.file));
        let object = Map::from_iter([(self.field.to_owned(), Value::Bool(on))]);
        let bytes = serde_json::to_vec(&object).map_err(io::Error::other)?;
        // Sync the handle that wrote: Windows `FlushFileBuffers` refuses a read-only one.
        let mut file = fs::File::create(&temp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, dir.join(self.file))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_defaults_on_and_keeps_its_own_last_choice() {
        let dir = std::env::temp_dir().join(format!("byok-preference-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        for preference in [AUTO_UPDATE, KEEP_AWAKE] {
            assert!(preference.read(None));
            assert!(preference.read(Some(&dir)));
            assert!(!preference.save(Some(&dir), false).unwrap());
            assert!(!preference.read(Some(&dir)));
            assert!(preference.save(Some(&dir), true).unwrap());
            assert!(preference.read(Some(&dir)));
            fs::write(dir.join(preference.file), b"not json").unwrap();
            assert!(preference.read(Some(&dir)));
            assert!(preference.save(None, false).is_err());
        }
        assert!(!AUTO_UPDATE.save(Some(&dir), false).unwrap());
        assert!(KEEP_AWAKE.read(Some(&dir)));
        // The file that the released app wrote.
        fs::write(
            dir.join("update-preference.json"),
            br#"{"automatic":false}"#,
        )
        .unwrap();
        assert!(!AUTO_UPDATE.read(Some(&dir)));
        fs::remove_dir_all(&dir).unwrap();
    }
}
