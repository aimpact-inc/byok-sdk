//! Custody one-shot stdin pipeline: secret redaction, Rust-buffer zeroing, submit timeout lock preservation, and list kill semantics.

use std::fmt;
use std::io::Write;
use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;
use zeroize::Zeroizing;

use crate::bridge::BridgeErrorCode;
use crate::command::{CommandError, HostCommandSpec, run_host_command_with_stdin};
use crate::host::HostSupervisor;
use crate::maintenance::MaintenanceLock;

/// Default deadline waiting on a custody subprocess (`30s`).
pub const DEFAULT_CUSTODY_DEADLINE: Duration = Duration::from_secs(30);

/// Rust-owned byte buffer carrying a secret-bearing JSON payload to custody stdin.
///
/// Automatically zeroized on drop and redacted in `Debug` output. QuickJS heap strings
/// created prior to FFI entry are not zeroizable from Rust and remain outside this guarantee.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretBytes(Zeroizing<Vec<u8>>);

impl SecretBytes {
    /// Wraps raw UTF-8/bytes in a `Zeroizing` buffer.
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(Zeroizing::new(bytes))
    }

    /// Wraps UTF-8 text in a `Zeroizing` buffer.
    pub fn from_string(mut raw: String) -> Self {
        let bytes = Zeroizing::new(std::mem::take(&mut raw).into_bytes());
        Self(bytes)
    }

    /// Returns a read-only view for single-shot stdin transmission.
    pub fn as_bytes(&self) -> &[u8] {
        self.0.as_slice()
    }
}

impl fmt::Debug for SecretBytes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretBytes([REDACTED])")
    }
}

/// Secret-free failure returned by custody operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustodyError {
    pub code: String,
    pub message: String,
}

impl CustodyError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl fmt::Display for CustodyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for CustodyError {}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum CustodyWireReceipt {
    SubmitOk {
        ok: bool,
        status: Value,
    },
    ListOk {
        ok: bool,
        statuses: Vec<Value>,
    },
    SourcesOk {
        ok: bool,
        sources: Value,
    },
    Refusal {
        ok: bool,
        code: String,
        message: String,
    },
}

// Only inspect routing metadata. Serde skips every other field (including
// secret) without allocating a second copy of the secret-bearing payload.
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SubmitOp {
    List,
    Sources,
    ToolCredential,
    ToolToken,
    PluginSecret,
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct SubmitProbe<'a> {
    op: SubmitOp,
    revision: Option<&'a str>,
}

fn submit_tool_revision(bytes: &[u8]) -> Result<Option<String>, CustodyError> {
    let invalid = || CustodyError::new("custody_request_invalid", "Invalid custody request");
    let probe: SubmitProbe<'_> = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    match probe.op {
        SubmitOp::List | SubmitOp::Sources => Err(CustodyError::new(
            "invalid_params",
            "keys.submit takes a change; keys.list and keys.sources read",
        )),
        SubmitOp::ToolCredential | SubmitOp::ToolToken | SubmitOp::PluginSecret => {
            let revision = probe.revision.filter(|v| {
                v.len() == 64 && v.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            }).ok_or_else(invalid)?;
            Ok(Some(revision.to_owned()))
        }
        SubmitOp::Other => Ok(None),
    }
}

// Tool custody (a program's key, a server's access token or a plugin's key) has no provider profile to refresh.
// Only a matching receipt may go back to Settings, never arbitrary helper output or OS error text.
fn tool_receipt(receipt: Value, revision: String) -> Result<Value, CustodyError> {
    let expected = serde_json::json!({ "revision": revision, "stored": true });
    if receipt["ok"] == true && receipt["status"] == expected {
        return Ok(expected);
    }
    let code = match (receipt["ok"].as_bool(), receipt["code"].as_str()) {
        (Some(false), Some("custody_request_invalid")) => "custody_request_invalid",
        (Some(false), Some("tool_binding_changed")) => "tool_binding_changed",
        (Some(false), Some("tool_store_unavailable")) => "tool_store_unavailable",
        _ => "custody_failed",
    };
    Err(CustodyError::new(code, "Could not confirm tool key storage"))
}

fn refresh_profiles(
    supervisor: Option<&HostSupervisor>,
    saved: bool,
    deadline: Duration,
) -> Result<(), CustodyError> {
    let Some(supervisor) = supervisor else {
        return Ok(());
    };
    match supervisor.call_shell_to_host_timeout("keys.profilesChanged", Value::Null, deadline) {
        Ok(_) => Ok(()),
        Err(err)
            if matches!(
                err.code,
                BridgeErrorCode::HostExited | BridgeErrorCode::UnknownMethod
            ) =>
        {
            Ok(())
        }
        Err(err) if err.code == BridgeErrorCode::CallTimeout => Err(CustodyError::new(
            "catalog_refresh_timeout",
            format!(
                "{} Reload stored providers; do not repeat the save.",
                if saved {
                    "The key change was saved, but the Host has not confirmed its catalog update."
                } else {
                    "Stored providers were read, but the Host has not confirmed its catalog update."
                }
            ),
        )),
        Err(err) => Err(CustodyError::new(
            "catalog_refresh_failed",
            format!(
                "{} ({err})",
                if saved {
                    "The key change was saved, but the Host could not reload stored providers."
                } else {
                    "Stored providers were read, but the Host could not reload them."
                }
            ),
        )),
    }
}

fn parse_refusal_or_invalid(receipt: Value, code: Option<i32>, label: &str) -> Result<CustodyWireReceipt, CustodyError> {
    let parsed: CustodyWireReceipt = serde_json::from_value(receipt).map_err(|err| {
        CustodyError::new(
            "custody_failed",
            format!("Custody child returned unexpected {label} receipt schema: {err}"),
        )
    })?;
    match parsed {
        CustodyWireReceipt::Refusal {
            ok: false,
            code,
            message,
        } => Err(CustodyError::new(code, message)),
        CustodyWireReceipt::Refusal { ok: true, .. } => Err(CustodyError::new(
            "custody_failed",
            "Custody receipt claimed ok=true without payload",
        )),
        other => {
            if code != Some(0) {
                return Err(CustodyError::new(
                    "custody_exited",
                    format!("Custody child exited with code {code:?} after a receipt"),
                ));
            }
            Ok(other)
        }
    }
}

fn check_install_before_custody(supervisor: Option<&HostSupervisor>) -> Result<(), CustodyError> {
    if let Some(supervisor) = supervisor {
        supervisor.check_install().map_err(|err| CustodyError::new(err.code, err.message))?;
    }
    Ok(())
}

/// Executes `keys.submit` through a disposable custody child, zeroizing `payload` on drop/return
/// and NEVER killing the child on timeout so in-flight OS keychain / SQLite configuration locks stay intact.
pub fn submit_to_custody(
    command: &HostCommandSpec,
    custody_subcommand: &str,
    payload: SecretBytes,
    deadline: Duration,
    maintenance_lock: Option<&MaintenanceLock>,
    supervisor: Option<&HostSupervisor>,
) -> Result<Value, CustodyError> {
    // Reserve custody exclusion atomically before spawning child and hold it until the child exits (even past timeout).
    let custody_guard = match maintenance_lock {
        Some(lock) => Some(lock.try_begin_custody().map_err(|_| {
            CustodyError::new(
                "PROVIDER_CONFIGURATION_BUSY",
                "Cannot change provider keys while an app update or recovery action is running",
            )
        })?),
        None => None,
    };

    check_install_before_custody(supervisor)?;
    let tool_revision = submit_tool_revision(payload.as_bytes())?;
    let outcome = run_host_command_with_stdin(
        command,
        &[custody_subcommand],
        move |stdin| {
            // Write and immediately drop (zeroize) the secret buffer before blocking up to `deadline`.
            let write_res = stdin.write_all(payload.as_bytes()).and_then(|_| stdin.flush());
            drop(payload);
            write_res
        },
        Some(deadline),
        false,
        custody_guard,
        None,
    );

    let outcome = match outcome {
        Ok(ok) => ok,
        Err(CommandError::Admission(err)) => return Err(CustodyError::new(err.code, err.message)),
        Err(CommandError::Timeout { .. }) if tool_revision.is_some() => {
            return Err(CustodyError::new(
                "custody_timeout",
                "Tool key storage may still complete. Check the connection before trying again.",
            ));
        }
        Err(CommandError::Timeout { .. }) => {
            return Err(CustodyError::new(
                "custody_timeout",
                format!(
                    "Key storage did not answer within {} seconds and is still working, perhaps waiting for a system unlock prompt; the change may still be saved, so reload stored providers before trying again.",
                    deadline.as_secs()
                ),
            ));
        }
        Err(CommandError::Spawn(msg)) | Err(CommandError::WriteStdin(msg)) | Err(CommandError::InvalidReceipt(msg)) => {
            return Err(CustodyError::new("custody_exited", msg));
        }
        Err(CommandError::InconsistentExit { code }) => {
            return Err(CustodyError::new(
                "custody_exited",
                format!("Custody child exited with code {code:?} after writing a receipt"),
            ));
        }
    };

    if let Some(revision) = tool_revision {
        // The command runner already rejects successful receipts with a nonzero exit.
        return tool_receipt(outcome.receipt, revision);
    }
    match parse_refusal_or_invalid(outcome.receipt, outcome.exit_code, "submit")? {
        CustodyWireReceipt::SubmitOk { ok: true, status } => {
            refresh_profiles(supervisor, true, deadline)?;
            Ok(status)
        }
        CustodyWireReceipt::SubmitOk { ok: false, .. } => Err(CustodyError::new(
            "custody_failed",
            "Custody submit receipt marked ok=false without error code",
        )),
        CustodyWireReceipt::ListOk { .. } | CustodyWireReceipt::SourcesOk { .. } => Err(CustodyError::new(
            "custody_failed",
            "Custody child answered a change with a read",
        )),
        CustodyWireReceipt::Refusal { .. } => unreachable!(),
    }
}

/// Runs one secret-free read (`list` or `sources`) in a custody child, holding `maintenance_lock` custody exclusion
/// until child exit and terminating on timeout (`kill_on_timeout = true`).
fn read_from_custody(
    command: &HostCommandSpec,
    custody_subcommand: &str,
    op: &str,
    what: &str,
    deadline: Duration,
    maintenance_lock: Option<&MaintenanceLock>,
    supervisor: Option<&HostSupervisor>,
) -> Result<CustodyWireReceipt, CustodyError> {
    let custody_guard = match maintenance_lock {
        Some(lock) => Some(lock.try_begin_custody().map_err(|_| {
            CustodyError::new(
                "PROVIDER_CONFIGURATION_BUSY",
                format!("Cannot read {what} while an app update or recovery action is running"),
            )
        })?),
        None => None,
    };

    check_install_before_custody(supervisor)?;
    let request = format!(r#"{{"op":"{op}"}}"#);
    let outcome = run_host_command_with_stdin(
        command,
        &[custody_subcommand],
        move |stdin| stdin.write_all(request.as_bytes()).and_then(|_| stdin.flush()),
        Some(deadline),
        true,
        custody_guard,
        None,
    )
    .map_err(|err| match err {
        CommandError::Admission(err) => CustodyError::new(err.code, err.message),
        CommandError::Timeout { .. } => CustodyError::new(
            "custody_timeout",
            format!(
                "Key storage did not read {what} within {} seconds, perhaps waiting for a system unlock prompt. Nothing was changed; answer any prompt, then try again.",
                deadline.as_secs()
            ),
        ),
        other => CustodyError::new("custody_exited", other.to_string()),
    })?;
    parse_refusal_or_invalid(outcome.receipt, outcome.exit_code, op)
}

/// Lists stored provider statuses via custody child.
pub fn list_from_custody(
    command: &HostCommandSpec,
    custody_subcommand: &str,
    deadline: Duration,
    maintenance_lock: Option<&MaintenanceLock>,
    supervisor: Option<&HostSupervisor>,
) -> Result<Vec<Value>, CustodyError> {
    match read_from_custody(command, custody_subcommand, "list", "stored providers", deadline, maintenance_lock, supervisor)? {
        CustodyWireReceipt::ListOk { ok: true, statuses } => {
            refresh_profiles(supervisor, false, deadline)?;
            Ok(statuses)
        }
        CustodyWireReceipt::ListOk { ok: false, .. } => Err(CustodyError::new(
            "custody_failed",
            "Custody list receipt marked ok=false without error code",
        )),
        CustodyWireReceipt::SubmitOk { .. } | CustodyWireReceipt::SourcesOk { .. } => Err(CustodyError::new(
            "custody_failed",
            "Custody child answered a list with something else",
        )),
        CustodyWireReceipt::Refusal { .. } => unreachable!(),
    }
}

/// Reads the owner's providers in other apps (cc-switch) via custody child, secret-free (ADR-0071).
pub fn sources_from_custody(
    command: &HostCommandSpec,
    custody_subcommand: &str,
    deadline: Duration,
    maintenance_lock: Option<&MaintenanceLock>,
    supervisor: Option<&HostSupervisor>,
) -> Result<Value, CustodyError> {
    match read_from_custody(command, custody_subcommand, "sources", "other apps' providers", deadline, maintenance_lock, supervisor)? {
        CustodyWireReceipt::SourcesOk { ok: true, sources } => Ok(sources),
        CustodyWireReceipt::SourcesOk { ok: false, .. } => Err(CustodyError::new(
            "custody_failed",
            "Custody sources receipt marked ok=false without error code",
        )),
        CustodyWireReceipt::SubmitOk { .. } | CustodyWireReceipt::ListOk { .. } => Err(CustodyError::new(
            "custody_failed",
            "Custody child answered sources with something else",
        )),
        CustodyWireReceipt::Refusal { .. } => unreachable!(),
    }
}
