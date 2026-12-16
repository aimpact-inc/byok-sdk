//! Rust-only orchestration of NSH whole-application updates (ADR-052 D5).

mod install;
mod storage;
#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};

use byok_shell::process_gate::HostProcessGate;
use byok_shell::update::{HandoverOutcome, UpdateFailure, handover};
use nsh_core::JsonValue;
use nsh_core::element::{JsError, System, blocking, desktop};
use nsh_core::restart::program_path;
use nsh_core::runtime::UpdaterHost;
use nsh_updater::{Available, Config, platform, verify};
use serde_json::json;

use crate::supervisor::{RuntimeShell, active_shell};
use install::{
    InstallLayout, NativeInstaller, eligible_install_root, install_root, supports_durable_swap,
    verify_repair,
};
use nsh_updater::install::Installation;
use storage::{
    ArchiveCache, FileLock, VerifiedArchive, cleanup_downloads, cleanup_install, host_process_gate,
    lock_install, lock_install_root, prepare_updates_dir, refuse_pending_swap,
};

/// `nsh.json` `id` (see `build.rs`): the macOS bundle id and Windows app id that every installed update keeps.
const APP_ID: &str = env!("BYOK_APP_ID");
const MANIFEST_MAX_BYTES: usize = 1024 * 1024;
const SIGNATURE_MAX_BYTES: usize = 1024;

struct CheckedUpdate {
    host: Arc<dyn UpdaterHost>,
    installation: Installation,
    layout: InstallLayout,
    updates: PathBuf,
    current: String,
    available: Available,
    hash: String,
    size: u64,
}

struct StagedUpdate {
    // Field order keeps the installation lock held through Staged::drop().
    installer: NativeInstaller,
    install_lock: FileLock,
    cache: ArchiveCache,
    current: String,
    updates: PathBuf,
}

#[derive(Default)]
enum UpdateState {
    #[default]
    Idle,
    Checked(Box<CheckedUpdate>),
    Staged(Box<StagedUpdate>),
    HandedOver,
    Corrupted,
}

static UPDATE: Mutex<UpdateState> = Mutex::new(UpdateState::Idle);

// Status checks can run while UPDATE is held, including while the executable
// is temporarily absent from disk. Record which journal this handover owns.
static ACTIVE_SWAP: Mutex<Option<PathBuf>> = Mutex::new(None);

struct ActiveSwap;

impl ActiveSwap {
    fn begin(updates: PathBuf) -> Self {
        *ACTIVE_SWAP.lock().expect("active swap lock poisoned") = Some(updates);
        Self
    }
}

impl Drop for ActiveSwap {
    fn drop(&mut self) {
        *ACTIVE_SWAP.lock().expect("active swap lock poisoned") = None;
    }
}

fn begin(state: &Mutex<UpdateState>) -> Result<MutexGuard<'_, UpdateState>, UpdateFailure> {
    match state.try_lock() {
        Ok(guard) if matches!(*guard, UpdateState::HandedOver) => Err(in_progress()),
        Ok(guard) if matches!(*guard, UpdateState::Corrupted) => {
            Err(install_corrupted("The application directory needs repair"))
        }
        Ok(guard) => Ok(guard),
        Err(TryLockError::WouldBlock) => Err(in_progress()),
        Err(TryLockError::Poisoned(_)) => Err(check_failed("Updater state was interrupted".into())),
    }
}

fn in_progress() -> UpdateFailure {
    UpdateFailure::new(
        "update_in_progress",
        "An update operation is already in progress",
    )
}

fn check_failed(message: String) -> UpdateFailure {
    UpdateFailure::new("update_check_failed", message)
}

fn verify_failed(message: String) -> UpdateFailure {
    UpdateFailure::new("update_verify_failed", message)
}

fn download_failed(message: String) -> UpdateFailure {
    UpdateFailure::new("update_download_failed", message)
}

fn stage_failed(message: impl Into<String>) -> UpdateFailure {
    UpdateFailure::new("update_stage_failed", message)
}

fn install_corrupted(message: impl Into<String>) -> UpdateFailure {
    UpdateFailure::new("update_install_corrupted", message)
}

pub(crate) fn js_error(mut failure: UpdateFailure) -> JsError {
    if failure.code == "update_install_corrupted" {
        failure.message.push_str(". Reinstall the application to repair the installation. User data and snapshots are separate from the installation.");
    }
    let mut error = JsError::Error(failure.message)
        .with_code(failure.code)
        .with("hostRecovered", failure.host_recovered);
    if let Some(code) = failure.recovery_code {
        error = error.with("recoveryCode", code);
    }
    error
}

fn get_small(host: &dyn UpdaterHost, url: &str, limit: usize) -> Result<Vec<u8>, UpdateFailure> {
    if !url.starts_with("https://") {
        return Err(verify_failed(
            "Update feed and signature require HTTPS".into(),
        ));
    }
    let mut body = Vec::new();
    host.get(url, 0, &mut |at, bytes, _| {
        if at != body.len() as u64 || bytes.len() > limit - body.len() {
            return Err("Invalid update feed response".into());
        }
        body.extend_from_slice(bytes);
        Ok(())
    })
    .map_err(check_failed)?;
    Ok(body)
}

fn validate_config(config: &Config) -> Result<(), UpdateFailure> {
    if config.id != APP_ID
        || !config.package_roots().is_empty()
        || !config.extension_roots().is_empty()
    {
        return Err(verify_failed(
            "Invalid app id or package/extension OTA roots in update configuration".into(),
        ));
    }
    Ok(())
}

fn verify_manifest(
    config: &Config,
    manifest: &[u8],
    signature: &[u8],
) -> Result<Option<Available>, UpdateFailure> {
    let key = config
        .public_key
        .as_deref()
        .ok_or_else(|| verify_failed("Update public key is required".into()))?;
    verify(key, manifest, signature).map_err(|err| verify_failed(err.to_string()))?;
    // Inspect the signed JSON itself: NSH's Option<PackageAsset> also accepts
    // `package: null`, which is a forbidden field in a BYOK feed.
    let manifest_fields: JsonValue =
        serde_json::from_slice(manifest).map_err(|err| verify_failed(err.to_string()))?;
    if manifest_fields.get("id").and_then(JsonValue::as_str) != Some(APP_ID) {
        return Err(verify_failed(
            "Manifest app id does not match this application".into(),
        ));
    }
    if manifest_fields.get("package").is_some() {
        return Err(verify_failed("Package OTA updates are disabled".into()));
    }
    config
        .check(manifest, Some(signature), &platform())
        .map_err(|err| verify_failed(err.to_string()))
}

fn check_sync(
    state: &mut UpdateState,
    host: Option<Arc<dyn UpdaterHost>>,
    data_dir: Option<PathBuf>,
) -> Result<JsonValue, UpdateFailure> {
    if matches!(state, UpdateState::Staged(_)) {
        return Err(in_progress());
    }
    *state = UpdateState::Idle;
    let updates = data_dir.map(|dir| dir.join("updates"));
    let Some((host, bytes)) = host.and_then(|host| host.config().map(|bytes| (host, bytes))) else {
        if let Some(updates) = &updates {
            refuse_pending_swap(updates)?;
        }
        return Ok(JsonValue::Null);
    };
    let program = program_path()
        .and_then(|path| path.canonicalize())
        .map_err(|err| check_failed(err.to_string()))?;
    let root = install_root(&program);
    let _lock = match (root, updates.as_deref()) {
        (Some(root), Some(updates)) => Some(lock_install(updates, root)?),
        (None, Some(updates)) => {
            refuse_pending_swap(updates)?;
            None
        }
        (_, None) => None,
    };
    let config = Config::parse(&bytes).map_err(|err| verify_failed(err.to_string()))?;
    validate_config(&config)?;
    let signature_url = config
        .signature_url()
        .ok_or_else(|| verify_failed("Update public key is required".into()))?;
    let eligible =
        root.zip(updates.as_deref())
            .zip(_lock.as_ref())
            .and_then(|((root, updates), lock)| {
                let updates = updates.canonicalize().ok()?;
                if updates.starts_with(root)
                    || !eligible_install_root(root, &program)
                    || !supports_durable_swap(root, &program, &updates, lock)
                {
                    return None;
                }
                let installation =
                    Installation::of(&program, APP_ID, &bytes).filter(Installation::can_install)?;
                Some((root, updates, installation))
            });
    if let Some((root, _, _)) = &eligible {
        cleanup_install(root).map_err(|err| check_failed(err.to_string()))?;
    }
    let manifest = get_small(&*host, &config.manifest_url(), MANIFEST_MAX_BYTES)?;
    let signature = get_small(&*host, &signature_url, SIGNATURE_MAX_BYTES)?;
    let available = verify_manifest(&config, &manifest, &signature)?;
    let hash = available
        .as_ref()
        .and_then(|update| update.sha256.as_deref())
        .map(str::to_ascii_lowercase);
    if let Some((_, updates, _)) = &eligible {
        cleanup_downloads(updates, hash.as_deref()).map_err(|err| check_failed(err.to_string()))?;
    }
    let Some(available) = available else {
        return Ok(JsonValue::Null);
    };
    if !available.url.starts_with("https://") {
        return Err(verify_failed("Update archive URL requires HTTPS".into()));
    }
    let view = json!({
        "canInstall": eligible.is_some(),
        "version": available.version,
        "notes": available.notes,
        "releasePageUrl": null,
    });
    if let Some((root, updates, installation)) = eligible {
        let hash = hash
            .filter(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .ok_or_else(|| verify_failed("Update archive SHA-256 is missing or invalid".into()))?;
        let size = available
            .size
            .filter(|size| *size > 0)
            .ok_or_else(|| verify_failed("Update archive size is missing or invalid".into()))?;
        let layout =
            InstallLayout::new(root, &program).map_err(|err| check_failed(err.to_string()))?;
        *state = UpdateState::Checked(Box::new(CheckedUpdate {
            host,
            installation,
            layout,
            updates,
            current: config.version,
            available,
            hash,
            size,
        }));
    }
    Ok(view)
}

fn stage_sync(state: &mut UpdateState) -> Result<(), UpdateFailure> {
    let checked = match state {
        UpdateState::Checked(checked) => checked,
        UpdateState::Staged(_) => return Err(in_progress()),
        _ => return Err(stage_failed("Check for an installable update first")),
    };
    let lock = lock_install(&checked.updates, &checked.layout.root)?;
    let cache = ArchiveCache::new(&checked.updates, &checked.hash);
    let download_lock = cache.lock()?;
    let downloaded = cache.download(
        &*checked.host,
        &checked.available.url,
        &checked.hash,
        checked.size,
    )?;
    let mut archive =
        VerifiedArchive::copy_from(downloaded, &checked.updates, &checked.hash, checked.size)?;
    let UpdateState::Checked(checked) = std::mem::take(state) else {
        unreachable!()
    };
    let installer = checked
        .layout
        .stage(
            checked.installation,
            &mut archive,
            &checked.updates,
            checked.current.clone(),
            checked.available.version,
        )
        .map_err(|err| stage_failed(err.to_string()))?;
    drop(download_lock);
    *state = UpdateState::Staged(Box::new(StagedUpdate {
        installer,
        install_lock: lock,
        cache,
        current: checked.current,
        updates: checked.updates,
    }));
    Ok(())
}

fn handover_sync(
    state: &mut UpdateState,
    shell: &RuntimeShell,
) -> Result<HandoverOutcome, UpdateFailure> {
    let UpdateState::Staged(staged) = state else {
        return Err(stage_failed("Download and stage an update first"));
    };
    refuse_pending_swap(&staged.updates)?;
    if shell.supervisor.command_spec().process_gate()
        != Some(&host_process_gate(&staged.updates, staged.installer.root()))
    {
        return Err(verify_failed(
            "Running Host and staged update need the same installation lock".into(),
        ));
    }
    if shell.app_version != staged.current
        || !staged
            .installer
            .matches_host(shell.supervisor.command_spec())
    {
        return Err(verify_failed(
            "Running Host does not match the staged update's old installation".into(),
        ));
    }
    let UpdateState::Staged(staged) = std::mem::take(state) else {
        unreachable!()
    };
    let StagedUpdate {
        installer,
        install_lock,
        cache,
        current,
        updates,
    } = *staged;
    let _active = ActiveSwap::begin(updates);
    let result = handover(&shell.maintenance, &shell.supervisor, &current, installer);
    match &result {
        Ok(HandoverOutcome::Swapped { .. }) => {
            *state = UpdateState::HandedOver;
            cache.remove_consumed();
        }
        Err(err) if err.code == "update_install_corrupted" => *state = UpdateState::Corrupted,
        _ => (),
    }
    drop(install_lock);
    result
}

pub(crate) async fn check(sys: System) -> Result<JsonValue, JsError> {
    let System {
        updater, data_dir, ..
    } = sys;
    blocking(move || check_sync(&mut *begin(&UPDATE)?, updater, data_dir))
        .await
        .map_err(|err| js_error(check_failed(err.to_string())))?
        .map_err(js_error)
}

pub(crate) async fn stage() -> Result<(), JsError> {
    blocking(move || stage_sync(&mut *begin(&UPDATE)?))
        .await
        .map_err(|err| js_error(stage_failed(err.to_string())))?
        .map_err(js_error)
}

pub(crate) fn discard() -> Result<(), JsError> {
    *begin(&UPDATE).map_err(js_error)? = UpdateState::Idle;
    Ok(())
}

pub(crate) async fn install() -> Result<(), JsError> {
    let outcome = blocking(move || {
        let mut state = begin(&UPDATE)?;
        let shell = active_shell().ok_or_else(|| stage_failed("Host supervisor is not started"))?;
        handover_sync(&mut state, &shell)
    })
    .await
    .map_err(|err| js_error(stage_failed(err.to_string())))?
    .map_err(js_error)?;
    if matches!(outcome, HandoverOutcome::Swapped { .. }) {
        desktop::restart();
    }
    Ok(())
}

fn check_local_handover(updates: &Path) -> Result<(), UpdateFailure> {
    let active = ACTIVE_SWAP.lock().expect("active swap lock poisoned");
    if active
        .as_ref()
        .is_some_and(|dir| dir == updates || updates.canonicalize().is_ok_and(|path| path == *dir))
    {
        return Err(in_progress());
    }
    Ok(())
}

pub(crate) fn check_host_execution(data_dir: Option<&Path>) -> Result<(), JsError> {
    if let Some(data_dir) = data_dir {
        let updates = data_dir.join("updates");
        check_local_handover(&updates)
            .and_then(|()| refuse_pending_swap(&updates))
            .map_err(js_error)?;
    }
    Ok(())
}

pub(crate) fn check_running_host(
    shell: &RuntimeShell,
    data_dir: Option<&Path>,
) -> Result<(), JsError> {
    if shell.supervisor.command_spec().process_gate().is_none() {
        check_host_execution(data_dir)?;
    } else if let Some(data_dir) = data_dir {
        check_local_handover(&data_dir.join("updates")).map_err(js_error)?;
    }
    shell.supervisor.check_install().map_err(js_error)
}

pub(crate) fn check_host_start(
    data_dir: Option<&Path>,
    version: &str,
) -> Result<Option<HostProcessGate>, JsError> {
    let Some(data_dir) = data_dir else {
        return Ok(None);
    };
    let updates = data_dir.join("updates");
    check_local_handover(&updates).map_err(js_error)?;
    let program = program_path().map_err(|err| js_error(check_failed(err.to_string())))?;
    if cfg!(any(target_os = "linux", target_os = "macos"))
        && let Some(root) = install_root(&program)
    {
        // Use the same key as check/stage, including while the bundle is moved aside.
        let root = root
            .canonicalize()
            .or_else(|err| {
                if err.kind() != std::io::ErrorKind::NotFound {
                    return Err(err);
                }
                Ok(root
                    .parent()
                    .ok_or(err)?
                    .canonicalize()?
                    .join(root.file_name().expect("installation name")))
            })
            .map_err(|err| js_error(check_failed(err.to_string())))?;
        prepare_updates_dir(&updates).map_err(js_error)?;
        let updates = updates
            .canonicalize()
            .map_err(|err| js_error(check_failed(err.to_string())))?;
        let gate = host_process_gate(&updates, &root);
        match gate.try_shared() {
            Ok(_) => return Ok(Some(gate)),
            Err(err) if err.code == "update_install_corrupted" => (),
            Err(err) => return Err(js_error(err)),
        }
        let program = program
            .canonicalize()
            .map_err(|err| js_error(install_corrupted(err.to_string())))?;
        repair_pending_swap(&updates, &program, version).map_err(js_error)?;
        return Ok(Some(gate));
    }
    refuse_pending_swap(&updates).map_err(js_error)?;
    Ok(None)
}

fn repair_pending_swap(updates: &Path, program: &Path, version: &str) -> Result<(), UpdateFailure> {
    let root = install_root(program)
        .ok_or_else(|| install_corrupted("Cannot locate the installation for repair"))?;
    let _lock = lock_install_root(updates, root)?;
    let _exclusive = host_process_gate(updates, root).try_exclusive()?;
    match refuse_pending_swap(updates) {
        Ok(()) => Ok(()),
        Err(err) if err.code == "update_install_corrupted" => {
            verify_repair(updates, root, program, version)
                .map_err(|err| install_corrupted(err.to_string()))
        }
        Err(err) => Err(err),
    }
}
