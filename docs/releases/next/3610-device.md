## Device parts A (#3610)

`@byok-sdk/device` now exports `Providers`, `Identity`, `DeviceRoot`, `Homes`, `HomeLease`, `Profiles`, `Assertions`, `TaskAssertions`, and `ToolAssertions` over the existing 0.57.1 SQLite, JSON, keychain, and Agent-home formats.

- **Additive in this slice:** existing `Daemon` and helper exports stay in place until the final `#3610` cutover PR.
- **0.57.1 compatibility:** `provider_profile` SQLite DDL, `device.json`, `DeviceCredentialBackend`, `AGENTS.md` / `.byok/applied-projection.json`, `daemon-owner.json`, and `owned-processes/` keep their existing formats for `desktop-way-back`.
- **Product helpers kept:** `Identity.pairEmbedded`, `Homes.pinReaderSessions`, and the `requestDeviceAssertion` / `requestTaskAssertion` control-socket clients remain available.
