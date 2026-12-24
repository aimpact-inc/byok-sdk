//! Single generic contract-enforced transport (`ByokShell.call`) bridging TSX and `byok-shell`.

use std::future::{Future, poll_fn};
use std::path::{Path, PathBuf};
use std::pin::{Pin, pin};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::{SystemTime, UNIX_EPOCH};

use byok_shell::{
    BridgeContract, LoginItemView, MaintenanceLock, RestoreSuccess, SecretBytes, ShellRouteError,
    ShellRouter, StartFreshSuccess,
};
use nsh_core::JsonValue;
use nsh_core::element::desktop::{launch_at_login, quit, restart, set_launch_at_login};
use nsh_core::element::{
    AlertDialogRequest, DialogAnswer, DialogButton, DialogButtonStyle, DialogReply, Os, blocking,
    dialog, open_path, os,
};
use nsh_core::file_dialog::{FileDialog, FileFilter};
use nsh_core::prelude::*;
use zeroize::Zeroizing;

use crate::supervisor::active_shell;

/// Formats a filesystem-safe UTC ISO-8601 timestamp (`YYYY-MM-DDTHH-MM-SS.mmmZ`) matching `stampOf`.
pub(crate) fn format_utc_stamp(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let secs_of_day = total_secs.rem_euclid(86_400);
    let days = total_secs.div_euclid(86_400);

    // Howard Hinnant's civil-from-days algorithm.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);

    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}-{minute:02}-{second:02}.{millis:03}Z")
}

/// Validates a renderer method against the embedded `bridge-contract.json` allowlist before dispatching.
pub(crate) fn validate_renderer_method(method: &str) -> Result<(), JsError> {
    let contract = BridgeContract::load()
        .map_err(|err| JsError::Error(err.to_string()).with_code("contract_error"))?;
    if !contract.allows_renderer_method(method) {
        return Err(JsError::Error(format!(
            "Bridge method `{method}` is not allowed by bridge-contract.json"
        ))
        .with_code("unknown_method"));
    }
    Ok(())
}

/// Validates params for login-item and `keys.submit` routes without touching any OS subprocess.
pub(crate) fn parse_login_item_set_param(params: &JsonValue) -> Result<bool, JsError> {
    params
        .as_object()
        .and_then(|obj| obj.get("enabled"))
        .and_then(JsonValue::as_bool)
        .ok_or_else(|| {
            JsError::Error("settings.setLoginItem needs { enabled: boolean }".to_owned())
                .with_code("invalid_params")
        })
}

fn serialize_login_item(view: LoginItemView) -> Result<JsonValue, JsError> {
    serde_json::to_value(view)
        .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))
}

pub(crate) async fn handle_login_item_get_with<F, Fut>(
    current_os: Os,
    params: &JsonValue,
    read_enabled: F,
) -> Result<JsonValue, JsError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    if !params.is_null() {
        return Err(
            JsError::Error("settings.loginItem takes no params".to_owned())
                .with_code("invalid_params"),
        );
    }
    if !matches!(current_os, Os::MacOs | Os::Windows) {
        return serialize_login_item(LoginItemView {
            supported: false,
            enabled: false,
        });
    }
    let enabled = read_enabled().await;
    serialize_login_item(LoginItemView {
        supported: true,
        enabled,
    })
}

pub(crate) async fn handle_login_item_set_with<S, SFut, G, GFut, E>(
    current_os: Os,
    params: &JsonValue,
    set_enabled: S,
    read_enabled: G,
) -> Result<JsonValue, JsError>
where
    S: FnOnce(bool) -> SFut,
    SFut: std::future::Future<Output = Result<(), E>>,
    G: FnOnce() -> GFut,
    GFut: std::future::Future<Output = bool>,
    E: std::fmt::Display,
{
    let enabled = parse_login_item_set_param(params)?;
    if current_os == Os::Linux {
        return Err(
            JsError::Error("Login item is not supported on Linux".to_owned())
                .with_code("method_failed"),
        );
    }
    if !matches!(current_os, Os::MacOs | Os::Windows) {
        return Err(
            JsError::Error("Login item is not supported on this platform".to_owned())
                .with_code("method_failed"),
        );
    }
    set_enabled(enabled)
        .await
        .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?;
    let reported = read_enabled().await;
    serialize_login_item(LoginItemView {
        supported: true,
        enabled: reported,
    })
}

async fn handle_login_item_get(params: &JsonValue) -> Result<JsonValue, JsError> {
    handle_login_item_get_with(os(), params, launch_at_login).await
}

async fn handle_login_item_set(params: &JsonValue) -> Result<JsonValue, JsError> {
    handle_login_item_set_with(os(), params, set_launch_at_login, launch_at_login).await
}

fn selected_path(path: Option<PathBuf>, picker: &str) -> Result<JsonValue, JsError> {
    let Some(path) = path else {
        return Ok(JsonValue::Null);
    };
    if !path.is_absolute() {
        return Err(
            JsError::Error(format!("{picker} returned a non-absolute path"))
                .with_code("method_failed"),
        );
    }
    let path = path.to_str().ok_or_else(|| {
        JsError::Error(format!("{picker} returned a path that is not valid UTF-8"))
            .with_code("method_failed")
    })?;
    Ok(serde_json::json!({ "path": path }))
}

#[cfg(test)]
#[test]
fn picker_selection_requires_an_absolute_utf8_path() {
    let picker = "Folder picker";
    assert_eq!(selected_path(None, picker).unwrap(), JsonValue::Null);
    let relative = selected_path(Some(PathBuf::from("skill")), picker).unwrap_err();
    assert_eq!(relative.code(), Some("method_failed"));
    let absolute = std::env::current_dir().unwrap().join("skill");
    assert_eq!(
        selected_path(Some(absolute.clone()), picker).unwrap(),
        serde_json::json!({ "path": absolute })
    );

    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        let non_utf8 = absolute.join(std::ffi::OsString::from_vec(vec![0xff]));
        let error = selected_path(Some(non_utf8), picker).unwrap_err();
        assert_eq!(error.code(), Some("method_failed"));
    }
}

async fn handle_pick_file(params: &JsonValue) -> Result<JsonValue, JsError> {
    if !params.is_null() {
        return Err(
            JsError::Error("shell.pickFile takes no params".to_owned())
                .with_code("invalid_params"),
        );
    }
    let path = FileDialog::new()
        .open_file()
        .await
        .map_err(|err| JsError::Error(err).with_code("method_failed"))?;
    selected_path(path, "File picker")
}

async fn handle_pick_folder(params: &JsonValue) -> Result<JsonValue, JsError> {
    if !params.is_null() {
        return Err(
            JsError::Error("shell.pickFolder takes no params".to_owned())
                .with_code("invalid_params"),
        );
    }
    let path = FileDialog::new()
        .open_folder()
        .await
        .map_err(|err| JsError::Error(err).with_code("method_failed"))?;
    selected_path(path, "Folder picker")
}

/// The largest file `shell.saveFile` or `shell.print` writes: a report's CSV or print document is a few hundred KiB at
/// most (ADR-056 D17, D18).
const SAVE_FILE_MAX_BYTES: usize = 8 * 1024 * 1024;

/// The file types `shell.saveFile` writes, by extension, with the name its save dialog shows.
const SAVE_FILE_TYPES: [(&str, &str); 1] = [("csv", "CSV")];

/// The file type `shell.print` writes: a self-contained HTML document.
const PRINT_FILE_TYPES: [(&str, &str); 1] = [("html", "HTML")];

/// `{ name, <body> }`: a plain file name (no folder) whose extension is one of `types`, and its contents.
fn parse_file_params(
    method: &str,
    body: &str,
    types: &[(&str, &'static str)],
    params: &JsonValue,
) -> Result<(String, &'static str, String), JsError> {
    let invalid = |message: &str| JsError::Error(format!("{method}: {message}")).with_code("invalid_params");
    let shape = format!("params must be {{ name, {body} }}");
    let object = params.as_object().ok_or_else(|| invalid(&shape))?;
    if object.len() != 2 {
        return Err(invalid(&shape));
    }
    let name = object.get("name").and_then(JsonValue::as_str).ok_or_else(|| invalid("name must be a string"))?;
    let text = object.get(body).and_then(JsonValue::as_str).ok_or_else(|| invalid(&format!("{body} must be a string")))?;
    if name.is_empty() || name.chars().count() > 120 || name.contains(['/', '\\', ':', '\0']) || name.starts_with('.') {
        return Err(invalid("name must be a plain file name of 1 to 120 characters"));
    }
    let extension = Path::new(name).extension().and_then(|extension| extension.to_str()).unwrap_or_default();
    let kind = types
        .iter()
        .find(|(known, _)| known.eq_ignore_ascii_case(extension))
        .map(|(_, kind)| *kind)
        .ok_or_else(|| invalid(&format!("name must end in .{}", types[0].0)))?;
    if text.len() > SAVE_FILE_MAX_BYTES {
        return Err(invalid(&format!("{body} is larger than 8 MiB")));
    }
    Ok((name.to_owned(), kind, text.to_owned()))
}

/// `shell.saveFile`'s `{ name, text }`: a `.csv` file name and its contents.
pub(crate) fn parse_save_file_params(params: &JsonValue) -> Result<(String, &'static str, String), JsError> {
    parse_file_params("shell.saveFile", "text", &SAVE_FILE_TYPES, params)
}

/// `shell.print`'s `{ name, html }`: an `.html` file name and the document.
pub(crate) fn parse_print_params(params: &JsonValue) -> Result<(String, String), JsError> {
    parse_file_params("shell.print", "html", &PRINT_FILE_TYPES, params).map(|(name, _, html)| (name, html))
}

#[cfg(test)]
#[test]
fn save_file_params_take_a_plain_csv_name_and_bounded_text() {
    let ok = serde_json::json!({ "name": "HBLH report r3.csv", "text": "a,b\r\n" });
    let (name, kind, text) = parse_save_file_params(&ok).unwrap();
    assert_eq!((name.as_str(), kind, text.as_str()), ("HBLH report r3.csv", "CSV", "a,b\r\n"));
    for bad in [
        serde_json::json!(null),
        serde_json::json!({ "name": "r.csv" }),
        serde_json::json!({ "name": "r.csv", "text": "", "extra": 1 }),
        serde_json::json!({ "name": "../r.csv", "text": "" }),
        serde_json::json!({ "name": "C:r.csv", "text": "" }),
        serde_json::json!({ "name": ".csv", "text": "" }),
        serde_json::json!({ "name": "r.exe", "text": "" }),
        serde_json::json!({ "name": "r.csv", "text": "x".repeat(SAVE_FILE_MAX_BYTES + 1) }),
    ] {
        assert_eq!(parse_save_file_params(&bad).unwrap_err().code(), Some("invalid_params"), "{bad}");
    }
}

/// Shows the save dialog with `name` suggested and writes `text` where the user chose: `{ path }`, or null when
/// cancelled. Only the user's choice decides the folder; the renderer never names a path (ADR-056 D17).
async fn handle_save_file(params: &JsonValue) -> Result<JsonValue, JsError> {
    let (name, kind, text) = parse_save_file_params(params)?;
    let extension = Path::new(&name).extension().and_then(|extension| extension.to_str()).unwrap_or_default().to_ascii_lowercase();
    let chosen = FileDialog::new()
        .file_name(name)
        .filter(FileFilter::new(kind, [extension]))
        .save_file()
        .await
        .map_err(|err| JsError::Error(err).with_code("method_failed"))?;
    let Some(path) = chosen else {
        return Ok(JsonValue::Null);
    };
    let shown = selected_path(Some(path.clone()), "Save dialog")?;
    blocking(move || std::fs::write(&path, text.as_bytes()))
        .await
        .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?
        .map_err(|err| JsError::Error(format!("Could not write the file: {err}")).with_code("method_failed"))?;
    Ok(shown)
}

#[cfg(test)]
#[test]
fn print_params_take_a_plain_html_name_and_bounded_html() {
    let ok = serde_json::json!({ "name": "HBLH report.html", "html": "<!DOCTYPE html>" });
    assert_eq!(parse_print_params(&ok).unwrap(), ("HBLH report.html".to_owned(), "<!DOCTYPE html>".to_owned()));
    for bad in [
        serde_json::json!({ "name": "r.html", "text": "" }),
        serde_json::json!({ "name": "r.csv", "html": "" }),
        serde_json::json!({ "name": "r.htm", "html": "" }),
        serde_json::json!({ "name": "../r.html", "html": "" }),
        serde_json::json!({ "name": "r.html", "html": "", "extra": 1 }),
        serde_json::json!({ "name": "r.html", "html": "x".repeat(SAVE_FILE_MAX_BYTES + 1) }),
    ] {
        assert_eq!(parse_print_params(&bad).unwrap_err().code(), Some("invalid_params"), "{bad}");
    }
}

/// The folder in the app's data folder that holds the print document, only the latest one.
const PRINT_FOLDER: &str = "print";

/// Writes `html` as `name` in `folder`, after removing the documents earlier prints left there.
fn write_print_file(folder: &Path, name: &str, html: &str) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(folder)?;
    for entry in std::fs::read_dir(folder)? {
        let path = entry?.path();
        if path.is_file() && path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("html")) {
            std::fs::remove_file(&path)?;
        }
    }
    let path = folder.join(name);
    std::fs::write(&path, html.as_bytes())?;
    Ok(path)
}

#[cfg(test)]
#[test]
fn a_print_replaces_the_last_print_document() {
    let folder = std::env::temp_dir().join(format!("byok-print-test-{}", std::process::id())).join(PRINT_FOLDER);
    let first = write_print_file(&folder, "a.html", "one").unwrap();
    std::fs::write(folder.join("keep.txt"), "other").unwrap();
    let second = write_print_file(&folder, "b.html", "two").unwrap();
    assert!(!first.exists());
    assert_eq!(std::fs::read_to_string(&second).unwrap(), "two");
    assert!(folder.join("keep.txt").exists());
    std::fs::remove_dir_all(folder.parent().unwrap()).unwrap();
}

/// Copies a Host-owned static page shell file to the destination chosen in the native save dialog (ADR-0070 D7).
/// Verifies `src` is a regular file (never follows a symlink) and reads before writing so identical paths cannot truncate.
fn copy_page_file(src: &Path, dest: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(src)?;
    if !meta.file_type().is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "page source is not a regular file",
        ));
    }
    let bytes = std::fs::read(src)?;
    std::fs::write(dest, &bytes)
}

#[cfg(test)]
#[test]
fn copy_page_file_copies_regular_html_and_rejects_missing_source() {
    let folder = std::env::temp_dir().join(format!("byok-page-copy-test-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let src = folder.join("v1.html");
    let dest = folder.join("exported.html");
    std::fs::write(&src, "<!DOCTYPE html><html></html>").unwrap();
    copy_page_file(&src, &dest).unwrap();
    assert_eq!(std::fs::read_to_string(&dest).unwrap(), "<!DOCTYPE html><html></html>");
    assert!(copy_page_file(&folder.join("missing.html"), &dest).is_err());
    std::fs::remove_dir_all(&folder).unwrap();
}

/// Writes a report's print document in the app's print folder and opens it in the default app for HTML, the browser,
/// whose print dialog prints it or saves a PDF (ADR-056 D18): `{ path }`. The renderer names only the file; NSH's own
/// `open_path` opens it, which native code reaches without a capability (`openUrl` stays https-only).
async fn handle_print(params: &JsonValue, data_dir: Option<&Path>) -> Result<JsonValue, JsError> {
    let (name, html) = parse_print_params(params)?;
    let folder = data_dir
        .ok_or_else(|| JsError::Error("shell.print: the app has no data folder".to_owned()).with_code("method_failed"))?
        .join(PRINT_FOLDER);
    let path = blocking(move || write_print_file(&folder, &name, &html))
        .await
        .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?
        .map_err(|err| JsError::Error(format!("Could not write the print document: {err}")).with_code("method_failed"))?;
    open_path(path.clone()).await.map_err(|err| JsError::Error(err).with_code("method_failed"))?;
    selected_path(Some(path), "shell.print")
}

#[test]
fn folder_picker_rejects_params_before_opening_dialog() {
    let params = serde_json::json!({ "path": "ignored" });
    let mut call = pin!(dispatch_call("shell.pickFolder".to_owned(), Some(params), None));
    let mut context = Context::from_waker(Waker::noop());
    let Poll::Ready(Err(error)) = call.as_mut().poll(&mut context) else {
        panic!("expected dispatch to refuse the params immediately");
    };
    assert_eq!(error.code(), Some("invalid_params"));
}

pub(crate) fn execute_restore_sync(
    router: &ShellRouter,
    app_version: &str,
    stamp: &str,
) -> (Result<RestoreSuccess, ShellRouteError>, bool) {
    let relaunched = AtomicBool::new(false);
    let out = router.restore(app_version, stamp, |failure| {
        if let Some(err) = failure {
            log::error!("Recovery restore failed ({}): {}", err.code, err.message);
        }
        relaunched.store(true, Ordering::Release);
    });
    (out, relaunched.load(Ordering::Acquire))
}

pub(crate) fn execute_start_fresh_sync(
    router: &ShellRouter,
    stamp: &str,
) -> (Result<StartFreshSuccess, ShellRouteError>, bool) {
    let relaunched = AtomicBool::new(false);
    let out = router.start_fresh(stamp, |failure| {
        if let Some(err) = failure {
            log::error!("Recovery startFresh failed ({}): {}", err.code, err.message);
        }
        relaunched.store(true, Ordering::Release);
    });
    (out, relaunched.load(Ordering::Acquire))
}

/// Builds the blocking native alert shown before `desktop::restart()` when a post-stop recovery
/// refusal occurs so the coded refusal reaches the user across the relaunch.
pub(crate) fn recovery_failure_dialog(err: &ShellRouteError) -> AlertDialogRequest {
    AlertDialogRequest {
        id: 0,
        title: Some("Recovery failed".to_owned()),
        message: Some(format!(
            "{}\n\nError code: {}\n\nThe app restarts. Stores that were moved aside keep their data beside their directories (*.aside-*).",
            err.message, err.code
        )),
        buttons: vec![DialogButton {
            text: "Restart".to_owned(),
            style: DialogButtonStyle::Default,
        }],
        cancelable: false,
        sheet: false,
        input: None,
    }
}

/// Opens the native recovery refusal dialog and pairs its answer future with its [`DialogCloser`]
/// so a pending quit request can dismiss the alert on the engine thread before calling `desktop::quit()`.
pub(crate) fn open_recovery_failure_dialog(
    dlg: AlertDialogRequest,
) -> (DialogAnswer, impl FnOnce()) {
    let answer = dialog(dlg);
    let closer = answer.closer();
    (answer, move || closer.close())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RecoveryDialogOutcome {
    Acknowledged,
    QuitRequested,
}

struct QuitSignalState {
    fired: bool,
    waker: Option<Waker>,
}

struct QuitSignalFuture {
    state: Arc<Mutex<QuitSignalState>>,
}

impl QuitSignalFuture {
    fn new(maintenance: &MaintenanceLock) -> Self {
        let state = Arc::new(Mutex::new(QuitSignalState {
            fired: false,
            waker: None,
        }));
        let listener_state = Arc::clone(&state);
        maintenance.on_quit_requested(move || {
            let waker = {
                let mut guard = listener_state.lock().expect("quit signal lock poisoned");
                guard.fired = true;
                guard.waker.take()
            };
            if let Some(waker) = waker {
                waker.wake();
            }
        });
        Self { state }
    }
}

impl Future for QuitSignalFuture {
    type Output = ();

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let mut guard = self.state.lock().expect("quit signal lock poisoned");
        if guard.fired {
            return Poll::Ready(());
        }
        guard.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

impl Drop for QuitSignalFuture {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.waker = None;
        }
    }
}

struct CloseDialogGuard<C: FnOnce()>(Option<C>);

impl<C: FnOnce()> CloseDialogGuard<C> {
    fn close_now(&mut self) {
        if let Some(close) = self.0.take() {
            close();
        }
    }

    fn disarm(&mut self) {
        let _ = self.0.take();
    }
}

impl<C: FnOnce()> Drop for CloseDialogGuard<C> {
    fn drop(&mut self) {
        self.close_now();
    }
}

async fn await_recovery_failure_dialog<DFut, C>(
    maintenance: &MaintenanceLock,
    dialog_handle: (DFut, C),
) -> RecoveryDialogOutcome
where
    DFut: Future<Output = DialogReply>,
    C: FnOnce(),
{
    let (dialog_fut, close_dialog) = dialog_handle;
    let mut dialog_fut = pin!(dialog_fut);
    let mut quit_fut = pin!(QuitSignalFuture::new(maintenance));
    let mut close_guard = CloseDialogGuard(Some(close_dialog));

    poll_fn(|cx| {
        if quit_fut.as_mut().poll(cx).is_ready() {
            close_guard.close_now();
            return Poll::Ready(RecoveryDialogOutcome::QuitRequested);
        }
        if dialog_fut.as_mut().poll(cx).is_ready() {
            close_guard.disarm();
            let outcome = if maintenance.is_quitting() {
                RecoveryDialogOutcome::QuitRequested
            } else {
                RecoveryDialogOutcome::Acknowledged
            };
            return Poll::Ready(outcome);
        }
        Poll::Pending
    })
    .await
}

pub(crate) async fn finish_recovery_call<T, D, DFut, C, R, Q>(
    outcome: Result<T, ShellRouteError>,
    relaunched: bool,
    maintenance: &MaintenanceLock,
    show_failure_dialog: D,
    on_restart: R,
    on_quit: Q,
) -> Result<JsonValue, JsError>
where
    T: serde::Serialize,
    D: FnOnce(AlertDialogRequest) -> (DFut, C),
    DFut: Future<Output = DialogReply>,
    C: FnOnce(),
    R: FnOnce(),
    Q: FnOnce(),
{
    if relaunched {
        if maintenance.is_quitting() {
            on_quit();
        } else if let Err(err) = &outcome {
            match await_recovery_failure_dialog(
                maintenance,
                show_failure_dialog(recovery_failure_dialog(err)),
            )
            .await
            {
                RecoveryDialogOutcome::Acknowledged => on_restart(),
                RecoveryDialogOutcome::QuitRequested => on_quit(),
            }
        } else {
            on_restart();
        }
    }
    let success = outcome.map_err(|err| JsError::Error(err.message).with_code(&err.code))?;
    serde_json::to_value(success)
        .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))
}

/// Executes one contract-allowlisted bridge call on behalf of TSX (`method`, optional JSON `params`).
pub(crate) async fn dispatch_call(
    method: String,
    params: Option<JsonValue>,
    data_dir: Option<&Path>,
) -> Result<JsonValue, JsError> {
    validate_renderer_method(&method)?;
    let params = params.unwrap_or(JsonValue::Null);

    match method.as_str() {
        "settings.loginItem" => return handle_login_item_get(&params).await,
        "settings.setLoginItem" => return handle_login_item_set(&params).await,
        "shell.pickFile" => return handle_pick_file(&params).await,
        "shell.pickFolder" => return handle_pick_folder(&params).await,
        "shell.saveFile" => return handle_save_file(&params).await,
        "shell.print" => return handle_print(&params, data_dir).await,
        "shell.computerAccess" => return crate::computer_access::handle_status(&params),
        "shell.requestComputerAccess" => {
            return blocking(move || crate::computer_access::handle_request(&params))
                .await
                .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?;
        }
        "shell.openVoiceSettings" => {
            return blocking(move || crate::voice_settings::handle(&params))
                .await
                .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?;
        }
        _ => {}
    }

    let Some(shell) = active_shell() else {
        crate::updater::check_host_execution(data_dir)?;
        return Err(
            JsError::Error("Host supervisor is not started".to_owned()).with_code("host_exited")
        );
    };
    crate::updater::check_running_host(&shell, data_dir)?;
    let router = shell.router;
    let maintenance = shell.maintenance;

    match method.as_str() {
        "keys.submit" => {
            if !params.is_object() {
                return Err(JsError::Error(
                    "keys.submit needs an object CustodyChange payload".to_owned(),
                )
                .with_code("invalid_params"));
            }
            let mut raw = Zeroizing::new(
                serde_json::to_vec(&params)
                    .map_err(|err| JsError::Error(err.to_string()).with_code("invalid_params"))?,
            );
            drop(params);
            let secret = SecretBytes::new(std::mem::take(&mut *raw));
            blocking(move || router.dispatch_keys_submit(secret))
                .await
                .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?
                .map_err(|err| JsError::Error(err.message).with_code(&err.code))
        }
        "shell.restore" => {
            if !params.is_null() {
                return Err(JsError::Error("shell.restore takes no params".to_owned())
                    .with_code("invalid_params"));
            }
            let stamp = format_utc_stamp(SystemTime::now());
            let app_version = shell.app_version;
            let (out, relaunched) =
                blocking(move || execute_restore_sync(&router, &app_version, &stamp))
                    .await
                    .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?;
            finish_recovery_call(
                out,
                relaunched,
                &maintenance,
                open_recovery_failure_dialog,
                restart,
                quit,
            )
            .await
        }
        "shell.openMemory" => {
            let path = blocking(move || router.memory_file(&params))
                .await
                .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?
                .map_err(|err| JsError::Error(err.message).with_code(&err.code))?;
            // NSH's own file services, which native code reaches without a capability; `openUrl` stays https-only.
            open_path(path).await.map_err(|err| JsError::Error(err).with_code("method_failed"))?;
            Ok(JsonValue::Null)
        }
        "shell.openPage" => {
            let page = blocking(move || router.page_file("shell.openPage", &params))
                .await
                .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?
                .map_err(|err| JsError::Error(err.message).with_code(&err.code))?;
            open_path(page.path.clone())
                .await
                .map_err(|err| JsError::Error(err).with_code("method_failed"))?;
            selected_path(Some(page.path), "shell.openPage")
        }
        "shell.savePage" => {
            let page = blocking(move || router.page_file("shell.savePage", &params))
                .await
                .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?
                .map_err(|err| JsError::Error(err.message).with_code(&err.code))?;
            let chosen = FileDialog::new()
                .file_name(page.name)
                .filter(FileFilter::new("HTML", ["html"]))
                .save_file()
                .await
                .map_err(|err| JsError::Error(err).with_code("method_failed"))?;
            let Some(dest) = chosen else {
                return Ok(JsonValue::Null);
            };
            let shown = selected_path(Some(dest.clone()), "Save dialog")?;
            let src = page.path;
            blocking(move || copy_page_file(&src, &dest))
                .await
                .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?
                .map_err(|err| {
                    JsError::Error(format!("Could not copy the page file: {err}"))
                        .with_code("method_failed")
                })?;
            Ok(shown)
        }
        "shell.startFresh" => {
            if !params.is_null() {
                return Err(
                    JsError::Error("shell.startFresh takes no params".to_owned())
                        .with_code("invalid_params"),
                );
            }
            let stamp = format_utc_stamp(SystemTime::now());
            let (out, relaunched) = blocking(move || execute_start_fresh_sync(&router, &stamp))
                .await
                .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?;
            finish_recovery_call(
                out,
                relaunched,
                &maintenance,
                open_recovery_failure_dialog,
                restart,
                quit,
            )
            .await
        }
        _ => blocking(move || router.dispatch_renderer(&method, params))
            .await
            .map_err(|err| JsError::Error(err.to_string()).with_code("method_failed"))?
            .map_err(|err| JsError::Error(err.message).with_code(&err.code)),
    }
}
