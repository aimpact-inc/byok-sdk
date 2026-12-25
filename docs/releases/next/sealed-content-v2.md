## Sealed content version 2

Every sealed member carries the signature of its sender, and the device capability `sealed-content-v2` replaces `sealed-payload-v1`. Version 1 is removed on both sides. A Host that seals no task has nothing to do. The rules are in [protocol §2.5](../../protocol.md#25-sealed-payload-v1-654-gated-addition).

- **Client members that seal:** Pass `sender: { signingPublicJwk, signingPrivateKey }` of the member to `sealContent`, in place of the member id. The member id in the header comes from the public key.
- **Client members that open:** Take the signing key of `header.sender` from the verified member chain, and pass it to `openSealedContent` as `senderSigningPublicJwk`. Pass `scopeKey` as an async function that returns the key; it is called after the signature has verified. Check that the sender is a member that may write this content.
- **Constant and schema names:** `SEALED_CONTENT_CAPABILITY` replaces `SEALED_PAYLOAD_CAPABILITY`, and `SealedContentHeaderV2Schema` replaces `SealedContentHeaderV1Schema`.
- **Order:** Upgrade the Host, the daemons and the client members together. A device that does not advertise `sealed-content-v2` gets no sealed task: the submission is refused before any write.
- **Stored version 1 members:** No upgraded reader opens them. Seal a routine template again before its next occurrence.
