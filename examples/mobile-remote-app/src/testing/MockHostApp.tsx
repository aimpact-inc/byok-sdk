import { mount } from "nsh";
import { MobileRemoteApp } from "../shell/PhoneShell.tsx";
import { createMobileTransport, type DirectSocket, type DirectSocketFactory } from "../transport/client.ts";
import type { WireTestEnvelope } from "./mock-host.ts";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Test-only `DirectSocketFactory` bridging WebSocket frames over `nsh/test`'s `network`
 * HTTP route stubs so both headless `nsh test` and `--target ios` simulator run the REAL
 * `assertPairedOrigin` gate + REAL `@byok-sdk/core/direct-channel` E2EE handshake and framing.
 * Never imported by `App.tsx` (enforced by release bundle source-map check).
 */
function createTestNetworkBridgeSocketFactory(): DirectSocketFactory {
  return (wssUrl: string) => {
    const parsed = new URL(wssUrl);
    const httpsBase = `https://${parsed.host}`;
    let sid: string | null = null;
    let closed = false;
    let queue: Promise<void> = Promise.resolve();

    const socket: DirectSocket = {
      onOpen: null,
      onMessage: null,
      onClose: null,
      onError: null,
      send(data) {
        if (closed) return;
        const envelope: WireTestEnvelope =
          typeof data === "string"
            ? { kind: "text", payload: data }
            : { kind: "binary", payload: bytesToBase64(data) };
        queue = queue.then(async () => {
          if (closed || sid === null) return;
          const res = await fetch(`${httpsBase}/_test/ws/send`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sid, envelope }),
          });
          if (!res.ok) {
            closed = true;
            socket.onClose?.({ code: 1006, reason: `http_${res.status}`, wasClean: false });
            return;
          }
          const payload = (await res.json()) as {
            messages?: WireTestEnvelope[];
            closed?: { code: number; reason: string };
          };
          for (const msg of payload.messages ?? []) {
            if (closed) return;
            socket.onMessage?.(msg.kind === "text" ? msg.payload : base64ToBytes(msg.payload));
          }
          if (payload.closed && !closed) {
            closed = true;
            socket.onClose?.({
              code: payload.closed.code,
              reason: payload.closed.reason,
              wasClean: payload.closed.code === 1000,
            });
          }
        }).catch(() => {
          if (!closed) {
            closed = true;
            socket.onClose?.({ code: 1006, reason: "network_error", wasClean: false });
          }
        });
      },
      close(code = 1000, reason = "") {
        if (closed) return;
        closed = true;
        const currentSid = sid;
        if (currentSid !== null) {
          void fetch(`${httpsBase}/_test/ws/close`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sid: currentSid, code, reason }),
          }).catch(() => {});
        }
      },
    };

    queue = queue.then(async () => {
      try {
        const res = await fetch(`${httpsBase}/_test/ws/open`, { method: "POST" });
        if (!res.ok) {
          if (!closed) {
            closed = true;
            socket.onError?.(new Error(`HTTP ${res.status}`));
            socket.onClose?.({
              code: 1006,
              reason: res.status === 401 || res.status === 403 ? `edge_auth_${res.status}` : `http_${res.status}`,
              wasClean: false,
            });
          }
          return;
        }
        const payload = (await res.json()) as { sid: string; messages?: WireTestEnvelope[] };
        if (closed) return;
        sid = payload.sid;
        socket.onOpen?.();
        for (const msg of payload.messages ?? []) {
          if (closed) return;
          socket.onMessage?.(msg.kind === "text" ? msg.payload : base64ToBytes(msg.payload));
        }
      } catch (err) {
        if (!closed) {
          closed = true;
          socket.onError?.(err);
          socket.onClose?.({ code: 1006, reason: "offline", wasClean: false });
        }
      }
    });

    return socket;
  };
}

export default function MockHostApp() {
  const transport = createMobileTransport({
    socketFactory: createTestNetworkBridgeSocketFactory(),
  });
  return <MobileRemoteApp transport={transport} />;
}

mount(() => <MockHostApp />);
