//! Android Keystore-backed authenticated storage (`target_os = "android"`) plus host-testable
//! envelope framing, filename encoding, and exception classification.
//!
//! Security invariants enforced on Android:
//! - Master wrapping key lives inside `"AndroidKeyStore"` (`AES/GCM/NoPadding`, 256-bit,
//!   `setRandomizedEncryptionRequired(true)`), non-exportable and excluded from cloud backups.
//! - Every encrypted blob binds its logical key name via GCM AAD (`"byok-keychain:v1:" || key`)
//!   so cross-key file swapping fails authenticated decryption (`KEYCHAIN_CORRUPTED`).
//! - Encrypted envelopes are persisted atomically (`0o600` temp file + `fsync` + `rename`) under
//!   `Context.getNoBackupFilesDir()/byok-keychain-v1/` so Android Auto Backup excludes all files.
//! - Zero third-party crypto crates in Rust; all encryption/decryption delegates to the OS
//!   Android Keystore provider through JNI. If JNI/Context/Keystore is unavailable, every call
//!   fails closed with `KEYCHAIN_UNAVAILABLE` and never writes plaintext to disk.

use crate::{KeychainError, KeychainErrorCode, MAX_BLOB_BYTES};

/// Android Keystore provider name.
pub const ANDROID_KEYSTORE_PROVIDER: &str = "AndroidKeyStore";
/// Android Keystore alias for the device-only master AES-256-GCM wrapping key.
pub const ANDROID_KEY_ALIAS: &str = "io.byok_sdk.mobile_remote_app.keychain.v1.master";
/// Subdirectory created under `Context.getNoBackupFilesDir()`.
pub const ANDROID_STORAGE_SUBDIR: &str = "byok-keychain-v1";
/// Cipher transformation delegated to Android Keystore.
pub const ANDROID_CIPHER_TRANSFORMATION: &str = "AES/GCM/NoPadding";
/// Prefix bound into GCM AAD together with the validated logical key name.
pub const ANDROID_AAD_PREFIX: &[u8] = b"byok-keychain:v1:";

/// Magic header identifying an Android Keystore-wrapped blob file.
pub const ENVELOPE_MAGIC: &[u8; 6] = b"BYOKKC";
/// Envelope format version.
pub const ENVELOPE_VERSION: u8 = 1;
/// Required AES-GCM IV length in bytes.
pub const GCM_IV_LEN: usize = 12;
/// Required AES-GCM authentication tag length in bytes (128 bits).
pub const GCM_TAG_LEN: usize = 16;
/// Fixed envelope header size: magic (6) + version (1) + flags (1) + iv_len (1).
pub const ENVELOPE_HEADER_LEN: usize = 9;
/// Maximum permitted ciphertext+tag length (`MAX_BLOB_BYTES + GCM_TAG_LEN`).
pub const MAX_CIPHERTEXT_BYTES: usize = MAX_BLOB_BYTES + GCM_TAG_LEN;

/// Logical Android Keystore operation for exception classification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AndroidKeystoreOp {
    Read,
    Write,
    Delete,
}

/// Decoded Android encrypted blob envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptedEnvelope {
    pub iv: [u8; GCM_IV_LEN],
    pub ciphertext: Vec<u8>,
}

/// Builds the GCM Additional Authenticated Data binding an entry's ciphertext to its key name.
pub fn build_aad(key: &str) -> Vec<u8> {
    let mut aad = Vec::with_capacity(ANDROID_AAD_PREFIX.len() + key.len());
    aad.extend_from_slice(ANDROID_AAD_PREFIX);
    aad.extend_from_slice(key.as_bytes());
    aad
}

/// Unpadded base64url fits a 128-byte key and the suffix in 176 bytes.
pub fn blob_filename(key: &str) -> String {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

    let mut name = URL_SAFE_NO_PAD.encode(key.as_bytes());
    name.push_str(".blob");
    name
}

/// Keep the temporary path component independent of the logical key length.
#[cfg(any(target_os = "android", test))]
pub(crate) fn temp_filename(pid: u32, seq: u64) -> String {
    format!(".{pid}.{seq}.tmp")
}

/// Encodes an OS-produced IV and GCM ciphertext+tag into the versioned binary envelope.
pub fn encode_envelope(iv: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, KeychainError> {
    if iv.len() != GCM_IV_LEN {
        return Err(KeychainError::write_failed(
            "Android Keystore returned unexpected GCM IV length",
        ));
    }
    // Plaintext is non-empty (>= 1 byte), so ciphertext+tag must be > GCM_TAG_LEN.
    if ciphertext.len() <= GCM_TAG_LEN || ciphertext.len() > MAX_CIPHERTEXT_BYTES {
        return Err(KeychainError::write_failed(
            "Android Keystore returned ciphertext outside valid bounds",
        ));
    }
    let mut out = Vec::with_capacity(ENVELOPE_HEADER_LEN + GCM_IV_LEN + ciphertext.len());
    out.extend_from_slice(ENVELOPE_MAGIC);
    out.push(ENVELOPE_VERSION);
    out.push(0u8); // reserved flags
    out.push(GCM_IV_LEN as u8);
    out.extend_from_slice(iv);
    out.extend_from_slice(ciphertext);
    Ok(out)
}

/// Parses and validates a persisted Android encrypted blob envelope, failing closed on any anomaly.
pub fn decode_envelope(raw: &[u8]) -> Result<EncryptedEnvelope, KeychainError> {
    let min_len = ENVELOPE_HEADER_LEN + GCM_IV_LEN + GCM_TAG_LEN + 1;
    let max_len = ENVELOPE_HEADER_LEN + GCM_IV_LEN + MAX_CIPHERTEXT_BYTES;
    if raw.len() < min_len || raw.len() > max_len {
        return Err(KeychainError::corrupted(
            "Android keychain envelope length is outside valid bounds",
        ));
    }
    if &raw[..ENVELOPE_MAGIC.len()] != ENVELOPE_MAGIC {
        return Err(KeychainError::corrupted(
            "Android keychain envelope magic header mismatch",
        ));
    }
    if raw[6] != ENVELOPE_VERSION {
        return Err(KeychainError::corrupted(
            "Android keychain envelope version is unsupported",
        ));
    }
    if raw[7] != 0 {
        return Err(KeychainError::corrupted(
            "Android keychain envelope contains unknown flags",
        ));
    }
    if usize::from(raw[8]) != GCM_IV_LEN {
        return Err(KeychainError::corrupted(
            "Android keychain envelope IV length is invalid",
        ));
    }
    let mut iv = [0u8; GCM_IV_LEN];
    iv.copy_from_slice(&raw[ENVELOPE_HEADER_LEN..ENVELOPE_HEADER_LEN + GCM_IV_LEN]);
    let ciphertext = raw[ENVELOPE_HEADER_LEN + GCM_IV_LEN..].to_vec();
    Ok(EncryptedEnvelope { iv, ciphertext })
}

/// Classifies a Java exception class name (never its message) into a typed [`KeychainError`].
pub fn classify_java_exception(op: AndroidKeystoreOp, class_name: &str) -> KeychainError {
    let sanitized_class = if class_name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'$' || b == b'_')
        && !class_name.is_empty()
        && class_name.len() <= 128
    {
        class_name
    } else {
        "java.lang.Throwable"
    };

    match sanitized_class {
        "javax.crypto.AEADBadTagException"
        | "javax.crypto.BadPaddingException"
        | "javax.crypto.IllegalBlockSizeException"
        | "android.security.keystore.KeyPermanentlyInvalidatedException"
        | "java.security.UnrecoverableKeyException"
        | "java.security.UnrecoverableEntryException" => {
            KeychainError::corrupted(format!(
                "Android Keystore authenticated read failed ({sanitized_class})"
            ))
        }
        "java.security.KeyStoreException"
        | "java.security.NoSuchProviderException"
        | "java.security.NoSuchAlgorithmException"
        | "javax.crypto.NoSuchPaddingException"
        | "android.security.keystore.UserNotAuthenticatedException"
        | "android.security.keystore.StrongBoxUnavailableException"
        | "java.security.ProviderException" => KeychainError::unavailable(format!(
            "Android Keystore unavailable ({sanitized_class})"
        )),
        _ => {
            let code = match op {
                AndroidKeystoreOp::Read => KeychainErrorCode::ReadFailed,
                AndroidKeystoreOp::Write => KeychainErrorCode::WriteFailed,
                AndroidKeystoreOp::Delete => KeychainErrorCode::DeleteFailed,
            };
            KeychainError::new(
                code,
                format!("Android Keystore operation failed ({sanitized_class})"),
            )
        }
    }
}

#[cfg(target_os = "android")]
mod platform {
    use std::fs::{self, File, OpenOptions};
    use std::io::{Read, Write};
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{LazyLock, Mutex};

    use nsh::jni::{
        JNIEnv,
        errors::Error as JniError,
        objects::{JByteArray, JObject, JString, JValue},
    };
    use zeroize::Zeroizing;

    use super::{
        ANDROID_CIPHER_TRANSFORMATION, ANDROID_KEY_ALIAS, ANDROID_KEYSTORE_PROVIDER,
        ANDROID_STORAGE_SUBDIR, AndroidKeystoreOp, ENVELOPE_HEADER_LEN, GCM_IV_LEN,
        MAX_CIPHERTEXT_BYTES, blob_filename, build_aad, classify_java_exception, decode_envelope,
        encode_envelope,
    };
    use crate::{KeychainBackend, KeychainError, MAX_BLOB_BYTES, SecretBlob};

    /// `KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT` (`1 | 2`).
    const PURPOSE_ENCRYPT_DECRYPT: i32 = 1 | 2;
    /// `Cipher.ENCRYPT_MODE` (`1`).
    const CIPHER_ENCRYPT_MODE: i32 = 1;
    /// `Cipher.DECRYPT_MODE` (`2`).
    const CIPHER_DECRYPT_MODE: i32 = 2;
    /// AES-GCM authentication tag size in bits.
    const GCM_TAG_BITS: i32 = 128;

    static STORE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    /// Android Keystore + non-backed-up private directory backend.
    #[derive(Debug, Default, Clone, Copy)]
    pub struct AndroidKeystoreBackend;

    fn capture_jni_error(
        env: &mut JNIEnv<'_>,
        op: AndroidKeystoreOp,
        err: JniError,
    ) -> KeychainError {
        if matches!(err, JniError::JavaException) {
            if let Ok(throwable) = env.exception_occurred() {
                let _ = env.exception_clear();
                if !throwable.is_null() {
                    if let Ok(class_name) = java_class_name(env, &throwable) {
                        return classify_java_exception(op, &class_name);
                    }
                    let _ = env.exception_clear();
                }
            } else {
                let _ = env.exception_clear();
            }
            return classify_java_exception(op, "java.lang.Throwable");
        }
        let _ = env.exception_clear();
        KeychainError::unavailable("Android JNI bridge error during Keystore call")
    }

    fn java_class_name(env: &mut JNIEnv<'_>, obj: &JObject<'_>) -> Result<String, JniError> {
        let class = env
            .call_method(obj, "getClass", "()Ljava/lang/Class;", &[])?
            .l()?;
        let name = env
            .call_method(&class, "getName", "()Ljava/lang/String;", &[])?
            .l()?;
        let name_str: JString<'_> = name.into();
        Ok(String::from(env.get_string(&name_str)?))
    }

    fn zeroize_java_bytes(env: &mut JNIEnv<'_>, array: &JByteArray<'_>) {
        // Best-effort zeroing of Java heap copy even if a prior JNI call threw.
        let had_exception = env.exception_check().unwrap_or(false);
        if had_exception {
            let _ = env.exception_clear();
        }
        let _ = env.call_static_method(
            "java/util/Arrays",
            "fill",
            "([BB)V",
            &[JValue::from(array), JValue::Byte(0)],
        );
        let _ = env.exception_clear();
    }

    fn no_backup_storage_dir(
        env: &mut JNIEnv<'_>,
        op: AndroidKeystoreOp,
    ) -> Result<PathBuf, KeychainError> {
        let ctx_ptr = ndk_context::android_context().context();
        if ctx_ptr.is_null() {
            return Err(KeychainError::unavailable(
                "Android application Context is unavailable",
            ));
        }
        // SAFETY: NSH sets the process-wide global Context reference before app modules run.
        let context = unsafe { JObject::from_raw(ctx_ptr.cast()) };
        let file = env
            .call_method(&context, "getNoBackupFilesDir", "()Ljava/io/File;", &[])
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, op, e))?;
        if file.is_null() {
            return Err(KeychainError::unavailable(
                "Android Context.getNoBackupFilesDir() returned null",
            ));
        }
        let path_obj = env
            .call_method(&file, "getAbsolutePath", "()Ljava/lang/String;", &[])
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, op, e))?;
        if path_obj.is_null() {
            return Err(KeychainError::unavailable(
                "Android no-backup directory path was null",
            ));
        }
        let path_jstr: JString<'_> = path_obj.into();
        let path_str = String::from(
            env.get_string(&path_jstr)
                .map_err(|e| capture_jni_error(env, op, e))?,
        );
        if path_str.is_empty() {
            return Err(KeychainError::unavailable(
                "Android no-backup directory path was empty",
            ));
        }
        Ok(PathBuf::from(path_str).join(ANDROID_STORAGE_SUBDIR))
    }

    fn ensure_private_dir(dir: &Path) -> Result<(), KeychainError> {
        if !dir.exists() {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(dir).map_err(|_| {
                KeychainError::write_failed("failed to create private Android keychain directory")
            })?;
        }
        Ok(())
    }

    fn load_or_create_master_key<'a>(
        env: &mut JNIEnv<'a>,
        op: AndroidKeystoreOp,
        create_if_missing: bool,
    ) -> Result<Option<JObject<'a>>, KeychainError> {
        let provider = env
            .new_string(ANDROID_KEYSTORE_PROVIDER)
            .map_err(|e| capture_jni_error(env, op, e))?;
        let keystore = env
            .call_static_method(
                "java/security/KeyStore",
                "getInstance",
                "(Ljava/lang/String;)Ljava/security/KeyStore;",
                &[JValue::from(&provider)],
            )
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, op, e))?;
        env.call_method(
            &keystore,
            "load",
            "(Ljava/security/KeyStore$LoadStoreParameter;)V",
            &[JValue::Object(&JObject::null())],
        )
        .map_err(|e| capture_jni_error(env, op, e))?;

        let alias = env
            .new_string(ANDROID_KEY_ALIAS)
            .map_err(|e| capture_jni_error(env, op, e))?;
        let exists = env
            .call_method(
                &keystore,
                "containsAlias",
                "(Ljava/lang/String;)Z",
                &[JValue::from(&alias)],
            )
            .and_then(|v| v.z())
            .map_err(|e| capture_jni_error(env, op, e))?;

        if exists {
            let key = env
                .call_method(
                    &keystore,
                    "getKey",
                    "(Ljava/lang/String;[C)Ljava/security/Key;",
                    &[JValue::from(&alias), JValue::Object(&JObject::null())],
                )
                .and_then(|v| v.l())
                .map_err(|e| capture_jni_error(env, op, e))?;
            if key.is_null() {
                return Err(KeychainError::corrupted(
                    "Android Keystore alias exists without a usable key",
                ));
            }
            return Ok(Some(key));
        }

        if !create_if_missing {
            return Ok(None);
        }

        let alg = env
            .new_string("AES")
            .map_err(|e| capture_jni_error(env, op, e))?;
        let key_gen = env
            .call_static_method(
                "javax/crypto/KeyGenerator",
                "getInstance",
                "(Ljava/lang/String;Ljava/lang/String;)Ljavax/crypto/KeyGenerator;",
                &[JValue::from(&alg), JValue::from(&provider)],
            )
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, op, e))?;

        let builder = env
            .new_object(
                "android/security/keystore/KeyGenParameterSpec$Builder",
                "(Ljava/lang/String;I)V",
                &[JValue::from(&alias), JValue::Int(PURPOSE_ENCRYPT_DECRYPT)],
            )
            .map_err(|e| capture_jni_error(env, op, e))?;

        let gcm_mode = env
            .new_string("GCM")
            .map_err(|e| capture_jni_error(env, op, e))?;
        let block_modes = env
            .new_object_array(1, "java/lang/String", &gcm_mode)
            .map_err(|e| capture_jni_error(env, op, e))?;
        env.call_method(
            &builder,
            "setBlockModes",
            "([Ljava/lang/String;)Landroid/security/keystore/KeyGenParameterSpec$Builder;",
            &[JValue::from(&block_modes)],
        )
        .map_err(|e| capture_jni_error(env, op, e))?;

        let no_padding = env
            .new_string("NoPadding")
            .map_err(|e| capture_jni_error(env, op, e))?;
        let paddings = env
            .new_object_array(1, "java/lang/String", &no_padding)
            .map_err(|e| capture_jni_error(env, op, e))?;
        env.call_method(
            &builder,
            "setEncryptionPaddings",
            "([Ljava/lang/String;)Landroid/security/keystore/KeyGenParameterSpec$Builder;",
            &[JValue::from(&paddings)],
        )
        .map_err(|e| capture_jni_error(env, op, e))?;

        env.call_method(
            &builder,
            "setKeySize",
            "(I)Landroid/security/keystore/KeyGenParameterSpec$Builder;",
            &[JValue::Int(256)],
        )
        .map_err(|e| capture_jni_error(env, op, e))?;

        env.call_method(
            &builder,
            "setRandomizedEncryptionRequired",
            "(Z)Landroid/security/keystore/KeyGenParameterSpec$Builder;",
            &[JValue::Bool(1)],
        )
        .map_err(|e| capture_jni_error(env, op, e))?;

        let spec = env
            .call_method(
                &builder,
                "build",
                "()Landroid/security/keystore/KeyGenParameterSpec;",
                &[],
            )
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, op, e))?;

        env.call_method(
            &key_gen,
            "init",
            "(Ljava/security/spec/AlgorithmParameterSpec;)V",
            &[JValue::from(&spec)],
        )
        .map_err(|e| capture_jni_error(env, op, e))?;

        let generated = env
            .call_method(&key_gen, "generateKey", "()Ljavax/crypto/SecretKey;", &[])
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, op, e))?;
        if generated.is_null() {
            return Err(KeychainError::unavailable(
                "Android Keystore generateKey() returned null",
            ));
        }
        Ok(Some(generated))
    }

    fn encrypt_with_keystore(
        env: &mut JNIEnv<'_>,
        key_name: &str,
        plaintext: &SecretBlob,
    ) -> Result<Vec<u8>, KeychainError> {
        let master_key = load_or_create_master_key(env, AndroidKeystoreOp::Write, true)?
            .ok_or_else(|| {
                KeychainError::unavailable("Android Keystore master key was not created")
            })?;
        let transformation = env
            .new_string(ANDROID_CIPHER_TRANSFORMATION)
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Write, e))?;
        let cipher = env
            .call_static_method(
                "javax/crypto/Cipher",
                "getInstance",
                "(Ljava/lang/String;)Ljavax/crypto/Cipher;",
                &[JValue::from(&transformation)],
            )
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Write, e))?;

        env.call_method(
            &cipher,
            "init",
            "(ILjava/security/Key;)V",
            &[JValue::Int(CIPHER_ENCRYPT_MODE), JValue::Object(&master_key)],
        )
        .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Write, e))?;

        let aad = build_aad(key_name);
        let aad_arr = env
            .byte_array_from_slice(&aad)
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Write, e))?;
        env.call_method(&cipher, "updateAAD", "([B)V", &[JValue::from(&aad_arr)])
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Write, e))?;

        let plain_arr = env
            .byte_array_from_slice(plaintext.as_bytes())
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Write, e))?;
        let ct_mapped = env
            .call_method(&cipher, "doFinal", "([B)[B", &[JValue::from(&plain_arr)])
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Write, e));
        // Classify any pending Java exception before zeroize_java_bytes clears it to run Arrays.fill.
        zeroize_java_bytes(env, &plain_arr);
        let ct_obj = ct_mapped?;
        if ct_obj.is_null() {
            return Err(KeychainError::write_failed(
                "Android Keystore Cipher.doFinal() returned null",
            ));
        }

        let iv_obj = env
            .call_method(&cipher, "getIV", "()[B", &[])
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Write, e))?;
        if iv_obj.is_null() {
            return Err(KeychainError::write_failed(
                "Android Keystore Cipher.getIV() returned null",
            ));
        }

        let iv_bytes = env
            .convert_byte_array(JByteArray::from(iv_obj))
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Write, e))?;
        let ct_bytes = env
            .convert_byte_array(JByteArray::from(ct_obj))
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Write, e))?;
        encode_envelope(&iv_bytes, &ct_bytes)
    }

    fn decrypt_with_keystore(
        env: &mut JNIEnv<'_>,
        key_name: &str,
        raw_envelope: &[u8],
    ) -> Result<SecretBlob, KeychainError> {
        let envelope = decode_envelope(raw_envelope)?;
        let master_key = load_or_create_master_key(env, AndroidKeystoreOp::Read, false)?
            .ok_or_else(|| {
                KeychainError::corrupted(
                    "Android Keystore master key is missing for an existing encrypted entry",
                )
            })?;
        let transformation = env
            .new_string(ANDROID_CIPHER_TRANSFORMATION)
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Read, e))?;
        let cipher = env
            .call_static_method(
                "javax/crypto/Cipher",
                "getInstance",
                "(Ljava/lang/String;)Ljavax/crypto/Cipher;",
                &[JValue::from(&transformation)],
            )
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Read, e))?;

        let iv_arr = env
            .byte_array_from_slice(&envelope.iv)
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Read, e))?;
        let gcm_spec = env
            .new_object(
                "javax/crypto/spec/GCMParameterSpec",
                "(I[B)V",
                &[JValue::Int(GCM_TAG_BITS), JValue::from(&iv_arr)],
            )
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Read, e))?;

        env.call_method(
            &cipher,
            "init",
            "(ILjava/security/Key;Ljava/security/spec/AlgorithmParameterSpec;)V",
            &[
                JValue::Int(CIPHER_DECRYPT_MODE),
                JValue::Object(&master_key),
                JValue::Object(&gcm_spec),
            ],
        )
        .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Read, e))?;

        let aad = build_aad(key_name);
        let aad_arr = env
            .byte_array_from_slice(&aad)
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Read, e))?;
        env.call_method(&cipher, "updateAAD", "([B)V", &[JValue::from(&aad_arr)])
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Read, e))?;

        let ct_arr = env
            .byte_array_from_slice(&envelope.ciphertext)
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Read, e))?;
        let plain_obj = env
            .call_method(&cipher, "doFinal", "([B)[B", &[JValue::from(&ct_arr)])
            .and_then(|v| v.l())
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Read, e))?;
        if plain_obj.is_null() {
            return Err(KeychainError::corrupted(
                "Android Keystore decryption returned null",
            ));
        }

        let plain_arr = JByteArray::from(plain_obj);
        let converted = env
            .convert_byte_array(&plain_arr)
            .map_err(|e| capture_jni_error(env, AndroidKeystoreOp::Read, e));
        zeroize_java_bytes(env, &plain_arr);
        let plain_bytes = Zeroizing::new(converted?);
        if plain_bytes.is_empty() || plain_bytes.len() > MAX_BLOB_BYTES {
            return Err(KeychainError::corrupted(
                "Android Keystore decrypted payload outside valid bounds",
            ));
        }
        Ok(SecretBlob::from_zeroizing(plain_bytes))
    }

    fn write_atomic_private(dir: &Path, filename: &str, bytes: &[u8]) -> Result<(), KeychainError> {
        ensure_private_dir(dir)?;
        let target = dir.join(filename);
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let temp = dir.join(super::temp_filename(std::process::id(), seq));
        let write_result = (|| -> std::io::Result<()> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, &target)?;
            if let Ok(dir_handle) = File::open(dir) {
                let _ = dir_handle.sync_all();
            }
            Ok(())
        })();
        if write_result.is_err() {
            let _ = fs::remove_file(&temp);
            return Err(KeychainError::write_failed(
                "failed to persist encrypted Android keychain entry",
            ));
        }
        Ok(())
    }

    fn with_android_env<R>(
        op: AndroidKeystoreOp,
        f: impl FnOnce(&mut JNIEnv<'_>) -> Result<R, KeychainError>,
    ) -> Result<R, KeychainError> {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            nsh::with_env(|env| Ok(f(env)))
        }));
        match result {
            Ok(Ok(inner)) => inner,
            Ok(Err(_)) | Err(_) => Err(KeychainError::unavailable(format!(
                "Android JNI environment unavailable during {op:?}"
            ))),
        }
    }

    impl KeychainBackend for AndroidKeystoreBackend {
        fn get_raw(&self, key: &str) -> Result<Option<SecretBlob>, KeychainError> {
            let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            with_android_env(AndroidKeystoreOp::Read, |env| {
                let dir = no_backup_storage_dir(env, AndroidKeystoreOp::Read)?;
                let path = dir.join(blob_filename(key));
                let file = match File::open(&path) {
                    Ok(file) => file,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                    Err(_) => {
                        return Err(KeychainError::read_failed(
                            "failed to read encrypted Android keychain entry",
                        ));
                    }
                };
                // Read at most one byte past the maximum valid envelope so oversized files fail closed cleanly.
                const MAX_ENVELOPE_BYTES: usize =
                    ENVELOPE_HEADER_LEN + GCM_IV_LEN + MAX_CIPHERTEXT_BYTES;
                let mut raw = Vec::new();
                if file
                    .take((MAX_ENVELOPE_BYTES + 1) as u64)
                    .read_to_end(&mut raw)
                    .is_err()
                {
                    return Err(KeychainError::read_failed(
                        "failed to read encrypted Android keychain entry",
                    ));
                }
                decrypt_with_keystore(env, key, &raw).map(Some)
            })
        }

        fn set_raw(&self, key: &str, value: &SecretBlob) -> Result<(), KeychainError> {
            let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            with_android_env(AndroidKeystoreOp::Write, |env| {
                let dir = no_backup_storage_dir(env, AndroidKeystoreOp::Write)?;
                let envelope = encrypt_with_keystore(env, key, value)?;
                write_atomic_private(&dir, &blob_filename(key), &envelope)
            })
        }

        fn delete_raw(&self, key: &str) -> Result<bool, KeychainError> {
            let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            with_android_env(AndroidKeystoreOp::Delete, |env| {
                let dir = no_backup_storage_dir(env, AndroidKeystoreOp::Delete)?;
                let path = dir.join(blob_filename(key));
                match fs::remove_file(&path) {
                    Ok(()) => {
                        if let Ok(dir_handle) = File::open(&dir) {
                            let _ = dir_handle.sync_all();
                        }
                        Ok(true)
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
                    Err(_) => Err(KeychainError::delete_failed(
                        "failed to delete Android keychain entry",
                    )),
                }
            })
        }
    }
}

#[cfg(target_os = "android")]
pub use platform::AndroidKeystoreBackend;
