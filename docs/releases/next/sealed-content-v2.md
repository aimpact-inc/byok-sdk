## Sealed content version 2

Every sealed member carries the signature of its sender, and the device capability `sealed-content-v2` replaces `sealed-payload-v1`. Version 1 is removed on both sides. A Host that seals no task has nothing to do. The rules are in [protocol §2.5](../../protocol.md#25-sealed-payload-v1-654-gated-addition).

- **Client members that seal:** Make a `Sealer` with `sender: { signingPublicJwk, signingPrivateKey }` of the member, in place of the member id. The member id in the header comes from the public key. `await sealer.seal(content, maxBytes)` gives `{ kind: 'inline', fields }`, or `{ kind: 'blob', upload }` for a long content: upload `upload.ciphertext`, then put `upload.finish({ blobId, contentType })` into the message.
- **Client members that open:** Take the signing key of `header.sender` from the verified member chain, and check that the sender is a member that may write this content. Call `await new Opener({ scopeId, minEpoch, binding }).verify(fields, sender, downloaded)`, where `downloaded` is the ciphertext when `fields` names a blob. When the result is `ok`, read the scope key of `result.verified.header.scope` and call `await result.verified.open(scopeKey, maxBytes)`. When you hold no such key, treat the content as refused with `sealed_key_unavailable`.
- **Constant and schema names:** `SEALED_CONTENT_CAPABILITY` replaces `SEALED_PAYLOAD_CAPABILITY`, and `SealedContentHeaderV2Schema` replaces `SealedContentHeaderV1Schema`.
- **Order:** Upgrade the Host, the daemons and the client members together. A device that does not advertise `sealed-content-v2` gets no sealed task: the submission is refused before any write.
- **Stored version 1 members:** No upgraded reader opens them. Seal a routine template again before its next occurrence.
