## Provider keys from the Host removed (#3504)

A Host can no longer send a provider key or a provider configuration to a device. The user of the device enters the key there, through `ProviderRegistry.configure` or `replaceSecret`. The custody of such a key, the pending marker after a crash and the launcher stay as they were. There is no compatibility alias. The packages below are the ones of 0.57.

- **Removed from `@byok-sdk/client`:** `DaemonConfig.providerProvisioning`, `ProviderProvisioningNoticeError`, `PROVIDER_PROVISIONING_NOTICE_FAILURE_REASONS`, `ProviderProvisioningHandler`, `ProviderProvisioningNotice`, `ProviderProvisioningNoticeFailureReason` and `DeviceEnrollmentIdentity.enrollmentRevision`. The device no longer advertises `provider-provisioning.v1`.
- **Removed from `@byok-sdk/keys`:** `applySealedProviderProvisioning`, `readSealedProvisioningResult`, `DeviceSealingKeyStore`, `DEVICE_SEALING_SECRET_NAME`, `PROVIDER_PROVISIONING_REJECTIONS`, `PROVIDER_PROVISIONING_MAX_CLOCK_SKEW_MS`, `PROVIDER_CUSTODY_RECEIPT_LIMIT` and their types, the error codes `DEVICE_SEALING_KEY_INVALID` and `PROVIDER_CUSTODY_STATE_INVALID`, `PROVIDER_KEY_CHECK_OUTCOMES` and `checkProviderKey`. `ProviderRegistry` checks a key itself.
- **Changed:** `ProviderProfileStore`, now of `@byok-sdk/device`, has no `getReservation`, `getOperationWatermark`, `getReceipt` and `recordKeyCheck`. `ProviderCustodyCommit` has no `receipt`. `ProviderCustodyPending` has no `requestId`, `requestDigest` and `operationGeneration`.
- **Removed from `@byok-sdk/protocol`:** `PROVIDER_SECRET_SEALING_KEY_REGISTER_OPERATION`, `PROVIDER_PROVISIONING_OPERATIONS`, `PROVIDER_PROVISIONING_REJECTION_CODES`, `PROVIDER_PROVISIONING_KEY_CHECK_RESULTS`, `PROVIDER_PROVISIONING_HOST_TERMINAL_CODES`, `ProviderProvisioningReadbackSchema` and the types `ProviderProvisioningOperation`, `ProviderProvisioningCompletion` and `ProviderProvisioningReadback`. Wire v9 does not change: the message type `provider.provisioning.available` and the capability name `provider-provisioning.v1` stay. The functions of `@byok-sdk/core` that seal and open such a request are not public any more.

**Before you upgrade a device:**

1. Let each open provider key request of that device finish or expire on the 0.57 device. An upgraded device acknowledges a waiting notice, does nothing with it and sends no completion. The messages after the notice are delivered. End a request that stays open on your Host, and delete its ciphertext.
2. Delete `providerProvisioning` from the embedded daemon configuration. `createDaemon` refuses it with the issue `unknown_field`.
3. Delete your handler, your key registration route and the web form that collected the key. Give the user a local form that calls `ProviderRegistry`.
4. If you wrote your own `ProviderProfileStore`, or if you call `markPending` or `commitCustody`, drop the removed members.
5. `readDeviceEnrollmentIdentity` with its `enrollmentRevision` is not public any more. `readDeviceEnrollmentStatus` of `@byok-sdk/device` gives the `deviceId`.

**What happens to a key that is already on a device:**

- A provider key that a Host sent stays where it is, in the namespace of the profile store and under the same entry `model-<ref>-api-key` as a key that the user typed. Its profile row is the same too. It keeps working. The user can see it (`ProviderRegistry.list()` and `get`), replace it (`replaceSecret`) and remove it (`delete`).
- A Host request that a crash interrupted before the upgrade keeps its pending marker. The profile reports `configuration_pending` and no process gets its key, as before, until the user enters a new key or deletes the profile. When the profile was new, `list()` does not show it. `ProviderRegistry.delete(ref)` still clears it.
- The private sealing key of the device stays in the base credential store of the Host under the name `device-sealing-p256-v1`. No code uses it any more, and the SDK does not read or delete it. When no 0.57 build runs on the device, you can remove it with `delete('device-sealing-p256-v1')` on the store that `openKeyStore` of `@byok-sdk/platform` opens with the same `servicePrefix`. The user can also remove it with the credential tool of the operating system, which shows it as `<servicePrefix>.device-sealing-p256-v1` with the `servicePrefix` of that store.
- It works when `ProviderRegistry.list()` shows each profile as before and a task runs with it.
- A profile store of 0.57 opens unchanged. Its request, receipt and generation tables stay, are not read, and are still part of a new store.
