<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/dsh-zen-remote-horizontal-dark.svg">
    <img src="assets/logo/dsh-zen-remote-horizontal-adaptive.svg" alt="dsh-zen-remote" width="380">
  </picture>
</p>

<p align="center">
  <b>Mobile remote control and end-to-end encrypted multi-machine interconnection for DeepSeek Harness.</b><br>
  Scan a QR code in your mobile browser to open a standalone PWA with no app store install, no public IP, lock-screen Web Push, and native multi-machine sidebar workspaces.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/v/dsh-zen-remote?style=flat-square&color=5B4CF0&logo=npm&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/dm/dsh-zen-remote?style=flat-square&color=0B7285&label=downloads" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0B7285?style=flat-square" alt="MIT"></a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.1%20%E2%80%93%200.4.1--alpha.1-4D6BFE?style=flat-square" alt="DeepSeek Harness 0.2.1 to 0.4.1-alpha.1">
  <a href="https://dsh-plugin.org/plugins/kyomio/dsh-zen-remote"><img src="https://dsh-plugin.org/badges/listed.svg" alt="Listed on dsh-plugin.org"></a>
</p>

<p align="center">
  <a href="https://zen-remote.com/en">Website</a> ·
  <a href="https://zen-remote.com/en/docs/quickstart">5-Step Quickstart</a> ·
  <a href="gateway-server/README.md">Self-Hosted Gateway</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="README.zh-CN.md">中文文档</a>
</p>

`dsh-zen-remote` is an MIT-licensed, single-package plugin for DeepSeek Harness (DSH) that provides mobile remote control and encrypted multi-machine workspace sharing. Scan a QR code in iPhone Safari or Android Chrome to open a standalone PWA with lock-screen approval and question notifications, or mount workspaces from your office computer and Linux servers inside the native DSH desktop sidebar on another machine. Connections default to the official hosted gateway ([zen-remote.com](https://zen-remote.com/en)), support full single-container self-hosting with the open-source `gateway-server`, and also support gateway-free direct connections over LAN, Tailscale, Caddy, or Cloudflare Tunnel.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/01-mobile-pwa-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/01-mobile-pwa-en-light.webp">
    <img src="docs/images/showcase/01-mobile-pwa-en-light.webp" alt="Standalone mobile PWA connected directly to desktop DeepSeek Harness workspaces with no app install" width="920">
  </picture>
</p>

## Install and 2-minute quickstart

Install the npm package `dsh-zen-remote` on each computer running DSH to enable phone remote access and cross-machine workspace mounting.

### Desktop App and Web UI install

1. Open **Plugins** in the DSH sidebar and click **+ Add plugin** in the top-right corner.
2. Enter `dsh-zen-remote` and click **Install**.
3. Click **Enable now** when installation finishes, then restart the DSH desktop app or `dsh web`.
4. Open **Plugins**, select **dsh-zen-remote**, and click **Start Setup Wizard** to sign in with OAuth.

### Headless Linux server CLI install

On a headless server running `dsh web`, install and configure the plugin from the terminal:

```sh
dsh plugin --profile web add dsh-zen-remote
# After restarting dsh web, run the interactive wizard (supports SSH device-code login and terminal QR)
npx dsh-zen-remote setup
```

> The desktop app manages the `desktop` profile exclusively and refuses `--profile desktop` on the CLI. Use the UI install steps above for desktop installations.

### Complete your first connection

1. Choose **Official Gateway Service** in the setup wizard and sign in via your browser (or device code over SSH). The wizard probes relay edges and picks the lowest-latency node automatically.
2. For phone control, open **Phone / Browser Access (PWA)** to display a one-time QR code. Scan it in iPhone Safari or Android Chrome, then add it to your home screen to keep your session signed in.
3. For multi-machine desktop access, install `dsh-zen-remote` on a second computer and sign in to the same account. Both machines discover each other and mount remote-enabled sessions in the sidebar automatically.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/05-scan-and-go-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/05-scan-and-go-en-light.webp">
    <img src="docs/images/showcase/05-scan-and-go-en-light.webp" alt="Scan-to-open mobile PWA with direct-first connectivity and automatic encrypted relay fallback without public IP setup" width="920">
  </picture>
</p>

## Supported clients and platforms

`dsh-zen-remote` works on phones, tablets, desktop browsers, paired DSH computers, and headless Linux servers without waiting on app store approvals or closed beta invites.

| Client and platform | Form factor | Extra install required | Notes |
| --- | --- | --- | --- |
| iOS and iPadOS | Safari standalone PWA | None (no App Store or TestFlight) | Scan to open, add to home screen within 7 days to persist login, supports lock-screen Web Push |
| Android phones and tablets | Chrome standalone PWA | None (no APK install) | Scan to open, supports home-screen install, back-gesture navigation, and lock-screen Web Push |
| Any desktop browser | Web page | None | Open via QR code or pre-authorized link to inspect sessions and approve actions |
| Another DSH computer (macOS / Windows / Linux) | Native DSH sidebar | Install `dsh-zen-remote` | Pins remote workspaces at the top of the native sidebar with remote terminals and Plugin Bridge |
| Headless Linux server (`dsh web`) | CLI and local daemon | `npx dsh-zen-remote setup` | Supports SSH OAuth device-code login and self-hosted `zr-net://` invite links |

## Core capabilities

### Lock-screen Web Push for approvals and questions

`dsh-zen-remote` delivers end-to-end encrypted Web Push notifications (`aes128gcm`) straight to your phone lock screen so you do not need to keep the browser open.

- **Automatic push on tool approvals.** When a tool call waits longer than 5 seconds without approval, your phone receives a lock-screen alert that opens directly to the session approval card.
- **Automatic push on user questions.** When a model triggers `ask_user_question`, the alert fires immediately without debounce suppression.
- **On-demand model notifications.** The plugin registers a `push_notify` tool so agents can ping you on blockers or completed milestones while ordinary turn completions stay silent by default (`pushTurnEnd` and 120-char summaries are opt-in).
- **Mobile-first standalone app shell.** Includes a session list home screen, edge swipe-back navigation, a model picker pinned above the soft keyboard, camera and file uploads, session stats, PNG share export, and in-app browser escape screens for WeChat, QQ, Feishu, and similar WebViews.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/02-lockscreen-push-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/02-lockscreen-push-en-light.webp">
    <img src="docs/images/showcase/02-lockscreen-push-en-light.webp" alt="System lock-screen Web Push notification waking the standalone mobile PWA to approve a tool call" width="920">
  </picture>
</p>

### Mount remote workspaces in the native sidebar

`dsh-zen-remote` mounts remote DSH workspaces directly into the official desktop client sidebar while keeping all execution, files, and terminals on the target computer.

- **Per-session sharing boundary.** Remote computers see only sessions where you explicitly turned on remote access on the host machine. Unshared sessions are rejected at the relay layer.
- **Automatic 48-hour idle sleep.** Shared sessions turn off remote access after 48 hours of inactivity while exempting running or approval-waiting turns. Toggle access anytime from the sidebar menu, title-bar globe icon, or phone session info card.
- **Parallel multi-host management.** Mount up to 8 remote hosts concurrently by default (configurable up to 64) with isolated model catalogs, connection indicators, and file uploads per host.
- **Remote workspace creation and management.** Create, edit, and delete workspaces on paired remote hosts directly from the desktop sidebar or mobile PWA with remote directory browsing, governed by host-side `allowRemoteWorkspaceManage` (enabled by default) and optional `remoteWorkspaceRoots` path boundaries.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/03-native-remote-workspaces-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/03-native-remote-workspaces-en-light.webp">
    <img src="docs/images/showcase/03-native-remote-workspaces-en-light.webp" alt="Multiple remote host workspaces mounted inside the official DeepSeek Harness native desktop sidebar" width="920">
  </picture>
</p>

### Remote terminals, workspace files, and third-party plugins

Switching to a remote workspace preserves full DSH functionality and bridges third-party plugin panels across machines through the Plugin Bridge protocol.

- **Full official DSH surface.** Supports streaming chat, queues, subagents, `/side` sidechat, workspace file trees and diffs, Office and PDF previews, full-duplex remote PTY terminals, and Git, PR, and Worktree panels.
- **Built-in `dsh-better-sidebar` support.** Remote sessions operate directly against the host workspace's file browser, code editor, Git graph, and task panels, using interface digest matching to stay compatible across minor plugin patches.
- **Zero-dependency Plugin Bridge protocol.** Third-party DSH plugins can optionally inject `zenRemote` and declare their routes without adding `dsh-zen-remote` as a runtime dependency. Any version or permission mismatch fails closed with HTTP `503` so remote panels never read local disk data by mistake. See the [Plugin Bridge Guide](docs/plugin-bridge.md).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/04-remote-workspace-plugins-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/04-remote-workspace-plugins-en-light.webp">
    <img src="docs/images/showcase/04-remote-workspace-plugins-en-light.webp" alt="Local terminal, code editor, and Git panels operating directly on a remote workspace" width="920">
  </picture>
</p>

## Connection and self-hosting options

`dsh-zen-remote` supports the official hosted gateway, full self-hosting with the open-source gateway, and gateway-free direct connections using the same plugin package and encryption layer.

| Deployment option | Best for | Host needs public IP | Scan-to-open phone PWA and push | Setup guide |
| --- | --- | --- | --- | --- |
| Official gateway service (`peer`, recommended) | Connecting phones and multiple computers across NATs with no server setup | No | Ready out of the box | [5-Step Quickstart](https://zen-remote.com/en/docs/quickstart) |
| Self-hosted `gateway-server` (`peer`) | Individuals or teams running their own VPS with full infrastructure control | Gateway only | Full parity with 1 wildcard HTTPS certificate | [Self-Hosted Gateway Guide](gateway-server/README.md) |
| Gateway-free direct mode (`host` / `client`) | Connecting to a single host via LAN, Tailscale, Caddy, or Cloudflare Tunnel without a relay gateway | Optional | Supported via local `:3088` endpoint | [Direct Pairing and Self-Hosted Guide](https://zen-remote.com/en/docs/self-hosted-quickstart) |

Self-host the relay, dual-port UDP STUN coordinator, and Web console in one Docker container (`gateway-server/` is co-maintained in this repository and excluded from the plugin npm package):

```sh
docker build -t zr-gateway ./gateway-server
docker run -d --name zr-gateway --restart unless-stopped \
  -p 19393:19393/tcp -p 19393:19393/udp -p 19394:19394/udp \
  -e ZR_GATEWAY_PUBLIC_URL=https://zr.example.com \
  -v zr-gateway-data:/data -v $(pwd)/certs:/certs zr-gateway
```

## How it works and security boundaries

`dsh-zen-remote` establishes direct links between devices whenever possible and falls back to end-to-end encrypted relay forwarding only when direct traversal fails, without opening public listening ports on your workstation.

```text
Standalone mobile PWA / Another DSH computer
  <-> 1. LAN direct -> 2. IPv4/IPv6 UDP hole-punch -> 3. E2EE gateway relay (1s automatic fallback)
dsh-zen-remote plugin on the target computer (per-method allowlist + share-table auth)
  <-> Local DSH workspaces, terminals, and plugin panels
```

- **Direct-first transport with 1-second fallback.** Peers try LAN direct first, then dual-stack UDP hole punching, then encrypted relay forwarding. If a direct path fails to connect within 1 second or exceeds latency limits, traffic switches to the relay without dropping the session while background probes retry at 3s, 8s, 25s, 60s, 120s, and 300s (capped at 300s) to upgrade back to direct.
- **Blind ciphertext relay.** Session traffic is sealed with per-session ephemeral `X25519 + AES-256-GCM` keys bound to each device's long-term `Ed25519` identity. Relayed DATA frames carry only a 28-byte cleartext routing header and encrypted payload; neither the gateway nor relay edges hold decryption keys.
- **Local TOFU identity pinning and trusted device scope.** Each machine pins peer public-key fingerprints locally so even a gateway-side identity reset stays blocked until explicitly trusted on each peer. Paired desktop clients run remote terminals and file previews as the serving machine's OS user, and remote workspace management (`allowRemoteWorkspaceManage`, enabled by default) can be disabled or restricted to specific directories via `remoteWorkspaceRoots` on each host—pair only trusted devices.

## FAQ

### Do I need iOS TestFlight or an Android APK to control DSH from my phone?

No. `dsh-zen-remote` serves a standalone PWA that opens directly in iPhone Safari or Android Chrome via QR code. Adding it to your home screen provides a full-screen app experience and native lock-screen Web Push without App Store reviews, TestFlight slots, or APK downloads.

### Does my computer need a public IP address or router port forwarding?

No. In `peer` mode, your computer dials out to the gateway and negotiates LAN direct or UDP hole-punch paths first, falling back to an end-to-end encrypted relay when restricted. Phone PWA access works through the gateway with no host port forwarding, and standalone `host` mode also supports LAN, Tailscale, and built-in Cloudflare Tunnel.

### Can the gateway server read my conversations, source code, or files?

No. Session payloads between your phone and computers are end-to-end encrypted with ephemeral `X25519 + AES-256-GCM` keys. The relay layer observes only a 28-byte routing header, network membership, and connection metadata, and never holds session decryption keys.

### Can another paired computer see all sessions on my machine?

No. Paired DSH desktop machines see only sessions where you explicitly enabled remote access, enforced by the server-side relay allowlist and share table. Paired phone PWA devices see all sessions on that host by default so you can manage work while away from your desk.

### Can I self-host everything without relying on the official server?

Yes, in two ways. You can self-host the MIT-licensed `gateway-server` in a single Docker container with full Web console, dual-port UDP STUN, and wildcard-certificate mobile PWA support, or run standalone `host` mode with zero external gateway over LAN or your own reverse proxy.

### Must both computers run the same DSH and plugin versions?

Both ends must run the same `dsh-zen-remote` plugin version. The two machines may run different DeepSeek Harness host versions; during handshake they compare interface fingerprints and degrade only mismatched panels. Check the `engines` field in [package.json](package.json) for current DSH and Node.js version ranges.

### How is `dsh-zen-remote` different from Tailscale or ZeroTier?

Tailscale and ZeroTier provide network-layer IP connectivity, whereas `dsh-zen-remote` operates at the DSH session layer. Alongside NAT-free interconnection, it delivers a mobile-adapted PWA, lock-screen approval push notifications, per-session isolated multi-host desktop sidebars, and a Plugin Bridge. If you already run Tailscale, standalone `host` mode can work over it directly.

### How is `dsh-zen-remote` different from SSH or remote desktop tools?

SSH provides a shell channel, and remote desktop streams full video frames that consume high bandwidth and are hard to operate on a phone screen. `dsh-zen-remote` encrypts and transmits only native DSH session events, file previews, and terminal streams with mobile-first controls and lock-screen push alerts.

### Is `dsh-zen-remote` free and open source?

Yes. Both the `dsh-zen-remote` plugin and the self-hosted `gateway-server` are MIT-licensed open-source software. If you prefer not to maintain a public server yourself, you can also use the official hosted gateway service at [zen-remote.com](https://zen-remote.com/en).

## Documentation

| Document | Scope |
| --- | --- |
| [Official Website and Online Docs](https://zen-remote.com/en) | [5-Step Quickstart](https://zen-remote.com/en/docs/quickstart), [Direct Pairing and Self-Hosted Guide](https://zen-remote.com/en/docs/self-hosted-quickstart), [CLI and Config Reference](https://zen-remote.com/en/docs/reference), and articles |
| [Public Access, CLI, and Config Reference](docs/remote-access.en.md) | Reverse-proxy snippets, device roles and pairing, full CLI commands, plugin settings, env vars, and security boundaries |
| [Interface Design and Compatible Plugins](docs/interface.md) | Mobile breakpoints, safe-area layout, wizard UI, and third-party plugin compatibility such as `dsh-better-sidebar` |
| [Plugin Bridge Guide](docs/plugin-bridge.md) | Cooperative route declaration API, WebSocket tunneling, and fail-closed `503` contract |
| [Self-Hosted Relay Gateway](gateway-server/README.md) | Docker and Node.js deployment, single-port native TLS, wildcard mobile PWA tunnel, env vars, and `zr-net://` links |
| [Contributing Guide](CONTRIBUTING.md) | Local development workflow, PR rules, and verification checklist |

## Development, credits, and license

For local development, tests, and PR guidelines, see [CONTRIBUTING.md](CONTRIBUTING.md):

```sh
pnpm install && pnpm build && pnpm verify && pnpm test
```

Upstream attributions and third-party copyright notices are listed in [NOTICE.md](NOTICE.md). Community discussions are hosted on [Linux.do](https://linux.do).

This repository is licensed under [MIT](LICENSE).
