## Private file device credential custody

`@byok-sdk/client` supports explicit `0600` private JSON file custody for headless deployments via `deviceCredentials.filePath`:

- Mutually exclusive with `deviceCredentials.macosKeychainPath`; must be an absolute single-line path with no NUL byte, and must not reside inside `<hostStorageRoot>/agents/` or `storage.scratchRoot`.
- Covers device enrollment, staged pairing attempts, and E2EE device member entries in one `{ "version": 1, "entries": { "<service>/<account>": "<encoded>" } }` file, serialized per resolved path.
- Checks parent directory is not a symlink, refuses symlinks, non-regular files, wrong owner uid, group/other POSIX permission bits, and malformed JSON (without echoing file contents or secrets), hardens the parent directory to `0700`, and writes atomically with `0600` and `fsync`.
- Wired consistently through `createDaemonWithAdapters`, `readDeviceEnrollmentStatus`, `readDeviceEnrollmentIdentity`, `createStoredDeviceProofSigner`, `inspectDeviceEnrollmentClear`, and `clearDeviceEnrollment`.
- Selecting an OS keyring (default or `macosKeychainPath`) remains fail-closed with no silent file fallback when the keyring fails or locks.

`@byok-sdk/bot-collaboration/personal-host` adds `PersonalHostPaths.deviceCredentials` (`<storageRoot>/host/device-credentials.json`). On Linux, `openPersonalHost` configures `deviceCredentials: { filePath: paths.deviceCredentials }` by default when neither `options.deviceCredentials` nor `options.daemon?.deviceCredentials` is supplied.

No Host action is required for existing OS keyring deployments.
