import { describe, expect, open, test } from "nsh/test";
import {
  KEYCHAIN_ERROR_CODES,
  isKeychainError,
  mobileKeychain,
} from "./keychain.ts";

async function expectKeychainCode(
  work: Promise<unknown>,
  expectedCode: string,
  forbiddenSecret?: string,
) {
  let caught: unknown;
  try {
    await work;
  } catch (error) {
    caught = error;
  }
  expect(isKeychainError(caught)).toBe(true);
  if (!isKeychainError(caught)) {
    throw new Error(`Expected KeychainError(${expectedCode}), got ${String(caught)}`);
  }
  expect(caught.code).toBe(expectedCode);
  if (forbiddenSecret !== undefined) {
    expect(caught.message.includes(forbiddenSecret)).toBe(false);
  }
}

describe("byok-keychain TSX binding (Policy::harden)", () => {
  test("runs under Policy::harden and fails closed without an injected test harness", async () => {
    expect(typeof (globalThis as { eval?: unknown }).eval).toBe("undefined");
    expect(Object.isFrozen(Object.prototype)).toBe(true);

    await expectKeychainCode(
      mobileKeychain.get("pairing-identity"),
      KEYCHAIN_ERROR_CODES.UNAVAILABLE,
    );
    await expectKeychainCode(
      mobileKeychain.set("pairing-identity", new Uint8Array([1, 2, 3])),
      KEYCHAIN_ERROR_CODES.UNAVAILABLE,
    );
    await expectKeychainCode(
      mobileKeychain.delete("pairing-identity"),
      KEYCHAIN_ERROR_CODES.UNAVAILABLE,
    );
  });

  test("round-trips opaque binary blobs after explicit headless memory harness injection", async () => {
    const app = await open("../../App.tsx", { platform: "ios" });

    // Even inside `open()`, the fake starts fail-closed until explicitly enabled.
    await expectKeychainCode(
      mobileKeychain.get("pairing-identity"),
      KEYCHAIN_ERROR_CODES.UNAVAILABLE,
    );

    await app.fake("byok-keychain", "useMemory");

    expect(await mobileKeychain.get("pairing-identity")).toBe(null);
    expect(await mobileKeychain.delete("pairing-identity")).toBe(false);

    const binary = new Uint8Array(256);
    for (let i = 0; i < 256; i++) binary[i] = i;

    await mobileKeychain.set("pairing-identity", binary);
    const loaded = await mobileKeychain.get("pairing-identity");
    expect(loaded instanceof Uint8Array).toBe(true);
    expect(loaded?.length).toBe(256);
    expect(Array.from(loaded ?? [])).toEqual(Array.from(binary));

    // Overwrite and delete semantics.
    const replacement = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    await mobileKeychain.set("pairing-identity", replacement);
    const updated = await mobileKeychain.get("pairing-identity");
    expect(Array.from(updated ?? [])).toEqual([0xde, 0xad, 0xbe, 0xef]);

    expect(await mobileKeychain.delete("pairing-identity")).toBe(true);
    expect(await mobileKeychain.delete("pairing-identity")).toBe(false);
    expect(await mobileKeychain.get("pairing-identity")).toBe(null);

    await app.fake("byok-keychain", "reset");
  });

  test("rejects invalid keys, empty/oversized blobs, and OS failures without leaking secrets", async () => {
    const app = await open("../../App.tsx", { platform: "ios" });
    await app.fake("byok-keychain", "useMemory");

    for (const badKey of ["", "../escape", "a..b", "bad key", "bad:key", "a".repeat(129)]) {
      await expectKeychainCode(
        mobileKeychain.get(badKey),
        KEYCHAIN_ERROR_CODES.KEY_INVALID,
      );
      await expectKeychainCode(
        mobileKeychain.set(badKey, new Uint8Array([1])),
        KEYCHAIN_ERROR_CODES.KEY_INVALID,
      );
      await expectKeychainCode(
        mobileKeychain.delete(badKey),
        KEYCHAIN_ERROR_CODES.KEY_INVALID,
      );
    }

    await expectKeychainCode(
      mobileKeychain.set("pairing-identity", new Uint8Array(0)),
      KEYCHAIN_ERROR_CODES.VALUE_INVALID,
    );

    const secretMarker = "TOP_SECRET_KEY_MATERIAL_DO_NOT_LEAK";
    let wrongTypeErr: unknown;
    try {
      await mobileKeychain.set("pairing-identity", secretMarker as unknown as Uint8Array);
    } catch (error) {
      wrongTypeErr = error;
    }
    expect(wrongTypeErr instanceof Error).toBe(true);
    expect(String((wrongTypeErr as Error).message).includes(secretMarker)).toBe(false);

    const oversized = new Uint8Array(64 * 1024 + 1);
    oversized.set(new TextEncoder().encode(secretMarker), 0);
    await expectKeychainCode(
      mobileKeychain.set("pairing-identity", oversized),
      KEYCHAIN_ERROR_CODES.VALUE_TOO_LARGE,
      secretMarker,
    );

    await app.fake("byok-keychain", "failWith", [KEYCHAIN_ERROR_CODES.CORRUPTED]);
    await expectKeychainCode(
      mobileKeychain.get("pairing-identity"),
      KEYCHAIN_ERROR_CODES.CORRUPTED,
    );

    await app.fake("byok-keychain", "failWith", [KEYCHAIN_ERROR_CODES.WRITE_FAILED]);
    await expectKeychainCode(
      mobileKeychain.set("pairing-identity", new TextEncoder().encode(secretMarker)),
      KEYCHAIN_ERROR_CODES.WRITE_FAILED,
      secretMarker,
    );

    await app.fake("byok-keychain", "reset");
    await expectKeychainCode(
      mobileKeychain.get("pairing-identity"),
      KEYCHAIN_ERROR_CODES.UNAVAILABLE,
    );
  });
});
