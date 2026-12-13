use std::sync::Mutex;

use nsh_core::JsonValue;
use nsh_core::element::declarations;
use nsh_core::fake::Fake;

use crate::android::{
    ANDROID_AAD_PREFIX, ANDROID_CIPHER_TRANSFORMATION, ANDROID_KEY_ALIAS,
    ANDROID_KEYSTORE_PROVIDER, ANDROID_STORAGE_SUBDIR, AndroidKeystoreOp, ENVELOPE_MAGIC,
    ENVELOPE_VERSION, GCM_IV_LEN, GCM_TAG_LEN, blob_filename, build_aad, classify_java_exception,
    decode_envelope, encode_envelope,
};
use crate::fake::FakeKeychain;
use crate::ios::{
    DEFAULT_IOS_SERVICE, ERR_SEC_INTERACTION_NOT_ALLOWED, ERR_SEC_NOT_AVAILABLE, IosItemPolicy,
    IosKeychainOp, map_ios_status,
};
use crate::memory::MemoryBackend;
use crate::{
    KeychainBackend, KeychainError, KeychainErrorCode, KeychainStore, MAX_BLOB_BYTES, MAX_KEY_LEN,
    SecretBlob, validate_blob, validate_key,
};

static FAKE_TEST_LOCK: Mutex<()> = Mutex::new(());

struct CorruptedReadBackend(Vec<u8>);

impl KeychainBackend for CorruptedReadBackend {
    fn get_raw(&self, _key: &str) -> Result<Option<SecretBlob>, KeychainError> {
        Ok(Some(SecretBlob::new(self.0.clone())))
    }

    fn set_raw(&self, _key: &str, _value: &SecretBlob) -> Result<(), KeychainError> {
        Err(KeychainError::unavailable("read-only test backend"))
    }

    fn delete_raw(&self, _key: &str) -> Result<bool, KeychainError> {
        Err(KeychainError::unavailable("read-only test backend"))
    }
}

#[test]
fn key_validation_accepts_safe_names_and_rejects_malformed_inputs() {
    let max_key = "a".repeat(MAX_KEY_LEN);
    for valid in [
        "a",
        "0",
        "pairing-identity",
        "device_key_v1",
        "host.pairing.v1",
        "A0_b-9.c",
        max_key.as_str(),
    ] {
        assert_eq!(validate_key(valid).expect(valid), valid);
    }

    let too_long = "a".repeat(MAX_KEY_LEN + 1);
    for invalid in [
        "",
        " ",
        ".",
        "..",
        ".leading-dot",
        "trailing-dot.",
        "double..dot",
        "-leading-dash",
        "_leading-underscore",
        "../escape",
        "a/b",
        "a\\b",
        "has space",
        "has\nnewline",
        "has\rcarriage",
        "has\0nul",
        "has:colon",
        "unicode-密钥",
        too_long.as_str(),
    ] {
        let err = validate_key(invalid).expect_err(&format!("expected invalid key: {invalid:?}"));
        assert_eq!(err.code(), KeychainErrorCode::KeyInvalid, "{invalid:?}");
        assert_eq!(err.into_js_error().code(), Some("KEYCHAIN_KEY_INVALID"));
    }
}

#[test]
fn blob_validation_enforces_non_empty_and_size_cap() {
    validate_blob(&[0x42]).expect("1-byte blob is valid");
    validate_blob(&vec![0xAB; MAX_BLOB_BYTES]).expect("max-size blob is valid");

    let empty = validate_blob(&[]).expect_err("empty blob must fail closed");
    assert_eq!(empty.code(), KeychainErrorCode::ValueInvalid);
    assert_eq!(empty.into_js_error().code(), Some("KEYCHAIN_VALUE_INVALID"));

    let oversized = validate_blob(&vec![0xCD; MAX_BLOB_BYTES + 1])
        .expect_err("oversized blob must fail closed");
    assert_eq!(oversized.code(), KeychainErrorCode::ValueTooLarge);
    assert_eq!(
        oversized.into_js_error().code(),
        Some("KEYCHAIN_VALUE_TOO_LARGE")
    );
}

#[test]
fn secret_blob_zeroizes_and_redacts_bytes_and_errors_never_leak_secrets() {
    use zeroize::Zeroize;

    assert!(std::mem::needs_drop::<SecretBlob>());

    let sentinel = b"SUPER_SECRET_PRIVATE_KEY_MATERIAL_9876543210";
    let mut blob = SecretBlob::new(sentinel.to_vec());
    let debug = format!("{blob:?}");
    assert!(debug.contains("REDACTED"), "expected redaction: {debug}");
    assert!(!debug.contains("SUPER_SECRET"), "secret leaked: {debug}");

    // Verify zeroization wipes slice bytes and clears the SecretBlob wrapper.
    let mut slice_copy = sentinel.to_vec();
    slice_copy.as_mut_slice().zeroize();
    assert!(slice_copy.iter().all(|&byte| byte == 0));
    blob.zeroize();
    assert!(blob.is_empty());

    let store = KeychainStore::new(MemoryBackend::new());
    let oversized_with_sentinel = [sentinel.as_slice(), &vec![b'X'; MAX_BLOB_BYTES]].concat();
    let err = store
        .set("pairing-identity", SecretBlob::new(oversized_with_sentinel))
        .expect_err("oversized write must fail");
    let rendered = format!("{err} / {err:?}");
    assert!(!rendered.contains("SUPER_SECRET"));
    let js_err = err.into_js_error();
    assert_eq!(js_err.code(), Some("KEYCHAIN_VALUE_TOO_LARGE"));
    assert!(!format!("{js_err:?}").contains("SUPER_SECRET"));
}

#[test]
fn memory_store_round_trip_overwrite_and_delete_semantics() {
    let backend = MemoryBackend::new();
    let store = KeychainStore::new(backend.clone());

    assert_eq!(store.get("pairing-key").unwrap(), None);
    assert!(!store.delete("pairing-key").unwrap());

    let binary_blob: Vec<u8> = (0u8..=255).collect();
    store
        .set("pairing-key", SecretBlob::new(binary_blob.clone()))
        .unwrap();
    assert_eq!(backend.len(), 1);
    assert_eq!(
        store.get("pairing-key").unwrap().unwrap().as_bytes(),
        binary_blob.as_slice()
    );

    // Overwrite replaces cleanly.
    store
        .set("pairing-key", SecretBlob::new(vec![1, 2, 3, 4]))
        .unwrap();
    assert_eq!(backend.len(), 1);
    assert_eq!(
        store.get("pairing-key").unwrap().unwrap().as_bytes(),
        &[1, 2, 3, 4]
    );

    // Delete returns true once, then false, and read returns None.
    assert!(store.delete("pairing-key").unwrap());
    assert!(backend.is_empty());
    assert!(!store.delete("pairing-key").unwrap());
    assert_eq!(store.get("pairing-key").unwrap(), None);
}

#[test]
fn store_rejects_corrupted_empty_or_oversized_backend_reads() {
    let empty_store = KeychainStore::new(CorruptedReadBackend(Vec::new()));
    assert_eq!(
        empty_store.get("pairing-key").unwrap_err().code(),
        KeychainErrorCode::Corrupted
    );

    let huge_store = KeychainStore::new(CorruptedReadBackend(vec![0x11; MAX_BLOB_BYTES + 1]));
    assert_eq!(
        huge_store.get("pairing-key").unwrap_err().code(),
        KeychainErrorCode::Corrupted
    );
}

#[test]
fn ios_policy_enforces_device_only_non_synced_storage_and_status_mapping() {
    let policy = IosItemPolicy::device_only();
    assert_eq!(policy.service, DEFAULT_IOS_SERVICE);
    assert!(!policy.service.is_empty());
    assert!(policy.accessibility.is_this_device_only());
    assert!(!policy.synchronizable);

    for status in [ERR_SEC_INTERACTION_NOT_ALLOWED, ERR_SEC_NOT_AVAILABLE] {
        for op in [
            IosKeychainOp::Read,
            IosKeychainOp::Write,
            IosKeychainOp::Delete,
        ] {
            let err = map_ios_status(op, status);
            assert_eq!(err.code(), KeychainErrorCode::Unavailable);
            assert!(err.message().contains(&status.to_string()));
        }
    }

    assert_eq!(
        map_ios_status(IosKeychainOp::Read, -25293).code(),
        KeychainErrorCode::ReadFailed
    );
    assert_eq!(
        map_ios_status(IosKeychainOp::Write, -50).code(),
        KeychainErrorCode::WriteFailed
    );
    assert_eq!(
        map_ios_status(IosKeychainOp::Delete, -36).code(),
        KeychainErrorCode::DeleteFailed
    );
}

#[test]
fn android_storage_filenames_fit_each_path_component() {
    use crate::android::temp_filename;

    const NAME_MAX: usize = 255;
    for len in crate::MIN_KEY_LEN..=MAX_KEY_LEN {
        let key = "a".repeat(len);
        let name = blob_filename(validate_key(&key).unwrap());
        assert!(name.len() <= NAME_MAX, "key length {len}");
        let stem = name.strip_suffix(".blob").unwrap();
        assert!(
            stem.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        );
    }
    assert_ne!(blob_filename("pairing.v1"), blob_filename("pairing_v1"));
    assert_ne!(blob_filename("A"), blob_filename("a"));
    let prefix = "a".repeat(MAX_KEY_LEN - 1);
    assert_ne!(
        blob_filename(&format!("{prefix}x")),
        blob_filename(&format!("{prefix}y"))
    );

    let temp = temp_filename(u32::MAX, u64::MAX);
    assert!(temp.len() <= NAME_MAX);
    assert!(temp.ends_with(".tmp"));
    assert_ne!(temp_filename(1, 1), temp_filename(1, 2));
    assert_ne!(temp_filename(1, 1), temp_filename(2, 1));
}

#[test]
fn android_envelope_aad_and_exception_classification_fail_closed() {
    assert_eq!(ANDROID_KEYSTORE_PROVIDER, "AndroidKeyStore");
    assert_eq!(ANDROID_CIPHER_TRANSFORMATION, "AES/GCM/NoPadding");
    assert!(!ANDROID_KEY_ALIAS.is_empty());
    assert!(!ANDROID_STORAGE_SUBDIR.is_empty());

    // AAD binds exact key name.
    let aad = build_aad("pairing-identity");
    assert!(aad.starts_with(ANDROID_AAD_PREFIX));
    assert_ne!(build_aad("key-a"), build_aad("key-b"));

    // Valid envelope round-trip.
    let iv = [7u8; GCM_IV_LEN];
    let ciphertext = vec![0xAA; GCM_TAG_LEN + 32];
    let encoded = encode_envelope(&iv, &ciphertext).unwrap();
    let decoded = decode_envelope(&encoded).unwrap();
    assert_eq!(decoded.iv, iv);
    assert_eq!(decoded.ciphertext, ciphertext);

    // Invalid encode inputs fail closed.
    assert_eq!(
        encode_envelope(&[0u8; 8], &ciphertext).unwrap_err().code(),
        KeychainErrorCode::WriteFailed
    );
    assert_eq!(
        encode_envelope(&iv, &[0u8; GCM_TAG_LEN]).unwrap_err().code(),
        KeychainErrorCode::WriteFailed
    );
    assert_eq!(
        encode_envelope(&iv, &vec![0u8; MAX_BLOB_BYTES + GCM_TAG_LEN + 1])
            .unwrap_err()
            .code(),
        KeychainErrorCode::WriteFailed
    );

    // Tampered / malformed envelopes fail closed with Corrupted.
    assert_eq!(
        decode_envelope(&encoded[..encoded.len() - 32]).unwrap_err().code(),
        KeychainErrorCode::Corrupted
    );
    let mut bad_magic = encoded.clone();
    bad_magic[0] ^= 0xFF;
    assert_eq!(
        decode_envelope(&bad_magic).unwrap_err().code(),
        KeychainErrorCode::Corrupted
    );
    let mut bad_version = encoded.clone();
    bad_version[ENVELOPE_MAGIC.len()] = ENVELOPE_VERSION + 1;
    assert_eq!(
        decode_envelope(&bad_version).unwrap_err().code(),
        KeychainErrorCode::Corrupted
    );
    let mut bad_flags = encoded.clone();
    bad_flags[ENVELOPE_MAGIC.len() + 1] = 1;
    assert_eq!(
        decode_envelope(&bad_flags).unwrap_err().code(),
        KeychainErrorCode::Corrupted
    );
    let mut bad_iv_len = encoded.clone();
    bad_iv_len[ENVELOPE_MAGIC.len() + 2] = 16;
    assert_eq!(
        decode_envelope(&bad_iv_len).unwrap_err().code(),
        KeychainErrorCode::Corrupted
    );

    // Java exception classification maps auth/tamper, unavailable, and sanitized fallback cleanly.
    assert_eq!(
        classify_java_exception(AndroidKeystoreOp::Read, "javax.crypto.AEADBadTagException").code(),
        KeychainErrorCode::Corrupted
    );
    assert_eq!(
        classify_java_exception(
            AndroidKeystoreOp::Read,
            "android.security.keystore.KeyPermanentlyInvalidatedException"
        )
        .code(),
        KeychainErrorCode::Corrupted
    );
    assert_eq!(
        classify_java_exception(
            AndroidKeystoreOp::Read,
            "java.security.UnrecoverableKeyException"
        )
        .code(),
        KeychainErrorCode::Corrupted
    );
    assert_eq!(
        classify_java_exception(
            AndroidKeystoreOp::Read,
            "java.security.UnrecoverableEntryException"
        )
        .code(),
        KeychainErrorCode::Corrupted
    );
    assert_eq!(
        classify_java_exception(AndroidKeystoreOp::Write, "java.security.KeyStoreException").code(),
        KeychainErrorCode::Unavailable
    );
    let unsanitized = classify_java_exception(
        AndroidKeystoreOp::Write,
        "bad class with secret=TOP_SECRET_VALUE",
    );
    assert_eq!(unsanitized.code(), KeychainErrorCode::WriteFailed);
    assert!(!unsanitized.message().contains("TOP_SECRET_VALUE"));
}

#[test]
fn non_mobile_host_fails_closed_until_explicit_fake_harness_is_enabled() {
    let _guard = FAKE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    FakeKeychain::clear_global_for_test();

    // Without fake installation, host fails closed with KEYCHAIN_UNAVAILABLE.
    assert_eq!(
        crate::platform_get("pairing-key").unwrap_err().code(),
        KeychainErrorCode::Unavailable
    );
    assert_eq!(
        crate::platform_set("pairing-key", SecretBlob::new(vec![1, 2, 3]))
            .unwrap_err()
            .code(),
        KeychainErrorCode::Unavailable
    );
    assert_eq!(
        crate::platform_delete("pairing-key").unwrap_err().code(),
        KeychainErrorCode::Unavailable
    );

    // Even after Fake::install(), default mode remains fail-closed Unavailable.
    let fake = FakeKeychain::default();
    fake.install();
    assert_eq!(
        crate::platform_get("pairing-key").unwrap_err().code(),
        KeychainErrorCode::Unavailable
    );

    // Validation still runs before backend dispatch.
    assert_eq!(
        crate::platform_get("../bad").unwrap_err().code(),
        KeychainErrorCode::KeyInvalid
    );

    // Explicit test harness injection enables in-memory storage.
    fake.call("useMemory", &[]).unwrap();
    crate::platform_set("pairing-key", SecretBlob::new(vec![9, 8, 7])).unwrap();
    assert_eq!(
        crate::platform_get("pairing-key")
            .unwrap()
            .unwrap()
            .as_bytes(),
        &[9, 8, 7]
    );
    assert_eq!(fake.call("entryCount", &[]).unwrap(), JsonValue::from(1u64));
    assert!(crate::platform_delete("pairing-key").unwrap());
    assert_eq!(fake.call("entryCount", &[]).unwrap(), JsonValue::from(0u64));

    // Simulated OS failure injection.
    fake.call("failWith", &[JsonValue::from("KEYCHAIN_CORRUPTED")])
        .unwrap();
    assert_eq!(
        crate::platform_get("pairing-key").unwrap_err().code(),
        KeychainErrorCode::Corrupted
    );

    // Invalid fake arguments fail cleanly.
    assert!(fake.call("failWith", &[JsonValue::from("UNKNOWN")]).is_err());
    assert!(fake.call("unknownMethod", &[]).is_err());

    // Reset returns to fail-closed Unavailable.
    fake.call("reset", &[]).unwrap();
    assert_eq!(
        crate::platform_get("pairing-key").unwrap_err().code(),
        KeychainErrorCode::Unavailable
    );

    FakeKeychain::clear_global_for_test();
}

#[test]
fn declarations_have_zero_undocumented_symbols_and_exact_minimal_surface() {
    let reg = crate::registry();
    assert!(
        reg.undocumented().is_empty(),
        "undocumented exports: {:?}",
        reg.undocumented()
    );
    let dts = declarations(&reg, &[]);
    for expected in [
        "export interface KeychainModule",
        "export declare const Keychain: KeychainModule;",
        "get(key: string): Promise<Uint8Array | null>;",
        "set(key: string, value: Uint8Array): Promise<void>;",
        "delete(key: string): Promise<boolean>;",
    ] {
        assert!(dts.contains(expected), "missing `{expected}` in:\n{dts}");
    }
}
