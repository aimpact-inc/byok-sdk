use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use byok_shell::process_gate::{
    HostProcessGate, has_one_link, open_nofollow_regular, open_regular,
};
use byok_shell::update::UpdateFailure;
use nsh_core::runtime::UpdaterHost;
use nsh_updater::{Download, sha256};

use super::{check_failed, download_failed, verify_failed};

const CACHE_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
pub(super) const OLD: &str = ".nsh-updater-old-";
pub(super) const STAGED: &str = ".nsh-updater-staged-";

pub(super) fn pending_swap(updates: &Path) -> PathBuf {
    updates.join("pending-swap.json")
}

pub(super) fn refuse_pending_swap(updates: &Path) -> Result<(), UpdateFailure> {
    byok_shell::process_gate::refuse_pending_swap(&pending_swap(updates))
}

pub(super) fn host_process_gate(updates: &Path, root: &Path) -> HostProcessGate {
    let hash = sha256(root.as_os_str().as_encoded_bytes());
    HostProcessGate::new(
        updates.join(format!("handover-{hash}.lock")),
        pending_swap(updates),
    )
}

#[derive(Debug)]
pub(super) struct FileLock(File);

impl FileLock {
    pub fn sync_all(&self) -> io::Result<()> {
        self.0.sync_all()
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        // On Unix a concurrent fork can hold a copy until exec. Release the
        // lock now even if this is not the last descriptor to close.
        if let Err(err) = self.0.unlock() {
            log::warn!("Could not release the updater file lock: {err}");
        }
    }
}

pub(super) fn try_lock(path: &Path) -> Result<FileLock, TryLockError> {
    // The file name stays reserved across operations. Unlinking a lock file could
    // let another process open and lock a different inode at the same path.
    let file = open_regular(
        path,
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false),
    )
    .map_err(TryLockError::Error)?;
    file.try_lock()?;
    Ok(FileLock(file))
}

pub(super) fn lock_install(updates: &Path, root: &Path) -> Result<FileLock, UpdateFailure> {
    let lock = lock_install_root(updates, root)?;
    refuse_pending_swap(updates)?;
    cleanup_journal_temps(updates).map_err(|err| check_failed(err.to_string()))?;
    Ok(lock)
}

pub(super) fn journal_temp_name(pid: u32, sequence: u64) -> String {
    format!("pending-swap.{pid}.{sequence}.tmp")
}

fn journal_temp_pid(name: &std::ffi::OsStr) -> Option<u32> {
    let (pid, sequence) = name
        .to_str()?
        .strip_prefix("pending-swap.")?
        .strip_suffix(".tmp")?
        .split_once('.')?;
    sequence.parse::<u64>().ok()?;
    pid.parse().ok()
}

fn cleanup_journal_temps(updates: &Path) -> io::Result<()> {
    for entry in fs::read_dir(updates)? {
        let entry = entry?;
        // A different installation can own a different install lock in this directory.
        if journal_temp_pid(&entry.file_name()).is_some_and(process_is_gone)
            && entry.file_type()?.is_file()
        {
            match fs::remove_file(entry.path()) {
                Ok(()) => (),
                Err(err) if err.kind() == io::ErrorKind::NotFound => (),
                Err(err) => return Err(err),
            }
        }
    }
    Ok(())
}

pub(super) fn prepare_updates_dir(updates: &Path) -> Result<(), UpdateFailure> {
    fs::create_dir_all(updates).map_err(|err| check_failed(err.to_string()))?;
    if !fs::symlink_metadata(updates)
        .map_err(|err| check_failed(err.to_string()))?
        .is_dir()
    {
        return Err(check_failed(
            "Updates path must be an application data directory".into(),
        ));
    }
    Ok(())
}

pub(super) fn lock_install_root(updates: &Path, root: &Path) -> Result<FileLock, UpdateFailure> {
    prepare_updates_dir(updates)?;
    let hash = sha256(root.as_os_str().as_encoded_bytes());
    try_lock(&updates.join(format!("install-{hash}.lock")))
        .map_err(|err| lock_failure(err, check_failed))
}

fn lock_failure(err: TryLockError, failed: fn(String) -> UpdateFailure) -> UpdateFailure {
    match err {
        TryLockError::WouldBlock => super::in_progress(),
        TryLockError::Error(err) => failed(err.to_string()),
    }
}

pub(super) fn open_swap_journal(path: &Path) -> io::Result<File> {
    let file = open_nofollow_regular(path, OpenOptions::new().read(true))?;
    if has_one_link(&file)? {
        return Ok(file);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        // A crash after publication can leave the synced file at both names.
        let journal = file.metadata()?;
        if journal.nlink() == 2 {
            for entry in fs::read_dir(path.parent().expect("journal directory"))? {
                let entry = entry?;
                if journal_temp_pid(&entry.file_name()).is_some() {
                    let temp = entry.metadata()?;
                    if (temp.dev(), temp.ino()) == (journal.dev(), journal.ino()) {
                        return Ok(file);
                    }
                }
            }
        }
    }
    Err(io::Error::other("Swap journal has unexpected links"))
}

pub(super) struct ArchiveCache {
    pub archive: PathBuf,
    part: PathBuf,
    lock: PathBuf,
}

impl ArchiveCache {
    pub fn new(updates: &Path, hash: &str) -> Self {
        let name = format!("download-{hash}");
        Self {
            archive: updates.join(&name),
            part: updates.join(format!("{name}.part")),
            lock: updates.join(format!("{name}.part.lock")),
        }
    }

    pub fn lock(&self) -> Result<FileLock, UpdateFailure> {
        try_lock(&self.lock).map_err(|err| lock_failure(err, download_failed))
    }

    pub fn remove_consumed(&self) {
        if let Ok(_lock) = try_lock(&self.lock)
            && let Err(err) = fs::remove_file(&self.archive)
            && err.kind() != io::ErrorKind::NotFound
        {
            log::warn!("Could not remove the consumed update archive: {err}");
        }
    }

    pub fn download(
        &self,
        host: &dyn UpdaterHost,
        url: &str,
        sha256: &str,
        size: u64,
    ) -> Result<File, UpdateFailure> {
        let download_error = |err: io::Error| download_failed(err.to_string());
        match open_regular(&self.archive, OpenOptions::new().read(true)) {
            Ok(mut archive) => {
                if verify_prefix(&mut archive, sha256, size)
                    .is_ok_and(|(_, verified)| verified.finish().is_ok())
                {
                    return Ok(archive);
                }
                drop(archive);
                fs::remove_file(&self.archive).map_err(download_error)?;
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => (),
            Err(err) => return Err(download_error(err)),
        }

        let mut file = open_regular(
            &self.part,
            OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false),
        )
        .map_err(download_error)?;
        if file.metadata().map_err(download_error)?.len() > size {
            file.set_len(0).map_err(download_error)?;
        }
        let (mut at, mut verifier) =
            verify_prefix(&mut file, sha256, size).map_err(download_error)?;
        if at < size {
            let mut verification_error = None;
            let transport = host.get(url, at, &mut |offset, bytes, total| {
                if offset == 0 && at > 0 {
                    file.set_len(0).map_err(|err| err.to_string())?;
                    file.rewind().map_err(|err| err.to_string())?;
                    verifier = Download::new(sha256, Some(size));
                    at = 0;
                }
                if offset != at {
                    return Err("Update response offset is not contiguous".into());
                }
                if total.is_some_and(|total| total != size) {
                    let message =
                        "Update response size differs from the signed manifest".to_owned();
                    verification_error = Some(message.clone());
                    return Err(message);
                }
                at = verifier.update(bytes).map_err(|err| {
                    let message = err.to_string();
                    verification_error = Some(message.clone());
                    message
                })?;
                file.write_all(bytes).map_err(|err| err.to_string())
            });
            if let Some(error) = verification_error {
                return Err(verify_failed(error));
            }
            transport.map_err(download_failed)?;
        }
        if let Err(err) = verifier.finish() {
            if at == size {
                file.set_len(0).map_err(download_error)?;
            }
            return Err(verify_failed(err.to_string()));
        }
        file.sync_all().map_err(download_error)?;
        fs::rename(&self.part, &self.archive).map_err(download_error)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let held = file.metadata().map_err(download_error)?;
            let published = fs::symlink_metadata(&self.archive).map_err(download_error)?;
            if !published.is_file()
                || (held.dev(), held.ino()) != (published.dev(), published.ino())
            {
                return Err(verify_failed(
                    "Download changed during cache publication".into(),
                ));
            }
        }
        Ok(file)
    }
}

pub(super) struct VerifiedArchive(File);

impl VerifiedArchive {
    #[cfg(windows)]
    pub fn copy_from(_: File, _: &Path, _: &str, _: u64) -> Result<Self, UpdateFailure> {
        Err(download_failed(
            "This platform requires a manual install".into(),
        ))
    }

    #[cfg(unix)]
    pub fn copy_from(
        mut source: File,
        dir: &Path,
        hash: &str,
        size: u64,
    ) -> Result<Self, UpdateFailure> {
        let download_error = |err: io::Error| download_failed(err.to_string());
        // The cache can be replaced or rewritten. Stage only an unlinked copy whose
        // exact bytes pass verification, and expose it to NSH through its live fd.
        let mut private = tempfile::tempfile_in(dir).map_err(download_error)?;
        source.rewind().map_err(download_error)?;
        let mut verifier = Download::new(hash, Some(size));
        let mut bytes = [0; 64 * 1024];
        loop {
            let count = source.read(&mut bytes).map_err(download_error)?;
            if count == 0 {
                break;
            }
            verifier
                .update(&bytes[..count])
                .map_err(|err| verify_failed(err.to_string()))?;
            private.write_all(&bytes[..count]).map_err(download_error)?;
        }
        verifier
            .finish()
            .map_err(|err| verify_failed(err.to_string()))?;
        private.rewind().map_err(download_error)?;
        Ok(Self(private))
    }

    pub fn reader(&mut self) -> &mut File {
        &mut self.0
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub fn descriptor_path(&mut self) -> io::Result<PathBuf> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "This platform requires a manual install",
        ))
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub fn descriptor_path(&mut self) -> io::Result<PathBuf> {
        use std::os::fd::AsRawFd;
        self.0.rewind()?;
        #[cfg(target_os = "linux")]
        let directory = "/proc/self/fd";
        #[cfg(target_os = "macos")]
        let directory = "/dev/fd";
        Ok(Path::new(directory).join(self.0.as_raw_fd().to_string()))
    }
}

fn verify_prefix(file: &mut File, hash: &str, size: u64) -> io::Result<(u64, Download)> {
    let mut verifier = Download::new(hash, Some(size));
    let mut bytes = [0; 64 * 1024];
    let mut at = 0;
    loop {
        let count = file.read(&mut bytes)?;
        if count == 0 {
            return Ok((at, verifier));
        }
        at = verifier.update(&bytes[..count]).map_err(io::Error::other)?;
    }
}

fn expired(meta: &fs::Metadata) -> bool {
    meta.modified()
        .and_then(|modified| modified.elapsed().map_err(io::Error::other))
        .is_ok_and(|age| age >= CACHE_MAX_AGE)
}

fn reserved_pid<'a>(name: &'a str, prefix: &str) -> Option<(u32, &'a str)> {
    let (pid, suffix) = name.strip_prefix(prefix)?.split_once('-')?;
    Some((pid.parse().ok()?, suffix))
}

fn staged_owner(name: &OsStr, app: &OsStr) -> Option<u32> {
    let suffix = name.as_encoded_bytes().strip_prefix(STAGED.as_bytes())?;
    let mut parts = suffix.splitn(2, |byte| *byte == b'-');
    let owner = std::str::from_utf8(parts.next()?).ok()?;
    if parts.next()? != app.as_encoded_bytes() {
        return None;
    }
    let (pid, sequence) = owner.split_once('.')?;
    sequence.parse::<u64>().ok()?;
    pid.parse().ok()
}

pub(super) fn current_stage_directory(root: &Path) -> io::Result<Option<PathBuf>> {
    let app = root.file_name().expect("installation root has a name");
    let parent = root.parent().expect("installation root has a parent");
    let mut stage = None;
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        if staged_owner(&entry.file_name(), app) == Some(std::process::id()) {
            if stage.is_some() {
                return Err(io::Error::other(
                    "NSH staging directory is ambiguous for this installation",
                ));
            }
            stage = Some(entry.path());
        }
    }
    Ok(stage)
}

pub(super) fn cleanup_install(root: &Path) -> io::Result<()> {
    let root_name = root.file_name().expect("installation root has a name");
    let parent = root.parent().expect("installation root has a parent");
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        let name = entry.file_name();
        let stale_stage = staged_owner(&name, root_name).is_some_and(process_is_gone);
        let stale_backup = !cfg!(windows)
            && name
                .to_str()
                .and_then(|name| reserved_pid(name, OLD))
                .is_some_and(|(pid, suffix)| {
                    OsStr::new(suffix) == root_name && process_is_gone(pid)
                });
        if !stale_stage && !stale_backup {
            continue;
        }
        let meta = fs::symlink_metadata(entry.path())?;
        if meta.is_dir() && (stale_backup || expired(&meta)) {
            fs::remove_dir_all(entry.path())?;
        }
    }
    #[cfg(windows)]
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        if name
            .to_str()
            .and_then(|name| reserved_pid(name, OLD))
            .is_some_and(|(pid, _)| process_is_gone(pid))
        {
            let meta = fs::symlink_metadata(entry.path())?;
            if meta.is_dir() {
                fs::remove_dir_all(entry.path())?;
            } else if meta.is_file() {
                fs::remove_file(entry.path())?;
            }
        }
    }
    Ok(())
}

pub(super) fn cleanup_downloads(updates: &Path, active_hash: Option<&str>) -> io::Result<()> {
    for entry in fs::read_dir(updates)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(rest) = name
            .to_str()
            .and_then(|name| name.strip_prefix("download-"))
        else {
            continue;
        };
        let hash = rest.strip_suffix(".part").unwrap_or(rest);
        if Some(hash) == active_hash
            || hash.len() != 64
            || !hash.bytes().all(|c| c.is_ascii_hexdigit())
        {
            continue;
        }
        let cache = ArchiveCache::new(updates, hash);
        let Ok(_lock) = try_lock(&cache.lock) else {
            continue;
        };
        match fs::symlink_metadata(entry.path()) {
            Ok(meta) if meta.is_file() && expired(&meta) => fs::remove_file(entry.path())?,
            Ok(_) => (),
            Err(err) if err.kind() == io::ErrorKind::NotFound => (),
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

#[cfg(unix)]
fn process_is_gone(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: signal 0 only checks whether this positive PID exists.
    pid > 0
        && unsafe { libc::kill(pid, 0) } == -1
        && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(all(test, unix))]
#[test]
fn dropping_file_lock_releases_it_with_a_retained_descriptor() {
    let dir = super::tests::TestDir::new();
    let path = dir.path().join("install.lock");
    let lock = try_lock(&path).unwrap();
    // A duplicate shares the open file description, as a forked child does
    // before exec closes its copy of a close-on-exec descriptor.
    let inherited = lock.0.try_clone().unwrap();
    assert!(matches!(try_lock(&path), Err(TryLockError::WouldBlock)));
    drop(lock);
    let _next = try_lock(&path).expect("reacquire while the duplicate remains open");
    drop(inherited);
}

#[cfg(windows)]
fn process_is_gone(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };

    // SAFETY: the handle is queried with a zero wait and closed before returning.
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if process.is_null() {
            return pid != 0
                && io::Error::last_os_error().raw_os_error()
                    == Some(ERROR_INVALID_PARAMETER as i32);
        }
        let exited = WaitForSingleObject(process, 0) == WAIT_OBJECT_0;
        CloseHandle(process);
        exited
    }
}
