import { describe, expect, open, test } from "nsh/test";
import {
  generatePhoneIdentityKeyRecord,
  openPhoneIdentityKeys,
  type ClientKeyStore,
} from "@byok-sdk/core/direct-channel";
import { createMobileTransport, type TransportEvent } from "./client.ts";
import {
  assertPairedOrigin,
  assertPhoneRemoteMethod,
  isTransportError,
  parseSecureHostUrl,
} from "./origin-gate.ts";
import { loadStoredPairing } from "./pairing-store.ts";
import { createMockHost, MOCK_HOST_URL } from "../testing/mock-host.ts";

function createMemoryKeyStore(): ClientKeyStore & { readonly map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    async get(key: string) {
      const val = map.get(key);
      return val ? new Uint8Array(val) : null;
    },
    async set(key: string, value: Uint8Array) {
      map.set(key, new Uint8Array(value));
    },
    async delete(key: string) {
      return map.delete(key);
    },
  };
}

function expectTransportCode(fn: () => unknown, code: string) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(isTransportError(caught)).toBe(true);
  if (!isTransportError(caught)) throw new Error(`Expected TransportError(${code}), got ${String(caught)}`);
  expect(caught.code).toBe(code);
}

async function expectAsyncTransportCode(work: Promise<unknown>, code: string) {
  let caught: unknown;
  try {
    await work;
  } catch (err) {
    caught = err;
  }
  expect(isTransportError(caught)).toBe(true);
  if (!isTransportError(caught)) throw new Error(`Expected TransportError(${code}), got ${String(caught)}`);
  expect(caught.code).toBe(code);
}

describe("mobile transport boundaries, origin gate, direct-channel, and revocation forget rule", () => {
  test("runs under Policy::harden and refuses http://, ws://, wrong origins, and forbidden methods", async () => {
    expect(typeof (globalThis as { eval?: unknown }).eval).toBe("undefined");
    expect(Object.isFrozen(Object.prototype)).toBe(true);

    // Cleartext schemes refused at URL parse and origin gate.
    expectTransportCode(() => parseSecureHostUrl("http://mock-host.invalid"), "cleartext_forbidden");
    expectTransportCode(() => parseSecureHostUrl("ws://mock-host.invalid"), "cleartext_forbidden");
    expectTransportCode(
      () => assertPairedOrigin("http://mock-host.invalid/remote/v1/pair", MOCK_HOST_URL, "https:"),
      "cleartext_forbidden",
    );
    expectTransportCode(
      () => assertPairedOrigin("ws://mock-host.invalid/remote/v1/ws", MOCK_HOST_URL, "wss:"),
      "cleartext_forbidden",
    );

    // Non-paired origins, different ports, and embedded credentials refused.
    expectTransportCode(
      () => assertPairedOrigin("https://other-host.invalid/remote/v1/pair", MOCK_HOST_URL, "https:"),
      "origin_mismatch",
    );
    expectTransportCode(
      () => assertPairedOrigin("wss://other-host.invalid/remote/v1/ws", MOCK_HOST_URL, "wss:"),
      "origin_mismatch",
    );
    expectTransportCode(
      () => assertPairedOrigin("https://mock-host.invalid:8443/remote/v1/pair", MOCK_HOST_URL, "https:"),
      "origin_mismatch",
    );
    expectTransportCode(
      () => assertPairedOrigin("https://mock-host.invalid@evil.invalid/remote/v1/pair", MOCK_HOST_URL, "https:"),
      "origin_mismatch",
    );

    // Exact paired origin allowed.
    expect(assertPairedOrigin(`${MOCK_HOST_URL}/remote/v1/pair`, MOCK_HOST_URL, "https:").origin).toBe(MOCK_HOST_URL);
    expect(assertPairedOrigin("wss://mock-host.invalid/remote/v1/ws", MOCK_HOST_URL, "wss:").protocol).toBe("wss:");

    // Method allowlist and Ask-only thread.act enforcement.
    expect(assertPhoneRemoteMethod("status")).toBe("status");
    expect(assertPhoneRemoteMethod("thread.act", { itemKey: "qq1", action: "answer", values: { answer: "yes" } })).toBe("thread.act");
    for (const forbidden of ["bot.save", "keys.list", "settings.view", "thread.cancelCard", "watch.view"]) {
      expectTransportCode(() => assertPhoneRemoteMethod(forbidden), "method_forbidden");
    }
    expectTransportCode(
      () => assertPhoneRemoteMethod("thread.act", { itemKey: "w1", action: "click", values: {} }),
      "method_forbidden",
    );

    // Runtime NSH capability gate also refuses cleartext fetch("http://...").
    await expect(fetch("http://mock-host.invalid/remote/v1/pair")).rejects.toMatchObject({
      code: "ERR_ACCESS_DENIED",
    });
  });

  test("persists pairing only after Host-authenticated confirmation and gates outbound requests to paired origin", async () => {
    const mockHost = await createMockHost();
    const store = createMemoryKeyStore();
    const hooks = mockHost.createInMemoryClientHooks();
    const transport = createMobileTransport({
      keychain: store,
      fetchFn: hooks.fetchFn,
      socketFactory: hooks.socketFactory,
    });

    // Tampered confirmation fails closed and writes NOTHING to Keychain.
    const qrForTamper = await mockHost.qrPayload();
    const tamperedTransport = createMobileTransport({
      keychain: store,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            confirmation: {
              type: "pairing_confirmation",
              v: 1,
              suite: "byok-direct-v1.p256.hkdf-sha256.aes-256-gcm",
              trustMode: "qr-pinned",
              hostKeyId: mockHost.hostKeys.hostKeyId,
              ciphertext: "AAAA",
              hostConfirmSig: "A".repeat(86),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      socketFactory: hooks.socketFactory,
    });
    await expect(tamperedTransport.pairWithQr(qrForTamper, "Test Phone")).rejects.toThrow();
    expect(await loadStoredPairing(store)).toBeNull();

    // Valid QR pairing verifies Host signature + AEAD and persists both records.
    const qr = await mockHost.qrPayload();
    const paired = await transport.pairWithQr(qr, "iPhone 16 Pro");
    expect(paired.hostUrl).toBe(MOCK_HOST_URL);
    expect(paired.hostKeyId).toBe(mockHost.hostKeys.hostKeyId);
    expect(await loadStoredPairing(store)).not.toBeNull();

    // Single transport refuses any origin other than the paired Host.
    await expectAsyncTransportCode(
      transport.gatedFetch("https://unpaired.invalid/remote/v1/pair"),
      "origin_mismatch",
    );
    expectTransportCode(
      () => transport.gatedOpenSocket("wss://unpaired.invalid/remote/v1/ws"),
      "origin_mismatch",
    );
    await expectAsyncTransportCode(
      transport.gatedFetch("http://mock-host.invalid/remote/v1/pair"),
      "cleartext_forbidden",
    );

    // Connect over real direct-channel E2EE handshake and run encrypted RPCs.
    await transport.connect();
    expect(transport.isConnected()).toBe(true);

    const status = await transport.call("status");
    expect(status.ok).toBe(true);
    const report = await transport.call("thread.report", { botId: "bot-alpha", itemKey: "r1" });
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.result.rev).toBe(7);
      expect(report.result.items.map((i) => i.ref)).toEqual([
        "macro_summary@a1b2c3",
        "positions_table@d4e5f6",
        "risk_flags@789abc",
      ]);
    }

    transport.disconnect();
  });

  test("revocation forget rule: edge 401/403 and forged notices preserve pairing; Host-signed revocation and Unpair delete it", async () => {
    const mockHost = await createMockHost();
    const store = createMemoryKeyStore();
    const hooks = mockHost.createInMemoryClientHooks();
    const transport = createMobileTransport({
      keychain: store,
      fetchFn: hooks.fetchFn,
      socketFactory: hooks.socketFactory,
    });
    const events: TransportEvent[] = [];
    transport.subscribe((e) => events.push(e));

    const qr = await mockHost.qrPayload();
    const paired = await transport.pairWithQr(qr, "iPhone 16 Pro");

    // 1. Edge 401 keeps stored pairing and signals edgeAuthBlocked.
    mockHost.setEdgeAuthStatus(401);
    await expectAsyncTransportCode(transport.connect(), "edge_auth_required");
    expect(await loadStoredPairing(store)).not.toBeNull();
    expect(events.some((e) => e.kind === "disconnected" && e.edgeAuthBlocked)).toBe(true);

    // 2. Edge 403 also keeps stored pairing.
    mockHost.setEdgeAuthStatus(403);
    await expectAsyncTransportCode(transport.connect(), "edge_auth_required");
    expect(await loadStoredPairing(store)).not.toBeNull();

    // 3. Clearing edge block reconnects cleanly using the preserved pairing.
    mockHost.setEdgeAuthStatus(null);
    await transport.connect();
    expect(transport.isConnected()).toBe(true);

    // 4. Forged/unauthenticated revocation_notice closes session but DOES NOT delete Keychain pairing.
    mockHost.setForgeInvalidRevocation(true);
    await expect(transport.call("status")).rejects.toThrow();
    expect(await loadStoredPairing(store)).not.toBeNull();

    // 5. Reconnect succeeds, then real Host-signed live revocation deletes Keychain pairing.
    await transport.connect();
    expect(transport.isConnected()).toBe(true);
    await mockHost.revokePhone(paired.phoneId);
    // Allow microtasks for signed notice verification & Keychain delete.
    await new Promise((r) => setTimeout(r, 30));
    expect(events.some((e) => e.kind === "revoked")).toBe(true);
    expect(await loadStoredPairing(store)).toBeNull();

    // 6. Explicit Unpair also clears Keychain pairing.
    const qr2 = await mockHost.qrPayload();
    await transport.pairWithQr(qr2, "iPhone 16 Pro");
    expect(await loadStoredPairing(store)).not.toBeNull();
    await transport.unpair();
    expect(await loadStoredPairing(store)).toBeNull();

    // Unused phone keypair sanity check so imports remain verified under Policy::harden.
    const freshKey = await openPhoneIdentityKeys(await generatePhoneIdentityKeyRecord());
    expect(freshKey.phoneId.length).toBe(43);
  });

  test("teardown rejects pending connect() promises when disconnected mid-handshake", async () => {
    const mockHost = await createMockHost();
    const store = createMemoryKeyStore();
    const hooks = mockHost.createInMemoryClientHooks();
    const silentSocketFactory = () => ({
      onOpen: null,
      onMessage: null,
      onClose: null,
      onError: null,
      send() {},
      close() {},
    });
    const transport = createMobileTransport({
      keychain: store,
      fetchFn: hooks.fetchFn,
      socketFactory: silentSocketFactory,
    });

    const qr = await mockHost.qrPayload();
    await transport.pairWithQr(qr, "iPhone 17");
    const pendingConnect = transport.connect();
    transport.disconnect();
    await expectAsyncTransportCode(pendingConnect, "connection_lost");
  });

  test("production App.tsx mounts under Policy::harden and renders Pair screen when unpaired", async () => {
    const app = await open("../../App.tsx", { platform: "ios", safeArea: { top: 47, bottom: 34 } });
    await app.fake("byok-keychain", "useMemory");
    await app.waitFor("id:pair-screen");
    expect(app.shows("BYOK Remote")).toBe(true);
    expect(app.shows("id:pair-code-input")).toBe(true);
    await app.fake("byok-keychain", "reset");
  });
});
