<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/dsh-zen-remote-horizontal-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo/dsh-zen-remote-horizontal-adaptive.svg">
    <img src="assets/logo/dsh-zen-remote-horizontal-adaptive.svg" alt="dsh-zen-remote" width="420">
  </picture>
</p>

<p align="center">
  <b>One DeepSeek Harness plugin, three roles — mobile remote control &amp; multi-machine E2EE mesh.</b><br>
  Scan-to-open iOS/Android PWA with lock-screen Web Push, remote workspaces in one desktop sidebar, and Plugin Bridge.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/v/dsh-zen-remote?style=flat-square&color=5B4CF0&logo=npm&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/dm/dsh-zen-remote?style=flat-square&color=0B7285&label=downloads" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0B7285?style=flat-square" alt="MIT"></a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.1%20%E2%80%93%200.3.0--rc.4-4D6BFE?style=flat-square" alt="DeepSeek Harness 0.2.1 – 0.3.0-rc.4">
  <img src="https://img.shields.io/badge/E2EE-X25519%20%2B%20AES--GCM-0D9488?style=flat-square" alt="E2EE X25519 + AES-GCM">
  <img src="https://img.shields.io/badge/PWA-Web%20Push-5A0FC8?style=flat-square&logo=pwa&logoColor=white" alt="PWA + Web Push">
</p>

<p align="center"><a href="https://zen-remote.com/en">Website</a> · <a href="https://zen-remote.com/en/docs/quickstart">Quickstart Docs</a> · <a href="https://zen-remote.com/en/docs/self-hosted-quickstart">Self-Hosted Guide</a> · <a href="CONTRIBUTING.md">Contributing</a> · <a href="README.zh-CN.md">中文文档</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/01-mobile-pwa-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/01-mobile-pwa-en-light.webp">
    <img src="docs/images/showcase/01-mobile-pwa-en-light.webp" alt="dsh-zen-remote standalone mobile PWA connected to desktop DeepSeek Harness workspaces" width="920">
  </picture>
</p>

## Quick Start

### Install

**Desktop App & Web UI (Recommended)** — Open **Plugins → + Add plugin**, install **`dsh-zen-remote`**, click **Enable now**, and restart DSH. On a fresh install, click the **desktop sidebar onboarding pill** (hides once configured or dismissed) or open **Plugins → `dsh-zen-remote`** to launch the setup wizard.

**Headless `dsh web` Server (CLI)** — The desktop `desktop` profile is app-managed; use the CLI on headless servers:

```sh
dsh plugin --profile web add dsh-zen-remote
npx dsh-zen-remote setup
dsh-zen-remote status
```

- Full CLI subcommands (`peer` / `host` / `client`), manual `link:` profile setup, and upgrade/uninstall steps: [CLI & Manual Setup Guide](docs/cli-and-setup.en.md).
- Step-by-step UI screenshots and animated demos: [Visual Setup Walkthrough](docs/visual-walkthrough.en.md#install).

## Deployment Modes

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/arch-mesh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/arch-mesh-light.png">
    <img src="docs/images/arch-mesh-light.png" alt="dsh-zen-remote Peer Mesh and Three-Role Architecture" width="920">
  </picture>
</p>

| Role | Best for | Session sharing | Phone PWA & Push | Needs public IP? |
| --- | --- | --- | --- | --- |
| **Peer Node (`peer`)** | Multi-machine mesh across LANs/NATs, or gateway-served mobile control | **Bidirectional** | **Via gateway** (official or self-hosted wildcard gateway) | **No** (LAN / P2P + E2EE relay) |
| **Host (`host`, default)** | Standalone workstation/server accessed directly without a gateway | Outbound (`1 → N`) | Yes (local `:3088` + Web Push) | Optional (Caddy / Tunnel / LAN) |
| **Desktop Client (`client`)** | Secondary computer mounting sessions from specific hosts | Inbound up to **8 hosts** (`N → 1`) | No (doesn't bind `3088`) | No |

### Mode A: Peer Node Virtual Mesh (`peer`, Recommended)

Link computers across LANs and NATs with **zero public IPs** and **no per-machine pairing codes**. Traffic tries **LAN Direct** → **UDP Hole-Punch P2P** → **1s E2EE Gateway Relay fallback** (`X25519 + AES-256-GCM`) with automatic background re-probe.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/05-scan-and-go-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/05-scan-and-go-en-light.webp">
    <img src="docs/images/showcase/05-scan-and-go-en-light.webp" alt="Scan-to-open mobile PWA with direct-first and encrypted relay fallback without public IP setup" width="920">
  </picture>
</p>

- **Official Gateway ([zen-remote.com](https://zen-remote.com/en))**: one-click browser OAuth or SSH device-code sign-in (`--oauth-device`), automatic multi-edge latency selection, and scan-to-open hosted PWA. See the [5-step Quickstart](https://zen-remote.com/en/docs/quickstart).
- **Self-Hosted Relay Gateway (`gateway-server/`)**: MIT-licensed Docker/Node.js gateway (excluded from the npm package) with native single-port TLS (`19393/tcp`), wildcard cert mobile PWA tunnel, five-state admission, and `zr-net://` invite links. See [`gateway-server/README.md`](gateway-server/README.md).
- **Wizard & Device Manager**: join via OAuth, `zr-net://` invite, or gateway account, then manage peers, paths, RTT, and TOFU identity checks in [Visual Walkthrough](docs/visual-walkthrough.en.md#official-hosted-gateway-3-steps--demo).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/gateway-console-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/gateway-console.png">
    <img src="docs/images/gateway-console.png" alt="Gateway Web Console showing Studio-Mesh network and bilateral direct/relay links" width="840">
  </picture>
</p>

### Mode B: Standalone Host (`host`) & Mode C: Desktop Client (`client`)

- **Standalone Host (`host`)**: runs local gateway `:3088` without any external virtual-network gateway. Wizard automates **Managed Caddy (DNS-01)**, **Cloudflare Tunnel**, **Existing Reverse Proxy** (Nginx/Caddy/Lucky — see [Remote Access Guide](docs/remote-access.en.md)), or **LAN / Tailscale Direct** (guarded by the built-in private-IP wall).
- **Desktop Client (`client`)**: pairs with up to **8 hosts** (`maxServers` `1..64`) via 8-char codes or `dsh-zen-remote client pair`. Remote workspaces pin ahead of local ones in pairing order, with strict per-`serverId` isolation.

## Cross-Device Usage & Sidebar Compatibility

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/03-native-remote-workspaces-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/03-native-remote-workspaces-en-light.webp">
    <img src="docs/images/showcase/03-native-remote-workspaces-en-light.webp" alt="Multiple remote workspaces mounted directly into the official DeepSeek Harness native sidebar" width="920">
  </picture>
</p>

- **Session sharing**: phone/browser devices see all host sessions; peers/clients see **only** remote-enabled sessions (enforced server-side). Toggle from the sidebar `"…"` menu, title-bar globe, phone info card (`ⓘ`), or settings; shared sessions auto-sleep after `48h` (`idleHours`) ([screenshots](docs/visual-walkthrough.en.md#session-sharing-controls)).
- **Official DSH interfaces**: strict per-method allowlist covering sessions, queues, subagents, `/side` sidechat, workspace files/diffs/PDF previews, PTY server terminal, Forge Panel (31+ endpoints), goals, presets, and `execHostOption/*` (`allowRemoteEnvironments`).
- **`dsh-better-sidebar` compatibility**: built-in pluggable adapter supports `0.33.x`, `0.34.x`, and `0.35.x` (`0.35.0` and `0.35.1`) via wire-surface digest matching, stripping client `cwd` server-side and failing closed (`503`) on unsupported versions or disabled consent.
- Full RPC allowlist and adapter details: [Official API Coverage & Sidebar Compatibility](docs/api-and-compatibility.en.md).

## Plugin Bridge

Third-party DSH plugins can bridge their custom backend routes across remote sessions with **zero runtime dependency on `dsh-zen-remote`** via optional `ctx.inject(['zenRemote'], ...)` cooperative declarations or pluggable adapters (`src/adapters/`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/04-remote-workspace-plugins-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/04-remote-workspace-plugins-en-light.webp">
    <img src="docs/images/showcase/04-remote-workspace-plugins-en-light.webp" alt="Local terminal, code editor, and Git panels working seamlessly on remote workspaces" width="920">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/arch-bridge-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/arch-bridge-light.png">
    <img src="docs/images/arch-bridge-light.png" alt="Plugin Bridge Protocol Request Flow" width="920">
  </picture>
</p>

- Both ends verify `{ plugin, version, digest16 }` at handshake. `scope: 'session'` authorizes per shared session; `scope: 'server'` requires host consent (only `dsh-better-sidebar` defaults to ON). Any mismatch or refusal returns fail-closed `503` (`x-zen-remote: unbridged`).
- Details: [API & Compatibility](docs/api-and-compatibility.en.md#plugin-bridge-protocol) · [Plugin Bridge Guide](docs/plugin-bridge.md) (Chinese).

## Mobile PWA & Lock-Screen Push

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/02-lockscreen-push-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/02-lockscreen-push-en-light.webp">
    <img src="docs/images/showcase/02-lockscreen-push-en-light.webp" alt="System lock-screen Web Push notification opening tool approval inside mobile PWA" width="920">
  </picture>
</p>

- **Instant Mobile PWA**: 800ms race non-blocking SWR startup, cross-restart content-hash cache, 7-scenario *"Add to Home Screen"* guide (with in-app WebView escape preserving one-time links), keyboard-aware model search, and session info card (`tok/s` stats, log export, PNG share image, remote toggle).
- **Remote file download & share (`v3.1.6`)**: download remote files directly to your phone or open the system share sheet to send or open them in other apps.
- **Offline status & auto-reconnect (`v3.1.2`)**: when the host is offline, the mobile offline page shows the last-online time with troubleshooting tips and automatically reconnects once the host returns.
- **Lock-screen Web Push**: E2EE `aes128gcm` push works out of the box on iOS (`vapidSubject` defaults to `mailto:support@zen-remote.com` and auto-links your OAuth email). Fires on tool approval (`DSH_PUSH_APPROVAL_GRACE_MS`, default `5s`), `ask_user_question`, and model-called `push_notify` (optional `pushTurnEnd` / `pushSummary`).
- Raw 390×844 mobile screenshots: [Visual Walkthrough](docs/visual-walkthrough.en.md#raw-mobile-ui-screenshots-390844-viewport).

## Security & Configuration

- **E2EE & TOFU identity pinning**: peer traffic is sealed with ephemeral **X25519 + AES-256-GCM** bound to Ed25519 identities; gateways never hold session keys. Local `pinnedPeers` blocks identity changes (`mismatch`) until explicitly trusted.
- **Isolation & boundaries**: unshared sessions are refused at the relay layer; LAN mode (`0.0.0.0`) enforces a private-IP wall (`403 public-direct-forbidden`); admin mutations stay loopback-only; both sides run the same `dsh-zen-remote` version while DSH host versions may differ.
- **Configuration**: all 37 `Config` fields (including live-read gateway `ingress*` fields) and environment variables live in [Configuration Reference](docs/configuration.en.md). State files, anonymous diagnostics (`ZR_TELEMETRY=0` / `DO_NOT_TRACK=1`), and known limitations live in [CLI & Manual Setup](docs/cli-and-setup.en.md#data-state-files--anonymous-diagnostics).

## Documentation Index

| Document | Scope |
| --- | --- |
| [Official Website & Online Docs](https://zen-remote.com/en) | [5-step Quickstart](https://zen-remote.com/en/docs/quickstart), [Self-Hosted Guide](https://zen-remote.com/en/docs/self-hosted-quickstart), and articles |
| [CLI & Manual Setup](docs/cli-and-setup.en.md) | Full CLI subcommands, manual `link:` profile setup, upgrading, uninstall, state files & known limitations |
| [Configuration Reference](docs/configuration.en.md) | All 37 `Config` schema fields (including live-read `ingress*` fields) and environment variables |
| [API & Compatibility](docs/api-and-compatibility.en.md) | Official DSH RPC/HTTP allowlist, `dsh-better-sidebar` (`0.33.x`–`0.35.x`), Plugin Bridge summary |
| [Visual Walkthrough](docs/visual-walkthrough.en.md) | Raw UI install, wizard, device manager, session sharing, mobile 390×844 screenshots & GIF demos |
| [Public Access & Relay Protocol](docs/remote-access.en.md) | Reverse proxy snippets, device roles & pairing, relay protocol, peer networking, security boundaries |
| [Interface Design](docs/interface.md) (Chinese) | Responsive breakpoints, settings & wizard components, mobile safe-area system, compatible plugins |
| [Plugin Bridge Guide](docs/plugin-bridge.md) (Chinese) | Bridge declaration API, WebSocket byte/JSON-frame tunneling, fail-closed `503` contract |
| [Self-Hosted Relay Gateway](gateway-server/README.md) | Docker / Node.js deployment, native TLS, environment variables, web console & `zr-net://` links |
| [Contributing Guide](CONTRIBUTING.md) | Local development, `main` PR workflow, verification checklist, [`AGENTS.md`](AGENTS.md) & [`docs/codebase-map.md`](docs/codebase-map.md) |

## Development & License

```sh
pnpm install && pnpm build && pnpm verify && pnpm test
```

Pull requests target **`main`** ([`CONTRIBUTING.md`](CONTRIBUTING.md)). Licensed under [MIT](LICENSE) and published on [Linux.do](https://linux.do).

Portions derive from [mexiaosqwq/dsh-web-mobile](https://github.com/mexiaosqwq/dsh-web-mobile), [zylzyqzz/dsh-mobile-pwa](https://github.com/zylzyqzz/dsh-mobile-pwa), and [Bernardxu123/dsh-mobile-gate](https://github.com/Bernardxu123/dsh-mobile-gate) (see [NOTICE.md](NOTICE.md)).
