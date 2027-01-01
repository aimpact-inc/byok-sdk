//! NSH Mixed adapter crate connecting TSX UI to the UI-agnostic `byok-shell` Host supervisor.

mod bridge;
mod computer_access;
mod preference;
mod quit;
mod supervisor;
mod updater;
mod voice_settings;

#[cfg(test)]
mod tests;

use byok_shell::EXPECTED_BRIDGE_VERSION;
use nsh_core::JsonValue;
use nsh_core::prelude::*;

/// Bridge, Host supervisor lifecycle, and desktop quit hooks exposed to TSX from `byok-nsh-adapter`.
///
/// # Rust
///
/// Uses a process-wide `#[module]` singleton instead of a `#[class]` because only one
/// `HostSupervisor` + `MaintenanceLock` may own the storage root and survive TSX hot updates.
#[module]
pub struct ByokShell;

#[module]
impl ByokShell {
    /// Expected NDJSON bridge protocol version shared between shell and Host (`2`).
    pub fn bridge_version() -> u32 {
        EXPECTED_BRIDGE_VERSION
    }

    /// Starts or confirms the process-wide `HostSupervisor` using the NSH build version.
    pub fn start(app_version: Option<String>, sys: System) -> Result<JsonValue, JsError> {
        let app_version = app_version.as_deref().ok_or_else(|| {
            JsError::Error("NSH build version is required to start the Host".to_owned())
                .with_code("invalid_params")
        })?;
        supervisor::ensure_started(app_version, sys.data_dir.as_deref())
    }

    /// Restarts the active `HostSupervisor` off the engine thread after a stop or crash.
    pub async fn restart(sys: System) -> Result<(), JsError> {
        supervisor::restart_supervisor(sys.data_dir.as_deref()).await
    }

    /// Checks the packaged update feed for a signed whole-app update.
    pub async fn check_update(sys: System) -> Result<JsonValue, JsError> {
        updater::check(sys).await
    }

    /// Downloads and stages the checked update while the Host continues to run.
    pub async fn stage_update() -> Result<(), JsError> {
        updater::stage().await
    }

    /// Discards a checked or staged update and releases the installation lock.
    pub fn discard_update() -> Result<(), JsError> {
        updater::discard()
    }

    /// Hands over to a staged update on an explicit user action.
    pub async fn install_update() -> Result<(), JsError> {
        updater::install().await
    }

    /// Returns whether the app checks for and downloads updates by itself; on unless the user turned it off.
    pub fn auto_update(sys: System) -> bool {
        preference::AUTO_UPDATE.read(sys.data_dir.as_deref())
    }

    /// Stores whether the app checks for and downloads updates by itself, and returns the stored choice.
    pub fn set_auto_update(enabled: bool, sys: System) -> Result<bool, JsError> {
        preference::AUTO_UPDATE.save(sys.data_dir.as_deref(), enabled)
    }

    /// Returns whether the computer stays awake while Bots work; on unless the user turned it off.
    pub fn keep_awake(sys: System) -> bool {
        preference::KEEP_AWAKE.read(sys.data_dir.as_deref())
    }

    /// Stores whether the computer stays awake while Bots work, applies it at once, and returns the stored choice.
    pub async fn set_keep_awake(enabled: bool, sys: System) -> Result<bool, JsError> {
        supervisor::set_keep_awake(enabled, sys.data_dir.as_deref()).await
    }

    /// Returns whether the process-wide `HostSupervisor` singleton has been started.
    pub fn is_started() -> bool {
        supervisor::active_shell().is_some()
    }

    /// Returns the most recently observed `SupervisedHostState`, or `null` before first state arrives.
    pub fn state() -> Option<JsonValue> {
        supervisor::current_state()
    }

    /// Returns the latest OS sleep-inhibition error message object, or `null` when healthy.
    pub fn power_error() -> Option<JsonValue> {
        supervisor::current_power_error()
    }

    /// Executes one contract-allowlisted bridge RPC (`bridge-contract.json`); unallowlisted methods reject with `code: "unknown_method"`.
    pub async fn call(method: String, params: Option<JsonValue>, sys: System) -> Result<JsonValue, JsError> {
        bridge::dispatch_call(method, params, sys.data_dir.as_deref()).await
    }

    /// Subscribes to `SupervisedHostState` transitions on the engine thread and returns an unsubscribe `Stop` callback.
    pub fn on_state(
        sys: System,
        cx: CallCx<'_>,
        #[args(state)] listener: Callback<JsonValue>,
    ) -> Stop {
        supervisor::subscribe_state(&sys, cx, listener)
    }

    /// Subscribes to coalesced 50 ms Host state-changed hints and returns an unsubscribe `Stop` callback.
    pub fn on_state_hint(sys: System, cx: CallCx<'_>, listener: Callback<()>) -> Stop {
        supervisor::subscribe_state_hint(&sys, cx, listener)
    }

    /// Subscribes to OS sleep-inhibition acquisition errors and returns an unsubscribe `Stop` callback.
    pub fn on_power_error(
        sys: System,
        cx: CallCx<'_>,
        #[args(error)] listener: Callback<JsonValue>,
    ) -> Stop {
        supervisor::subscribe_power_error(&sys, cx, listener)
    }

    /// Subscribes to the Host's push events other than state (such as `watch.auth` during a Cloudflare sign-in), each the
    /// Host's whole object, and returns an unsubscribe `Stop` callback.
    pub fn on_host_event(
        sys: System,
        cx: CallCx<'_>,
        #[args(event)] listener: Callback<JsonValue>,
    ) -> Stop {
        supervisor::subscribe_host_event(&sys, cx, listener)
    }

    /// Subscribes to app shutdown initiation (before 10s Host graceful drain finishes) and returns an unsubscribe `Stop` callback.
    pub fn on_quitting(sys: System, cx: CallCx<'_>, listener: Callback<()>) -> Stop {
        supervisor::subscribe_quitting(&sys, cx, listener)
    }

    /// Registers native desktop quit hooks (`QuitMode::Explicit`, macOS system requests, and `on_quit_request` Host drain); returns `Stop`.
    pub fn install_quit_hooks(sys: System, cx: CallCx<'_>) -> Stop {
        quit::install_quit_hooks(&sys, cx)
    }

    /// Requests unified graceful application shutdown (draining `MaintenanceLock` and stopping the Host).
    pub fn request_quit(sys: System, cx: CallCx<'_>) {
        quit::request_quit(&sys, cx);
    }
}

/// Native module entrypoint imported in TSX as `import { ByokShell } from "byok-nsh-adapter"`.
#[native_module("byok-nsh-adapter")]
fn native(registry: &mut Registry) {
    registry.module::<ByokShell>();
}
