//! Narrow device-only opaque key-blob storage `nshm` for mobile clients (ADR-0079 D4).
//!
//! Stores, reads, and deletes opaque binary blobs in iOS Keychain (device-only, non-iCloud-synced)
//! and Android Keystore-backed non-backed-up private app storage. Contains zero cryptographic
//! protocol logic (no HPKE, ECDH, ECDSA, HKDF, AES-GCM implementation, or wire framing).
//!
//! Non-mobile hosts fail closed with [`KeychainErrorCode::Unavailable`] unless an explicit
//! headless test harness injects the test-only in-memory backend (`nsh test` via
//! `app.fake("byok-keychain", "useMemory")`) or Rust unit tests construct [`MemoryBackend`]
//! directly under `cfg(test)`.

pub mod android;
pub mod ios;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(crate) mod fake;
#[cfg(any(test, not(any(target_os = "ios", target_os = "android"))))]
pub mod memory;

#[cfg(test)]
mod tests;

use std::fmt;

use nsh_core::prelude::*;
use zeroize::Zeroizing;

/// Minimum length (bytes) of a validated keychain key name.
pub const MIN_KEY_LEN: usize = 1;
/// Maximum length (bytes) of a validated keychain key name.
pub const MAX_KEY_LEN: usize = 128;
/// Maximum size (bytes) of an opaque key blob stored in OS secure storage (64 KiB).
pub const MAX_BLOB_BYTES: usize = 64 * 1024;

/// Stable machine-readable error codes exposed to Rust callers and TSX (`error.code`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeychainErrorCode {
    /// Key name is empty, oversized, or contains disallowed characters.
    KeyInvalid,
    /// Blob value is empty (`0` bytes).
    ValueInvalid,
    /// Blob value exceeds [`MAX_BLOB_BYTES`].
    ValueTooLarge,
    /// OS Keychain/Keystore is unavailable on this platform or device state.
    Unavailable,
    /// Reading from OS Keychain/Keystore failed.
    ReadFailed,
    /// Writing or updating an item in OS Keychain/Keystore failed.
    WriteFailed,
    /// Deleting an item from OS Keychain/Keystore failed.
    DeleteFailed,
    /// Stored item or encrypted envelope is malformed, oversized, or failed authentication.
    Corrupted,
}

impl KeychainErrorCode {
    /// Canonical string representation attached as `error.code` in JS.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::KeyInvalid => "KEYCHAIN_KEY_INVALID",
            Self::ValueInvalid => "KEYCHAIN_VALUE_INVALID",
            Self::ValueTooLarge => "KEYCHAIN_VALUE_TOO_LARGE",
            Self::Unavailable => "KEYCHAIN_UNAVAILABLE",
            Self::ReadFailed => "KEYCHAIN_READ_FAILED",
            Self::WriteFailed => "KEYCHAIN_WRITE_FAILED",
            Self::DeleteFailed => "KEYCHAIN_DELETE_FAILED",
            Self::Corrupted => "KEYCHAIN_CORRUPTED",
        }
    }

    /// Parses a canonical error code string (used by the headless test fake).
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "KEYCHAIN_KEY_INVALID" => Some(Self::KeyInvalid),
            "KEYCHAIN_VALUE_INVALID" => Some(Self::ValueInvalid),
            "KEYCHAIN_VALUE_TOO_LARGE" => Some(Self::ValueTooLarge),
            "KEYCHAIN_UNAVAILABLE" => Some(Self::Unavailable),
            "KEYCHAIN_READ_FAILED" => Some(Self::ReadFailed),
            "KEYCHAIN_WRITE_FAILED" => Some(Self::WriteFailed),
            "KEYCHAIN_DELETE_FAILED" => Some(Self::DeleteFailed),
            "KEYCHAIN_CORRUPTED" => Some(Self::Corrupted),
            _ => None,
        }
    }
}

impl fmt::Display for KeychainErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Typed keychain error carrying an explicit [`KeychainErrorCode`] and sanitized diagnostic message.
///
/// Invariant: error messages NEVER include secret byte values or raw OS strings that may echo them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeychainError {
    code: KeychainErrorCode,
    message: String,
}

impl KeychainError {
    /// Constructs a new error with `code` and a sanitized diagnostic `message`.
    pub fn new(code: KeychainErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// Key validation failure.
    pub fn key_invalid(message: impl Into<String>) -> Self {
        Self::new(KeychainErrorCode::KeyInvalid, message)
    }

    /// Empty value failure.
    pub fn value_invalid(message: impl Into<String>) -> Self {
        Self::new(KeychainErrorCode::ValueInvalid, message)
    }

    /// Oversized value failure.
    pub fn value_too_large(message: impl Into<String>) -> Self {
        Self::new(KeychainErrorCode::ValueTooLarge, message)
    }

    /// OS secure storage unavailable.
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new(KeychainErrorCode::Unavailable, message)
    }

    /// OS secure storage read failure.
    pub fn read_failed(message: impl Into<String>) -> Self {
        Self::new(KeychainErrorCode::ReadFailed, message)
    }

    /// OS secure storage write failure.
    pub fn write_failed(message: impl Into<String>) -> Self {
        Self::new(KeychainErrorCode::WriteFailed, message)
    }

    /// OS secure storage delete failure.
    pub fn delete_failed(message: impl Into<String>) -> Self {
        Self::new(KeychainErrorCode::DeleteFailed, message)
    }

    /// Corrupted or unauthenticated stored item.
    pub fn corrupted(message: impl Into<String>) -> Self {
        Self::new(KeychainErrorCode::Corrupted, message)
    }

    /// Machine-readable error code.
    pub const fn code(&self) -> KeychainErrorCode {
        self.code
    }

    /// Sanitized diagnostic message.
    pub fn message(&self) -> &str {
        &self.message
    }

    /// Converts into an NSH [`JsError`] with the appropriate JS error class and `.code`.
    pub fn into_js_error(self) -> JsError {
        let base = match self.code {
            KeychainErrorCode::KeyInvalid | KeychainErrorCode::ValueInvalid => {
                JsError::Type(self.message)
            }
            KeychainErrorCode::ValueTooLarge => JsError::Range(self.message),
            KeychainErrorCode::Unavailable
            | KeychainErrorCode::ReadFailed
            | KeychainErrorCode::WriteFailed
            | KeychainErrorCode::DeleteFailed
            | KeychainErrorCode::Corrupted => JsError::Error(self.message),
        };
        base.with_code(self.code.as_str())
    }
}

impl fmt::Display for KeychainError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for KeychainError {}

impl From<KeychainError> for JsError {
    fn from(error: KeychainError) -> Self {
        error.into_js_error()
    }
}

/// Sensitive opaque byte buffer that zeroizes its backing memory on drop and redacts `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretBlob(Zeroizing<Vec<u8>>);

impl SecretBlob {
    /// Wraps `bytes` in a zeroizing buffer.
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(Zeroizing::new(bytes))
    }

    /// Wraps an already-zeroizing buffer without copying.
    pub fn from_zeroizing(bytes: Zeroizing<Vec<u8>>) -> Self {
        Self(bytes)
    }

    /// Returns the stored bytes as a slice.
    pub fn as_bytes(&self) -> &[u8] {
        self.0.as_slice()
    }

    /// Returns the length of the blob in bytes.
    pub fn len(&self) -> usize {
        self.0.len()
    }

    /// Returns whether the blob has zero bytes.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl nsh_core::element::JsValue for SecretBlob {
    fn ts_type(_types: &mut nsh_core::element::TsTypes) -> String {
        "Uint8Array".into()
    }

    fn from_js(value: nsh_core::element::JsIn<'_>) -> Result<Self, nsh_core::element::PropError> {
        // Never echo mistyped JS arguments into the error message in case a caller passed a secret string.
        value
            .as_bytes()
            .map(Self::new)
            .ok_or_else(|| nsh_core::element::PropError("expected a Uint8Array".into()))
    }

    fn to_js<'a>(
        &self,
        host: &'a dyn nsh_core::element::JsHost,
    ) -> Result<nsh_core::element::JsOwned<'a>, nsh_core::element::PropError> {
        Ok(nsh_core::element::JsOwned::new(
            host,
            host.new_bytes(self.as_bytes())?,
        ))
    }
}

impl fmt::Debug for SecretBlob {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "SecretBlob([REDACTED; {} bytes])", self.0.len())
    }
}

impl zeroize::Zeroize for SecretBlob {
    fn zeroize(&mut self) {
        self.0.zeroize();
    }
}

/// Validates a keychain entry key name before any backend sees it.
///
/// Rules:
/// - Length in `1..=128` ASCII bytes.
/// - Starts with an ASCII letter or digit (`[A-Za-z0-9]`).
/// - Remaining characters are ASCII `[A-Za-z0-9._-]`.
/// - Must not end with `.` and must not contain consecutive dots (`..`).
pub fn validate_key(key: &str) -> Result<&str, KeychainError> {
    let bytes = key.as_bytes();
    if bytes.len() < MIN_KEY_LEN || bytes.len() > MAX_KEY_LEN {
        return Err(KeychainError::key_invalid(format!(
            "keychain key length must be between {MIN_KEY_LEN} and {MAX_KEY_LEN} ASCII bytes"
        )));
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(KeychainError::key_invalid(
            "keychain key must start with an ASCII letter or digit",
        ));
    }
    if bytes[bytes.len() - 1] == b'.' {
        return Err(KeychainError::key_invalid(
            "keychain key must not end with '.'",
        ));
    }
    let mut prev_dot = false;
    for &byte in bytes {
        let allowed =
            byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' || byte == b'.';
        if !allowed {
            return Err(KeychainError::key_invalid(
                "keychain key may contain only ASCII letters, digits, '.', '_' and '-'",
            ));
        }
        if byte == b'.' {
            if prev_dot {
                return Err(KeychainError::key_invalid(
                    "keychain key must not contain consecutive dots ('..')",
                ));
            }
            prev_dot = true;
        } else {
            prev_dot = false;
        }
    }
    Ok(key)
}

/// Validates an opaque key blob before storage or after reading from OS storage.
pub fn validate_blob(value: &[u8]) -> Result<(), KeychainError> {
    if value.is_empty() {
        return Err(KeychainError::value_invalid(
            "keychain value must be a non-empty byte array; use delete(key) to remove an entry",
        ));
    }
    if value.len() > MAX_BLOB_BYTES {
        return Err(KeychainError::value_too_large(format!(
            "keychain value exceeds maximum size of {MAX_BLOB_BYTES} bytes"
        )));
    }
    Ok(())
}

/// Storage backend implemented by each platform (iOS Keychain, Android Keystore, or test harness).
pub trait KeychainBackend: Send + Sync {
    /// Reads the raw opaque blob for a pre-validated `key`, or `None` if absent.
    fn get_raw(&self, key: &str) -> Result<Option<SecretBlob>, KeychainError>;

    /// Stores a pre-validated opaque `value` under `key`, replacing any existing value.
    fn set_raw(&self, key: &str, value: &SecretBlob) -> Result<(), KeychainError>;

    /// Deletes a pre-validated `key`, returning `true` if removed or `false` if absent.
    fn delete_raw(&self, key: &str) -> Result<bool, KeychainError>;
}

/// Validating store facade enforcing key validation, blob bounds, and fail-closed read checks
/// uniformly across all backends.
pub struct KeychainStore<B> {
    backend: B,
}

impl<B: KeychainBackend> KeychainStore<B> {
    /// Wraps `backend` in the single validating storage boundary.
    pub const fn new(backend: B) -> Self {
        Self { backend }
    }

    /// Validates `key`, reads from the backend, and rejects empty or oversized stored items.
    pub fn get(&self, key: &str) -> Result<Option<SecretBlob>, KeychainError> {
        let key = validate_key(key)?;
        match self.backend.get_raw(key)? {
            None => Ok(None),
            Some(blob) => {
                if blob.is_empty() || blob.len() > MAX_BLOB_BYTES {
                    return Err(KeychainError::corrupted(
                        "stored keychain item size is outside valid bounds",
                    ));
                }
                Ok(Some(blob))
            }
        }
    }

    /// Validates `key` and `value`, then writes atomically to the backend.
    pub fn set(&self, key: &str, value: SecretBlob) -> Result<(), KeychainError> {
        let key = validate_key(key)?;
        validate_blob(value.as_bytes())?;
        self.backend.set_raw(key, &value)
    }

    /// Validates `key`, then deletes any stored entry from the backend.
    pub fn delete(&self, key: &str) -> Result<bool, KeychainError> {
        let key = validate_key(key)?;
        self.backend.delete_raw(key)
    }
}

fn platform_get(key: &str) -> Result<Option<SecretBlob>, KeychainError> {
    #[cfg(target_os = "ios")]
    {
        KeychainStore::new(ios::IosKeychainBackend::default()).get(key)
    }
    #[cfg(target_os = "android")]
    {
        KeychainStore::new(android::AndroidKeystoreBackend::default()).get(key)
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        KeychainStore::new(fake::HostBackend).get(key)
    }
}

fn platform_set(key: &str, value: SecretBlob) -> Result<(), KeychainError> {
    #[cfg(target_os = "ios")]
    {
        KeychainStore::new(ios::IosKeychainBackend::default()).set(key, value)
    }
    #[cfg(target_os = "android")]
    {
        KeychainStore::new(android::AndroidKeystoreBackend::default()).set(key, value)
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        KeychainStore::new(fake::HostBackend).set(key, value)
    }
}

fn platform_delete(key: &str) -> Result<bool, KeychainError> {
    #[cfg(target_os = "ios")]
    {
        KeychainStore::new(ios::IosKeychainBackend::default()).delete(key)
    }
    #[cfg(target_os = "android")]
    {
        KeychainStore::new(android::AndroidKeystoreBackend::default()).delete(key)
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        KeychainStore::new(fake::HostBackend).delete(key)
    }
}

#[cfg(not(target_arch = "wasm32"))]
async fn run_blocking<R: Send + 'static>(
    work: impl FnOnce() -> Result<R, KeychainError> + Send + 'static,
) -> Result<R, JsError> {
    match nsh_core::element::blocking(work).await {
        Ok(result) => result.map_err(KeychainError::into_js_error),
        Err(_) => Err(KeychainError::unavailable("keychain worker task aborted").into_js_error()),
    }
}

#[cfg(target_arch = "wasm32")]
async fn run_blocking<R>(
    work: impl FnOnce() -> Result<R, KeychainError>,
) -> Result<R, JsError> {
    work().map_err(KeychainError::into_js_error)
}

/// Device-only opaque key-blob storage backed by iOS Keychain and Android Keystore.
#[module]
pub struct Keychain;

#[module]
impl Keychain {
    /// Reads the opaque key blob stored under `key`, or `null` when absent.
    pub async fn get(key: String) -> Result<Option<SecretBlob>, JsError> {
        run_blocking(move || platform_get(&key)).await
    }

    /// Stores `value` as a device-only opaque key blob under `key`, replacing any existing value.
    pub async fn set(key: String, value: SecretBlob) -> Result<(), JsError> {
        run_blocking(move || platform_set(&key, value)).await
    }

    /// Deletes the key blob stored under `key`; resolves `true` when an entry was removed or `false` if absent.
    pub async fn delete(key: String) -> Result<bool, JsError> {
        run_blocking(move || platform_delete(&key)).await
    }
}

/// Native module entrypoint imported in TSX as `import { Keychain } from "byok-keychain"`.
#[native_module("byok-keychain")]
fn native(registry: &mut Registry) {
    let reg = registry.module::<Keychain>();
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        reg.fake(
            fake::NAME,
            std::sync::Arc::new(fake::FakeKeychain::default()),
        );
    }
    let _ = reg;
}
