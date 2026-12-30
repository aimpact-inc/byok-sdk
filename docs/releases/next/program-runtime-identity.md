## Runtime identity of an input preparation

`binding.runtime` of an input-preparation receipt has a second form for a runtime that is one program: `{ name, version, commit }`. pi-runtime, which the devices of byok-rust use, has this form. The devices of this SDK keep sending the npm package form, and its fields do not change. The rules are in `docs/protocol.md`.

- **Hosts that read the fields:** The type, now of `@byok-sdk/wire`, is a union. Narrow it before you read a field of one form, for example with `'packageName' in runtime`.
- **Hosts that serve byok-rust devices:** Upgrade the Host before the devices. An older Host refuses the completion that carries the second form.
- **Accounting rulings:** For the second form, `accountingPolicyRef.ruledRuntime` is `name@version+commit`.
