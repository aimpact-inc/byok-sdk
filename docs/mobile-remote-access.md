# Mobile Remote Access Setup

Connect your phone directly to your desktop Host over your own encrypted tunnel. No vendor relay sits on your data path, and all pairing keys and tunnel credentials stay in OS credential custody (`platformSecretStore`).

## Security guarantees

- **Off by default**: the remote listener stays stopped until you turn on **Allow phone connection** in **Settings › Connections**.
- **Dedicated loopback listener**: tunnels forward exclusively to `http://127.0.0.1:<remote-port>` (never the embedded `listenLoopback` port).
- **End-to-end encrypted (`@byok-sdk/core/direct-channel`)**: even after TLS terminates at Tailscale or Cloudflare, only E2EE ciphertext crosses the tunnel.
- **Verified before pairing**: the desktop Host checks HTTPS reachability to the remote listener before minting or showing a pairing QR code.
- **Instant disable & revoke**: turning off **Allow phone connection** tears down the tunnel route and remote listener and disconnects paired phones without interrupting running Bots.

## Path 1: Tailscale (automated in this build)

1. Install [Tailscale](https://tailscale.com/download) on this computer and on your phone, signed in to the same tailnet, with **MagicDNS** and **HTTPS Certificates** enabled in your Tailscale admin console.
2. Open **Settings › Connections › Phone access** on desktop (or ask your Desktop Agent to help connect your phone and confirm its card).
3. Turn on **Allow phone connection** and choose **Tailscale**.
4. Complete browser sign-in if prompted (`https://login.tailscale.com`).
5. The Host automatically runs `tailscale serve --bg --https=443 http://127.0.0.1:<remote-port>` against the dedicated remote listener port, checks HTTPS reachability on `https://<your-machine>.<tailnet>.ts.net`, and then displays a single-use pairing QR code.
6. Scan the QR code with the mobile app to pair.
7. If you close the desktop window mid-setup, reopening **Settings › Connections** reads live Host progress and offers a single **Continue setup** action without repeating completed steps.

## Path 2: Cloudflare Zero Trust Tunnel + Cloudflare One Agent (Access policy follow-up)

> **Current build status**: ADR-0079 D1 requires a Cloudflare Access policy (enforcing an enrolled **Cloudflare One Agent** / WARP device) in front of the tunnel's public hostname. Automated Cloudflare Access policy creation is not yet wired in this build, so selecting **Cloudflare** fails closed before login, tunnel creation, or DNS routing to avoid exposing an unprotected public hostname.

When Cloudflare Access policy automation lands (follow-up under `#3093`), the verified Cloudflare Zero Trust enrollment requirements (checked against Cloudflare Zero Trust documentation) are:

1. **Device enrollment policy**: in **Cloudflare Dashboard › Zero Trust › Team & Resources › Devices › Device profiles › Management › Device enrollment**, create an Access policy allowing your user identity to enroll devices.
2. **Phone enrollment**: install the **Cloudflare One Agent** (Cloudflare One Client / WARP) app on your phone and enroll it into your Zero Trust organization.
3. **Self-hosted Access application**: in **Zero Trust › Access controls › Applications**, protect the tunnel's public hostname with an **Allow** policy requiring the **Gateway** selector (recommended so only devices enrolled in your own Zero Trust organization satisfy the policy) or the **WARP** selector.
4. **Zero Cloudflare credentials in the phone app**: enrolled WARP device identity satisfies the Access policy, so the phone app stores only the paired Host address and its direct-channel pairing keys.
