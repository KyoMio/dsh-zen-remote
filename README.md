<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/dsh-zen-remote-horizontal-dark.svg">
    <img src="assets/logo/dsh-zen-remote-horizontal-adaptive.svg" alt="dsh-zen-remote" width="420">
  </picture>
</p>

<p align="center">
  <b>One DeepSeek Harness plugin, three roles — mobile remote control &amp; multi-machine end-to-end encrypted mesh.</b><br>
  Phone remote control opens an iOS/Android PWA from a QR code with no app install, no public IP, and lock-screen Web Push. Multi-machine interconnection mounts remote workspaces in one desktop sidebar and syncs plugin panels such as dsh-better-sidebar across machines through Plugin Bridge. Standalone host pairing still covers a single machine without a gateway.
</p>

<p align="center">
<a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/v/dsh-zen-remote?style=flat-square&color=5B4CF0&logo=npm&label=npm" alt="npm version"></a>
<a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/dm/dsh-zen-remote?style=flat-square&color=0B7285&label=downloads" alt="npm downloads"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0B7285?style=flat-square" alt="MIT"></a>
<a href="https://dsh-plugin.org/plugins/kyomio/dsh-zen-remote"><img src="https://dsh-plugin.org/badges/listed.svg" alt="Listed on dsh-plugin.org"></a>
<a href="https://www.opensourcealternatives.to/item/dsh-zen-remote"><img src="https://www.opensourcealternatives.to/badge-osa.svg" alt="As seen on Open Source Alternatives" height="20"></a>
<br>
<img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.1%20%E2%80%93%200.4.0--alpha.1-4D6BFE?style=flat-square" alt="DeepSeek Harness 0.2.1 – 0.4.0-alpha.1">
<img src="https://img.shields.io/node/v/dsh-zen-remote?style=flat-square&color=339933&logo=nodedotjs&logoColor=white" alt="Node">
<img src="https://img.shields.io/badge/E2EE-X25519%20%2B%20AES--GCM-0D9488?style=flat-square" alt="E2EE X25519 + AES-GCM">
<img src="https://img.shields.io/badge/P2P%20Mesh-UDP%20%2B%20Relay-5B4CF0?style=flat-square" alt="P2P Mesh UDP + Relay">
<img src="https://img.shields.io/badge/PWA-Web%20Push-5A0FC8?style=flat-square&logo=pwa&logoColor=white" alt="PWA + Web Push">
</p>

<p align="center"><a href="https://zen-remote.com/en">Website</a> · <a href="https://zen-remote.com/en/docs/quickstart">Quickstart Docs</a> · <a href="https://zen-remote.com/en/docs/self-hosted-quickstart">Self-Hosted Guide</a> · <a href="CONTRIBUTING.md">Contributing</a> · <a href="README.zh-CN.md">中文文档</a></p>

**What is dsh-zen-remote?** `dsh-zen-remote` is an open-source DeepSeek Harness (DSH) plugin for mobile remote control and multi-machine end-to-end encrypted interconnection. Phone remote control opens a scan-to-open PWA on iOS Safari or Android Chrome with no app install and no public IP, and delivers end-to-end encrypted lock-screen Web Push notifications. Multi-machine interconnection links computers into an end-to-end encrypted virtual mesh. One desktop sidebar mounts remote workspaces alongside local ones, and Plugin Bridge syncs plugin panels such as `dsh-better-sidebar` across machines. You can self-host the open-source relay gateway (`gateway-server/`) or use the official hosted gateway ([zen-remote.com](https://zen-remote.com/en)) for one-click OAuth sign-in, automatic multi-edge selection, and the hosted scan-to-open PWA. Standalone host and client pairing works without a gateway. Install via DSH Plugins (`dsh-zen-remote`) or `npx dsh-zen-remote setup`. MIT licensed.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/01-mobile-pwa-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/01-mobile-pwa-en-light.webp">
    <img src="docs/images/showcase/01-mobile-pwa-en-light.webp" alt="dsh-zen-remote standalone mobile PWA connected to desktop DeepSeek Harness workspaces" width="920">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/arch-mesh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/arch-mesh-light.png">
    <img src="docs/images/arch-mesh-light.png" alt="dsh-zen-remote Peer Mesh and Three-Role Architecture" width="920">
  </picture>
</p>

| Role | Best for | Session sharing | Phone PWA &amp; Push | Needs public IP? |
| --- | --- | --- | --- | --- |
| **Peer Node (`peer`)** | Multiple computers forming a two-way mesh across LANs / NATs, or gateway-served mobile control without public IPs | **Bidirectional** — mounts peers' shared sessions &amp; shares yours | **Via gateway** — scan-to-open PWA &amp; push (official or self-hosted wildcard gateway; no local Host / 3088 setup) | **No** (LAN / UDP hole-punch + E2EE relay) |
| **Host (`host`, default)** | Standalone workstation / server accessed directly from phone &amp; paired desktops without a gateway | Shares chosen sessions outbound (`1 → N`) | Yes (local gateway `:3088` + Web Push) | Optional (Caddy / Tunnel / Proxy / LAN) |
| **Desktop Client (`client`)** | Secondary computer mounting sessions from specific hosts | Connects inbound to up to **8 hosts** (`N → 1`) | No (doesn't bind port `3088`) | No |

| Gateway Web Console (`Studio-Mesh`) | Peer Network Device Manager |
| --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/gateway-console-dark.png"><source media="(prefers-color-scheme: light)" srcset="docs/images/gateway-console.png"><img src="docs/images/gateway-console.png" alt="Gateway Web Console showing Studio-Mesh network and bilateral direct/relay links"></picture> | ![Manage Network Devices modal](docs/images/peer-devices-modal.png) |

<details>
<summary>Watch Official Gateway &amp; Self-Hosted Setup Walkthroughs (animated demos)</summary>

**Official Hosted Gateway (OAuth sign-in + edge selection + pinned remote workspaces)**

<p align="center">
  <img src="docs/images/peer-mesh-official-demo.gif" alt="Official gateway 3-step setup and pinned remote workspaces walkthrough" width="880">
</p>

**Self-Hosted Gateway (console `zr-net://` invite + Advanced options + pinned remote workspaces)**

<p align="center">
  <img src="docs/images/peer-mesh-demo.gif" alt="Self-hosted gateway setup and peer mesh walkthrough" width="880">
</p>

</details>

<details>
<summary>Raw Mobile UI Screenshots (390×844 viewport)</summary>

| Mobile session list | Mobile session view | Session info card | Pairing page |
| --- | --- | --- | --- |
| ![Session list home](assets/home.png) | ![Session page](assets/session.png) | ![Session info card](assets/info.png) | ![Pairing page](assets/pairing.png) |

> Mobile screenshots show a 390×844 viewport in the light theme; both light and dark themes are supported across the gateway console, mobile UI, and pairing page.

</details>

---

## Contents

1. [Install](#1-install)
2. [Pairing &amp; Deployment Modes](#2-pairing--deployment-modes)
   - [Mode A: Peer Node Virtual Mesh (`peer`, Recommended)](#mode-a-peer-node-virtual-mesh-peer-recommended)
   - [Mode B: Standalone Host (`host`, Phone PWA &amp; Point-to-Point)](#mode-b-standalone-host-host-phone-pwa--point-to-point)
   - [Mode C: Desktop Client (`client`, Connect up to 8 Hosts)](#mode-c-desktop-client-client-connect-up-to-8-hosts)
3. [Cross-Device Usage, Official API Coverage &amp; Sidebar Compatibility](#3-cross-device-usage-official-api-coverage--sidebar-compatibility)
4. [Plugin Bridge Protocol](#4-plugin-bridge-protocol)
5. [Mobile PWA &amp; Lock-Screen Push](#5-mobile-pwa--lock-screen-push)
6. [Advanced Settings &amp; Field Reference](#6-advanced-settings--field-reference)
7. [Security Model, Version Tolerance &amp; Known Notes](#7-security-model-version-tolerance--known-notes)
8. [Development &amp; Contributing](#development--contributing)

---

## 1. Install

### Step-by-step UI Install (Recommended, Desktop App & Web UI)

1. Open **Plugins** in the DSH sidebar and click **+ Add plugin** in the top-right corner.
2. Enter **`dsh-zen-remote`** in the package input and click **Install**.
3. When installation completes, click **Enable now**, then **restart the DSH desktop app** (or restart `dsh web`).
4. After restarting, open **Plugins → `dsh-zen-remote`** and scroll down to the **Remote Access & Device Pairing** card to launch the interactive role & network setup wizard.

<p align="center">
  <img src="docs/images/install-plugin.png" alt="DSH Add plugin dialog with dsh-zen-remote" width="760" />
</p>

> The desktop app's `desktop` profile is managed exclusively by the app (`--profile desktop` is refused on the CLI), so always use the UI install above on desktop.

### CLI Install (Headless `dsh web` server)

```sh
dsh plugin --profile web add dsh-zen-remote
# Restart dsh web, or run the interactive CLI wizard directly (installs, starts DSH, and configures in one go):
npx dsh-zen-remote setup
dsh-zen-remote status
```

> Once restarted, `npx dsh-zen-remote setup` lets you pick your CLI language interactively, sign in via OAuth (one-click browser auth on desktop or device code + terminal QR on SSH/headless machines) with automatic relay edge latency probing, or join via a self-hosted `zr-net://` link and print phone QR pairing codes.

<details>
<summary>Advanced: Full CLI subcommands (<code>peer</code> / <code>host</code> / <code>client</code>), manual <code>link:</code> profile setup, upgrading &amp; uninstall</summary>

#### Bundled Headless CLI (`dsh-zen-remote`)

The CLI communicates with the running plugin over a `0600` local IPC socket (`~/.dsh/zen-remote-cli.sock`); Caddy and `cloudflared` remain managed by the plugin process. When `--lang zh|en` or `ZEN_REMOTE_LANG` is not set, interactive `setup` begins with a language picker and supports keyboard navigation (`↑/↓`, `Space`, `Enter`) in TTYs; pass `--yes` with flags for unattended scripts.

```sh
# Peer commands (when role is peer, join via OAuth onboarding or a self-hosted zr-net:// invite)
npx dsh-zen-remote setup --role peer                             # Interactive wizard: language → OAuth (browser / device code) or zr-net:// → edge probe
dsh-zen-remote peer join --oauth-device [--network <id>] [--relay <id|auto>]
dsh-zen-remote peer join --oauth-browser [--network <id>] [--relay <id|auto>]
npx dsh-zen-remote setup --role peer --invite "zr-net://gw.example.com/0123456789abcdef#join-key" [--yes]
dsh-zen-remote peer join "zr-net://gw.example.com/0123456789abcdef#join-key" [--name My-Mac] [--yes]
dsh-zen-remote peer status                                     # nodeId, admission state, peers, paths & RTT (--json)
dsh-zen-remote peer trust <nodeId>                             # explicitly trust a peer's new identity after a mismatch
dsh-zen-remote peer leave [--yes]                              # leave the virtual network

# Host commands (when role is host)
dsh-zen-remote host device pair --device-role web              # mint a phone/browser pairing code + terminal QR (or desktop-client)
dsh-zen-remote host device list                                # list paired devices (--json supported)
dsh-zen-remote host device revoke <id|--all> [--yes]           # revoke one or all paired devices
dsh-zen-remote host ingress start --mode lan                   # configure & start ingress (caddy | cloudflared | external | lan)
dsh-zen-remote host ingress stop [--yes]                       # stop managed Caddy / Cloudflare Tunnel processes
dsh-zen-remote host ingress verify [--no-wait]                 # three-light check + mint web QR & desktop pairing codes
dsh-zen-remote host ingress snippet [--proxy nginx|caddy|lucky] # print reverse-proxy config snippets

# Client commands (when role is client, up to 8 paired hosts)
dsh-zen-remote client pair http://192.168.1.2:3088 --code 12345678 [--name My-Mac]
dsh-zen-remote client list                                     # list paired hosts (up to 8) and connection states
dsh-zen-remote client unpair <hostUrl|entryId|--all> [--yes]   # remove one or all paired hosts

# Diagnostics & Telemetry
dsh-zen-remote status --debug                                  # export redacted diagnostics report
dsh-zen-remote setup --telemetry off                           # opt out during headless setup
dsh-zen-remote telemetry <on|off|status|preview>               # toggle telemetry or inspect recent 20 payloads
```

#### Manual Profile Edit / Local Development (`link:`)

Add the dependency to the profile's `package.json` (`~/.dsh/profiles/desktop` for the desktop app, `~/.dsh/profiles/web` for the web service) and append `"dsh-zen-remote"` to the `dsh.profile.bundles` array:

```jsonc
// ~/.dsh/profiles/desktop/package.json
{
  "dependencies": {
    "dsh-zen-remote": "^3.1.7"        // for local development: "link:/path/to/dsh-zen-remote"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-zen-remote"]
    }
  }
}
```

```sh
cd /path/to/dsh-zen-remote && pnpm install && pnpm build
cd ~/.dsh/profiles/desktop && pnpm install
# For a link: checkout, `pnpm install && pnpm build` builds `lib/` and installs `web-push` for the gateway subprocess.
```

#### Upgrading &amp; Uninstall

- **Upgrading with HMR on**: remove `dsh-zen-remote` first, then install the new version (`dsh plugin --profile <name> remove dsh-zen-remote` → `add dsh-zen-remote`, or Uninstall → Add in the Plugins page).
- **DSH 0.2.1-alpha.3+ profile reset**: `dsh --profile <name> --from-default-profile <template>` replaces an existing custom profile with a fresh copy; back up `~/.dsh/profiles/<name>` first.
- **Upgrading from 1.x**: since 2.0.0 the composition layer is a single row (`dsh-zen-remote`). Remove legacy `dsh-zen-remote-gateway`, `dsh-zen-remote-push`, or manual `dsh-push.mjs` lines from `cordis.patch.yml`. Existing `~/.dsh/lan-gate.config.json` and paired devices carry over automatically.
- **Uninstalling**: click **Uninstall** on the `dsh-zen-remote` plugin page and restart. To wipe pairing and share state too, delete `~/.dsh/lan-gate-state.json`, `~/.dsh/lan-gate.config.json`, and `~/.dsh/zen-remote-state.json`.

</details>

---

## 2. Pairing &amp; Deployment Modes

Open **Plugins → `dsh-zen-remote`** in DSH. The **Remote Access &amp; Device Pairing** overview card sits at the top of the page (or run `npx dsh-zen-remote setup` on a headless server).

![Remote Access & Device Pairing overview card on the plugin detail page](docs/images/wizard-overview.png)

### Mode A: Peer Node Virtual Mesh (`peer`, Recommended)

Link multiple computers across LANs, home routers, and NATs into one bidirectional mesh — **zero public IPs on member computers** and **no per-machine pairing codes**, with Phone / Browser PWA and lock-screen push served cleanly through the connected gateway without configuring per-machine Host tunnels or port forwarding.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/05-scan-and-go-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/05-scan-and-go-en-light.webp">
    <img src="docs/images/showcase/05-scan-and-go-en-light.webp" alt="Scan-to-open mobile PWA with direct-first and encrypted relay fallback without public IP setup" width="920">
  </picture>
</p>

> [!TIP]
> Don't want to maintain a server? Try the official gateway service -> [zen-remote.com](https://zen-remote.com/en) for one-click sign-in, automatic multi-edge selection, and scan-to-open phone PWA without a public IP. See the [5-step Quickstart](https://zen-remote.com/en/docs/quickstart).

#### 1. Option A: Official Gateway Service (No Server Needed)

- **One-click OAuth sign-in**: use browser one-click authorization in the DSH setup wizard or CLI (`--oauth-browser`), or device code plus terminal QR (`--oauth-device`) on SSH and headless machines. Sign-in state and your selected edge persist across restarts with automatic background refresh-token renewal (keeping sessions intact across brief outages or rate limits).
- **Multi-edge latency selection**: probes available relay edges (preferring host-side direct HTTPS probes that bypass browser/system proxies) and joins the lowest-latency node while avoiding proxy/VPN egress mismatches when advertised by the relay edge, with manual switching supported anytime.
- **Scan-to-open Hosted PWA (no public IP or reverse proxy)**: generate a one-time QR code or pre-authorized link from DSH or the gateway console to open directly on your phone. Connections try peer-to-peer first and use encrypted relay when direct access is unavailable or DSH itself listens over HTTPS, with optional manual approval (`hostedAutoApproveSameAccount` in **Advanced Options**, on by default). After adding to the iOS home screen, opening the PWA within 7 days transfers your login automatically for long-term persistence, and `peer` mode keeps standalone Host ingress/pairing UI hidden.
- **End-to-end encrypted**: uses the same X25519 + AES-256-GCM encryption as self-hosting; neither the gateway nor relay edges hold session keys.

#### 2. Option B: Self-Hosted Relay Gateway (`gateway-server/`, Once per Team or Self)

> [!IMPORTANT]
> `gateway-server/` lives in this repository for source co-maintenance and is **excluded from the `dsh-zen-remote` npm package**. Deploying it is only needed if you self-host a `peer` virtual network (`host` and `client` modes work standalone without it). The open-source gateway has no external OAuth server; join with a `zr-net://` invite link, a gateway account, or manual approval.

```sh
docker build -t zr-gateway ./gateway-server

docker run -d --name zr-gateway \
  --restart unless-stopped \
  -p 19393:19393/tcp \
  -p 19393:19393/udp \
  -p 19394:19394/udp \
  -e ZR_GATEWAY_PUBLIC_URL=https://zr.example.com \
  -v zr-gateway-data:/data \
  -v $(pwd)/certs:/certs \
  zr-gateway
```

- **First boot**: check `docker logs zr-gateway` for the one-time initial password of `admin@local`, sign in at `http://<host>:19393/`, create a virtual network, and generate and copy a `zr-net://…` invite link.
- **Native TLS, wildcard mobile PWA tunnel & hot updates** (wildcard mobile access requires plugin 3.1.0 and gateway 0.2.6 or later): supports single-port built-in HTTPS/WSS on `19393/tcp`, **1 wildcard HTTPS certificate enabling scan-to-open phone PWA across every joined peer** (auto-locking base domain from built-in cert + standalone Device Detail `Mobile access` card for custom subdomains & `?grant=` QR links), container hot-updates with 15s automatic rollback, five-state member admission (`pending` / `authorized` / `paused` / `mismatch` / `revoked`), dual-UDP STUN coordination (`19393/udp` + `19394/udp`), and gateway-pushed direct RTT caps (`peerDirectMaxRttMs`). See [`gateway-server/README.md`](gateway-server/README.md).

#### 3. Join from DSH UI or Headless CLI

In **Plugins → `dsh-zen-remote` → Start Setup Wizard → Step 1**, select **Peer Node (`peer`)**:

1. **Step 2 — Choose how to join**:
   - **Official Gateway (OAuth Sign-In)**: sign in with one click in your browser (or via device code on headless machines), pick your network, and probe the best relay edge automatically.
   - **Self-Hosted Paste Invite Link (`zr-net://…`)**: paste the link from your gateway console (`?tls=0` for plaintext gateways; `#join-key` is optional when manual approval is enabled; legacy `zr-nets://` and `zr-net+insecure://` links still parse). Expand **Advanced split-fill** to enter Gateway URL, 16-hex Network ID, and optional join passphrase separately.
   - **Self-Hosted Gateway Account**: enter the gateway URL, email, and password (used strictly in memory to list permitted networks — never saved to disk), pick a network, and click **Sign In &amp; Join**.
   - **Manual Approval**: if required by the network, the wizard waits in *"pending approval"* and activates automatically once an admin approves the device.
2. **Step 3 — Verify &amp; Auto-Mount**: once all three lights (**Local identity ready**, **Network admission**, **Peer discovery &amp; session sync**) turn green, online peers' remote-enabled sessions mount automatically at the top of your sidebar under **Remote workspaces** (clean workspace title + host pill + pulsing status dot) — and sessions you share appear in theirs.
3. **Day-to-Day Peer &amp; Mobile PWA Controls**:
   - The overview card shows **Network &amp; Peer Interop** (`Mounted X / M remote devices`, live `LAN Direct` vs `Gateway Relay` counts) alongside your gateway-backed **Phone / Browser Access (PWA)** panel (or synced setup link if your self-hosted gateway still needs a wildcard cert) and **Advanced Options** (including **Plugin Bridge** and permission toggles), without cluttering the UI with standalone Host listener/pairing forms.
   - Click **Manage Network Devices** to inspect each peer's path (**LAN Direct**, **P2P Direct**, **Gateway Relay**, **Offline**, **Identity Anomaly**) and RTT (`ms`), toggle **Mount Sessions / Ignore** per peer, trigger a **Re-probe**, or explicitly **Trust New Identity** after a local TOFU `mismatch` block.

**Official Hosted Gateway (recommended, 3 steps)**

| Step 1: Choose Official Remote &amp; Sign In | Step 2: Pick Network &amp; Fastest Edge | Step 3: Connected &amp; Edge Selection |
| --- | --- | --- |
| ![Official Step 1: Choose Official Remote and start OAuth sign-in](docs/images/wizard-official-step1.png) | ![Official Step 2: Select network and edge relay](docs/images/wizard-official-step2.png) | ![Official Step 3: Connected network and multi-edge latency selection](docs/images/wizard-step3-verify-pair.png) |

**Self-Hosted Gateway (`zr-net://`, 3 steps)**

| Step 1: Copy Invite from Console | Step 2: Expand Advanced Options &amp; Pick Peer | Step 3: Paste `zr-net://` Invite &amp; Join |
| --- | --- | --- |
| ![Self-hosted Step 1: Generate zr-net:// invite in gateway console](docs/images/gateway-console.png) | ![Self-hosted Step 2: Expand Advanced & Self-Hosted Options and select Peer Node](docs/images/wizard-step1-role-path.png) | ![Self-hosted Step 3: Paste zr-net:// invite and join network](docs/images/wizard-step2-peer-join.png) |

```sh
# Headless server one-liners (OAuth or self-hosted invite)
npx dsh-zen-remote setup --role peer
dsh-zen-remote peer join --oauth-device
npx dsh-zen-remote setup --role peer --invite "zr-net://gw.example.com/0123456789abcdef#join-key"
dsh-zen-remote peer status         # nodeId, admission state, peer paths & RTT (--json)
```

#### 4. Transport Paths &amp; End-to-End Blind Relay

| Priority | Path | How it works |
| --- | --- | --- |
| **1st** | **LAN Direct (`lan`)** | Direct socket on shared local subnets (excludes CGNAT `100.64.0.0/10` tunnel ranges from misdetection as LAN) |
| **2nd** | **UDP Hole-Punch P2P (`p2p`)** | IPv4 + IPv6 dual-stack UDP hole-punching coordinated via the gateway's dual UDP STUN ports (`19393/udp` + `19394/udp`) with adaptive sliding-window ARQ |
| **3rd** | **E2EE Gateway Relay (`relay`)** | **1-second seamless fallback** if direct setup doesn't land (or if measured direct RTT stays above the gateway's `peerDirectMaxRttMs` cap); background **3s → 8s → 25s** re-probe upgrades back automatically |

- **End-to-end encrypted relay**: traffic between peers is sealed with per-session ephemeral **X25519 + AES-256-GCM** bound to each machine's Ed25519 identity. Relayed DATA frames have a 28-byte cleartext routing header and an encrypted payload. The handshake exposes public keys and node/network identifiers; the control plane sees membership, relay assignment, and connection metadata. Neither the gateway nor relay edges hold session keys or can read session content.

---

### Mode B: Standalone Host (`host`, Phone PWA &amp; Point-to-Point)

Choose **Act as Server (`host`)** in Step 1 if you only need phone/browser access or direct `1 → N` pairing without running a virtual-network gateway:

| Access method | Best for | What the wizard automates |
| --- | --- | --- |
| **Managed Caddy (Recommended)** | Public IP / port forwarding + domain on Cloudflare | Downloads prebuilt `Caddy + caddy-dns/cloudflare`, issues/renews TLS certs via DNS-01 (`127.0.0.1:3088`) |
| **Existing Reverse Proxy** | Already running Nginx, Caddy, or Lucky | Generates proxy snippets + one-click `trustedProxies` registration ([manual guide](docs/remote-access.en.md)) |
| **Cloudflare Tunnel** | No public IP / no port forwarding + domain on Cloudflare | Downloads `cloudflared`, creates/reuses tunnel, configures CNAME, and starts tunnel (`127.0.0.1:3088`) |
| **LAN / Tailscale Direct** | Same Wi-Fi / LAN or shared Tailscale network | Auto-detects LAN / Tailscale IPv4 and binds `0.0.0.0:3088` behind the built-in **private-IP wall** (`403 public-direct-forbidden`) |

In Step 3, verify connectivity and open **Pair Phone / Browser (QR)** to scan &amp; install the PWA, or switch to **Pair Desktop Client** to mint an 8-character pairing code.

---

### Mode C: Desktop Client (`client`, Connect up to 8 Hosts)

Choose **Desktop Client (`client`)** on a secondary DSH computer (or run `dsh-zen-remote client pair <hostUrl> --code <8-char-code>`) to mount remote-enabled sessions from specific hosts without exposing a local gateway:

- Pair up to **8 hosts** by default (adjustable via `maxServers` `1..64` or `LAN_GATE_MAX_SERVERS`).
- Remote workspace groups appear **first** in the sidebar (before local workspaces, **in pairing order**), grouped under a collapsible **Remote workspaces** header with online count, inline host pills, and pulsing status dots (no offline text), followed by a **Local workspaces** divider when local workspaces also exist; duplicate host names auto-number (`Name-1`, `Name-2`).
- Model catalogs, connection badges, read-only banners, plugin bridges, and file uploads stay strictly isolated per `serverId`.

---

## 3. Cross-Device Usage, Official API Coverage &amp; Sidebar Compatibility

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/03-native-remote-workspaces-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/03-native-remote-workspaces-en-light.webp">
    <img src="docs/images/showcase/03-native-remote-workspaces-en-light.webp" alt="Multiple remote workspaces mounted directly into the official DeepSeek Harness native sidebar" width="920">
  </picture>
</p>

| | **Web App Device (Phone / Tablet / Browser)** | **Peer Node / Desktop Client (Another DSH Computer)** |
| --- | --- | --- |
| Visible sessions | **All** sessions on the host | **Only** sessions with remote access enabled on the serving machine (enforced server-side) |
| Credential | Long-lived HttpOnly cookie | **Peer**: Ed25519 TOFU identity + ephemeral X25519 session key<br>**Client**: `Bearer` device token in `~/.dsh/zen-remote-state.json` |

### Session Sharing Controls &amp; Lifecycle

Remote access is toggled per session (or automatically for new sessions when `autoShareNewSessions` is enabled) from four places:
1. **Sidebar `"…"` menu** → **Enable / Disable remote**
2. **Session title bar** → globe icon (shows remaining idle time on hover; green dot = active remote viewer)
3. **Phone session info card (`ⓘ`)** → **Remote access** toggle
4. **Plugin settings page** → shared sessions list (close individually or all at once)

Shared sessions auto-close remote access after **48 hours** (`idleHours`) of inactivity (running or waiting sessions never sleep). Unshared or revoked sessions disappear from remote sidebars automatically, and any currently open tab displays a *"remote closed"* banner until re-enabled.

| Enable from sidebar menu | Remote-closed banner |
| --- | --- |
| ![Enable remote from sidebar](docs/images/host-share-menu.png) | ![Remote closed banner](docs/images/client-remote-closed.png) |

<p align="center">
  <img src="docs/images/mobile-info-remote.png" alt="Remote access toggle inside the phone session info card" width="280"><br>
  <sub>Remote access toggle inside the phone session info card (<code>ⓘ</code>)</sub>
</p>

### Supported Official DSH Interfaces

Every remote RPC/stream/HTTP route is guarded by a strict **per-method allowlist** (`src/relay-access.ts` + `src/fetch-route-intercept.ts`) rather than generic parameter scanning:

| Surface | Supported Official DSH Interfaces | Isolation &amp; Notes |
| --- | --- | --- |
| **Sessions, Queue &amp; Subagents** | `session/follow`, `events` / `page`, `projections`, `list`, `control`, `search`, `create`, `fork`, `rename`, `selectModel`, `modelCatalog`, `prompt`, `cancel`, `updateQueue`, `resumeQueue`, `attachment`, `sessionFeedback/record`, remote read/unread sync; `/side` sidechat &amp; `sidechat/fork\|archiveUnused`; `subagents/prompt`, `selectModelByUser`, image upload, `interruptByUser` / `interruptByParent`; `$zr/events` (approval &amp; question forwarding); `workspace/follow`, `pinSession`, `unpinSession`, `archiveSession`, `unarchiveSession`, `insertSessionBefore` | Global streams/lists (`list`, `search`, `follow`, `control`, `@` candidates) are row-filtered by the share table; `dsh-session:` references in prompts, queue edits, and slash commands are validated server-side; `modelCatalog` isolates per-server groups and clears host `failures`; in-memory warm cache and negotiated gzip accelerate session reopening |
| **Workspace Files, Diffs &amp; Previews** | `workspaceFiles/list`, `changes`, `read`, `readBytes`, `stat`, `search`; `officeKit/render` &amp; `officeToPdf/render` (server-side LibreOffice PDF preview); HTTP `/api/changes.summary`, `/api/changes.diff`, `/api/session/uploadFileBinary`, `/api/file` (inline Markdown images/media) | Host-local OS actions (`/api/session.export`, `/api/changes.open`, `/api/present.open`, `/api/present.host`) are intentionally disabled/hidden in remote sessions |
| **Server Terminal** | `terminal/attach` (0.2.2+ full-duplex PTY), `watch`, `environment`, `shells`, `create`, `write`, `resize`, `rename`, `close`, `follow`, `list`, `retain`, `handBack` | Runs on the serving machine as its OS user; closing remote access on a session terminates its remote terminal streams immediately |
| **Forge Panel &amp; Worktree UI (Git / PR / Worktree)** *(DSH 0.2.2+)* | All session-scoped `forgePanel/*` &amp; `worktreeUi/*` (0.4.0+) endpoints (`follow`, `branches`, `diffBases`, `localCommits`, `localDiff`, `localText`, `localWrite`, `setAutoMerge`, `changeRequest*`, `*Worktree`, `worktreeBases`, `worktreeCleanup`, `stopCreation`, `continueInProject`, `review*`, `merge`, …) + global `forgePanel/changeRequestStates` stream | PR badge stream is filtered per workspace/session; older DSH hosts degrade gracefully without breaking core chat |
| **Goals, Commands, Presets &amp; Interactive Tools** | `goals/get\|create\|edit\|complete\|pause\|resume\|clear`; `commands/list\|execute`; `agentPresets/list\|read\|select\|composed\|label`; `sessionReferenceResolver/candidates`; `userQuestions/answer\|attachWait`; `actionCards/act`; `toolResults/watch`; `agentTeams/setEnabled`; `pluginRecommendations/describe`; `job/list\|follow\|kill`; `skills/list`; `messageFeedback/*`; `schedule/list`; `execHostOption/*` (0.3 session-scoped `state`/`setSelection`/`clearSelection`, formerly `environmentOption/*`, removed in 0.4; handle-scoped `listDirectories` is retained in both 0.3 and 0.4) *(remote execution environments, DSH `0.2.3-alpha.4+`, gated by `allowRemoteEnvironments` and the zero-share gate; 0.4 added host-level `watchHosts`/`connect`/`createWorkspace`, which remain local and are not forwarded)* | When at least one session is shared, `agentPresets` exposes the serving machine's preset roster/YAML; when zero sessions are shared, `agentPresets/list` returns empty and `read` refuses. `allowRemoteEnvironments` defaults to OFF and is toggled in **Advanced Options** so paired desktops can view/switch the host's configured SSH/remote execution environments |

DSH `0.3.0-rc.1` removed experimental message rewind. Only older hosts with the `rewind` service can perform a rewind. Existing rewound sessions remain accessible.

### `dsh-better-sidebar` Compatibility

`dsh-zen-remote` ships a dedicated built-in adapter (`src/adapters/dsh-better-sidebar/`) for **`dsh-better-sidebar`** (covering 17 versions from `0.25.0` through `0.36.0`) with wire-surface digest matching, so compatible releases bridge automatically without requiring `dsh-zen-remote` updates on every minor patch:

- **Bridged surfaces**: `/sidebar/api/*` (file browser, editor, Git graph/history, tasks, sidechat), `selection.translate`, `/sidebar/file`, `/sidebar/sidechat-image`, `/sidebar/archive`, `/sidebar/upload`, `/sidebar/write`, `/sidebar/html` preview, plus version-specific WebSocket feeds (`/sidebar/ws/agent-opens`, `/sidebar/ws/fs-watch`, and frame-rewritten `/sidebar/ws/sidechat`). Starting with `0.34.0-alpha.4`, side chats use DSH directly and the plugin’s own side-chat routes are no longer forwarded.
- **Safety boundaries**: classified as whole-machine data (this adapter defaults to **ON**, including file writes and Git operations. Share only with trusted devices. Explicit choices in **Advanced Options → Plugin Bridge** take precedence); strips client-supplied `cwd` server-side so paths always resolve from the verified session; blocks `open.external` and workspace-scoped `clues.*` routes in remote sessions; keeps `/sidebar/bundle` local.
- **Unbridged fallback**: if `dsh-better-sidebar` is on an unsupported version or consent is disabled, its host-file panels return fail-closed `503` rather than silently reading your local machine's disk.

---

## 4. Plugin Bridge Protocol

Third-party DSH plugins whose session panels query their own backend routes on DSH's `webServer` can work seamlessly across remote sessions via the **Plugin Bridge Protocol** — **without taking any runtime dependency on `dsh-zen-remote`**.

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

### How It Works

1. **Two Integration Paths**:
   - **Cooperative Declaration (Recommended for plugin authors)**: inject the optional `zenRemote` service (`ctx.inject(['zenRemote'], ...)`) and call `bridge.bridge({ plugin, version, routes })` with types imported from `dsh-zen-remote`. Supports `GET`/`HEAD`/`POST`/`PUT`/`PATCH`/`DELETE`, `stream`, `upgrade: true` (WebSocket byte or JSON-frame tunneling), `prefix: true`, `locator` (`query` / `path-segment` / `json-body`), `deny: true` (block local-only routes remotely), and `rewriteIds` (`true` or `{ fields }`). When `dsh-zen-remote` is not installed, `inject` simply never fires.
   - **Built-in Pluggable Adapters (`src/adapters/`)**: maintained inside `dsh-zen-remote` for existing uncooperative plugins (such as `dsh-better-sidebar`); cooperative declarations always take precedence over adapters.
2. **Handshake Digest Verification**: at connect time, both machines exchange `{ plugin, version, digest16 }` (a 16-hex SHA-256 of the normalized declaration). Both ends must match on plugin name, exact version, and declaration digest.
3. **Session vs. Whole-Machine Scope**:
   - `scope: 'session'` — authorized automatically per request against the share table.
   - `scope: 'server'` — the host owner manages machine-wide access per plugin in **Settings → Plugin Bridge**. Only `dsh-better-sidebar` defaults to **ON**. All others default to **OFF**.
4. **Fail-Closed Guarantee**: any failure (`not-on-server`, `version-mismatch`, `declaration-mismatch`, `consent-off`, `route-denied`, `bad-query`, `offline`, etc.) returns a uniform `503` (`x-zen-remote: unbridged`) — remote panels **never** fall back to local machine data.

See the full specification in [Plugin Bridge Guide](docs/plugin-bridge.md).

---

## 5. Mobile PWA &amp; Lock-Screen Push

Both `peer` (gateway-backed) and `host` (standalone local `:3088`) provide the full mobile web experience and Web Push engine cleanly for their own topology:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/02-lockscreen-push-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/02-lockscreen-push-en-light.webp">
    <img src="docs/images/showcase/02-lockscreen-push-en-light.webp" alt="System lock-screen Web Push notification opening tool approval inside mobile PWA" width="920">
  </picture>
</p>

- **Mobile App Shell &amp; Instant Cached Reopen**: two-level page stack (session list home + session page with edge swipe-back and Android back-gesture support, a unified launch screen with an 800ms race non-blocking SWR launch and 12s slow-load retry state, cross-restart content-hash plugin/chunk caching, and an in-session *"New version available / Refresh"* banner). Includes auto-discovered plugin home chips, direct top-bar Settings button with a standalone Install Guide button on eligible mobile browsers, remote-first workspace pills &amp; pulsing dots, compact mobile composer with the model search sheet pinned above the soft keyboard, camera/file attachment uploads, and a session info card (6-tile stats with `tok/s` output speed, log export, rename, fork, archive, one-tap full-conversation PNG share image, and remote access switch). Opening the gateway home page in a mobile browser shows a 7-scenario *"Add to Home Screen"* guide (with iOS &amp; iPadOS 13+ Safari detection, in-app WebView escape preserving one-time links in WeChat, QQ, Feishu, DingTalk, Xiaohongshu, Douyin, Weibo, Facebook, Instagram, Line, and generic Android WebView, copy-link, and *"Continue in browser"*).
- **Scan-to-Open PWA via Gateway (`peer`, Official or Self-Hosted Wildcard Gateway)**: generate a one-time QR code or pre-authorized `?grant=` link from DSH or the gateway console's **Device Detail → Mobile access** card to open the PWA on your phone with zero per-machine public IPs, port forwarding, or per-desktop reverse proxies. Uses peer-to-peer direct connections first with encrypted relay fallback when direct access is unavailable or DSH itself listens over HTTPS, transfers your login automatically for long-term persistence when you open the iOS home-screen PWA within 7 days of adding it, and lets you toggle auto-approve vs desktop manual confirmation. If you want zero dependency on any external gateway for one computer, switch to standalone `host` mode.
- **Lock-Screen Web Push** *(end-to-end encrypted `aes128gcm`; `vapidSubject` defaults to `mailto:support@zen-remote.com` and auto-links your OAuth email so iOS push works out of the box, with a Settings status badge and foreground in-app reminders when browser push is unavailable; tapping a notification navigates directly to the corresponding session route using a sanitized safe path; toggle `pushEnabled` globally, pause/resume notifications per paired device in settings, or enable `pushSessionName` to prepend `Session: <name>`)*:
  1. **System-triggered (always active when `pushEnabled` is on, never suppressed by debounce)**:
     - **Tool waiting for approval**: pushes *"DSH needs your approval"* after `DSH_PUSH_APPROVAL_GRACE_MS` (default `5s` so fast auto-approvers handle it without buzzing your phone).
     - **`ask_user_question` waiting for input**: pushes *"DSH is waiting for your answer"*.
  2. **Model-triggered (`push_notify` tool)**: called by the agent when you asked to be notified on completion or when it hits a blocker requiring your decision (ordinary turn ends stay silent unless `pushTurnEnd` is turned on; `pushSummary` appends up to 120 chars of the final reply).

---

## 6. Advanced Settings &amp; Field Reference

Day-to-day setup, device management, and permission switches (`allowRemoteEnvironments`, `hostedAutoApproveSameAccount`, **Plugin Bridge**) are handled in the **Remote Access &amp; Device Pairing Wizard** and its **Advanced Options** modal (or `npx dsh-zen-remote setup`). To fine-tune individual low-level fields, click `dsh-zen-remote` a second time under **Included components** on the plugin detail page.

<details>
<summary>Expand full configuration field reference table &amp; environment variables</summary>

Each field resolves in order: **environment variable &gt; plugin row settings &gt; `~/.dsh/lan-gate.config.json` &gt; default**, with two exceptions: `targetPort` skips `~/.dsh/lan-gate.config.json` (env/row only), and client-UI fields (`turnFoldDesktop`, `keyboardLiftRatio`, `keyboardLiftMaxPx`, `keyboardSafetyPadPx`, `maxUploadBytes`) are plugin-row-only. Saving a field that requires a gateway/push restart reloads the plugin row automatically without restarting DSH.

| Field | Default | What it does |
| --- | --- | --- |
| `role` | `host` | `peer` joins an official or self-hosted virtual network (cross-machine mesh + gateway-backed mobile PWA &amp; push); `host` runs standalone local gateway (`:3088`) + push + direct pairing; `client` connects to paired hosts only |
| `serverName` | computer name | **Device name** (≤ 40 chars): sidebar group title on a serving machine, registered name on a client (renaming on a client broadcasts one-way to paired servers) |
| `port` | `3088` | Gateway port; retries upward (up to `+20`) if occupied |
| `host` | `127.0.0.1` | Gateway bind address (`127.0.0.1` for local proxy/tunnel, `0.0.0.0` for LAN/Tailscale direct) |
| `targetPort` | *(auto)* | Local DSH Web UI port; leave empty to auto-discover |
| `rateLimit` | `120` | Per-minute cap on unpaired requests per client IP |
| `trustedProxies` | empty | Comma-separated trusted proxy IPs when the reverse proxy runs on another machine |
| `vapidSubject` | `mailto:support@zen-remote.com` | Web Push contact. The built-in default is routable and works for iOS out of the box; override with your own `mailto:` or `https://` URL if needed |
| `lang` | `auto` | Gateway &amp; notification language: `auto` (browser `Accept-Language`), `zh`, or `en` |
| `pushEnabled` | on | Master switch for session notifications; off stops automatic pushes and unregisters `push_notify` |
| `pushSessionName` | off | Prepend `Session: <name>` to notification bodies |
| `pushTurnEnd` | off | Also push when ordinary turns finish (approvals/questions always push) |
| `pushEvents` | `agent/turn-stopping` | Comma-separated events treated as turn end when `pushTurnEnd` is on |
| `pushDebounceMs` | `15000` | Minimum interval (ms) between automatic pushes |
| `pushSummary` | off | Include up to 120 chars of the final reply in notification bodies |
| `pushTool` | on | Register the model-callable `push_notify` tool |
| `idleHours` | `48` | Idle-sleep window in hours for shared sessions; range `(0, 8760]` |
| `maxServers` | `8` | Paired host limit (`1..64`, live read; env `LAN_GATE_MAX_SERVERS` outranks). In `peer` mode, remote mounts are bounded by `min(maxPeers - 1, maxServers)` |
| `logLevel` | `info` | Logging threshold (`info` / `debug` / `warn`, live read; env `LAN_GATE_LOG_LEVEL` outranks) |
| `autoShareNewSessions` | off | Automatically enable remote access on newly created sessions |
| `hideInactiveRemoteWorkspaces` | on | Hide remote workspace groups with no active shared sessions from the sidebar and mobile filter drawer (all workspaces remain available when creating a new session) |
| `hostedAutoApproveSameAccount` | on | Auto-approve gateway QR / `?grant=` mobile sign-ins in `peer` mode without waiting for a desktop approval click |
| `allowRemoteEnvironments` | off | Allow paired desktops to inspect and switch this host’s remote execution environments. The switch appears only when DSH `0.2.3-alpha.4+` has the execution host service enabled. Hiding it preserves the saved setting. |
| `telemetryEnabled` | on | Anonymous diagnostics. Set `ZR_TELEMETRY=0` or `DO_NOT_TRACK=1` to disable reporting before startup. |
| `pluginBridgeConsent` | `{}` | Whole-machine data consent map (`pluginName -> boolean`) for the Plugin Bridge |
| `serverUrl` / `deviceToken` | empty | Legacy single-server client fields, auto-migrated into `~/.dsh/zen-remote-state.json` on first start |
| `turnFoldDesktop` | off | Enable turn-process folding on desktop widths as well as mobile |
| `keyboardLiftRatio` / `keyboardLiftMaxPx` / `keyboardSafetyPadPx` | `0.42` / `400` / `15` | Soft-keyboard lift calibration fallback |
| `maxUploadBytes` | `20 MiB` | Mobile composer attachment upload cap (separate from the `500 MiB` relay attachment upload cap) |

Legacy environment variables (outrank row settings): `LAN_GATE_PORT`, `LAN_GATE_HOST`, `LAN_GATE_TARGET_HOST`, `LAN_GATE_TARGET_PORT`, `LAN_GATE_TARGET_PROTOCOL` (`LAN_GATE_TARGET_HOST` and `LAN_GATE_TARGET_PROTOCOL` are auto-detected from the host `webServer` when unset, including loopback HTTPS upstreams), `LAN_GATE_RATE_LIMIT`, `LAN_GATE_TRUSTED_PROXIES`, `LAN_GATE_VAPID_SUBJECT`, `LAN_GATE_LANG`, `LAN_GATE_LOG_LEVEL`, `LAN_GATE_MAX_SERVERS`, `LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT`, `DSH_PUSH_ENABLED`, `DSH_PUSH_SESSION_NAME`, `DSH_PUSH_TURN_END`, `DSH_PUSH_EVENTS`, `DSH_PUSH_DEBOUNCE_MS`, `DSH_PUSH_SUMMARY`, `DSH_PUSH_TOOL`, `DSH_PUSH_LANG`, `DSH_PUSH_APPROVAL_GRACE_MS`, plus telemetry / official pairing origin controls `ZR_TELEMETRY`, `DO_NOT_TRACK`, `ZR_OFFICIAL_PAIRING_ORIGIN`.

</details>

---

## 7. Security Model, Version Tolerance &amp; Known Notes

- **End-to-end encrypted peer mesh &amp; TOFU identity pinning**: peer-to-peer session traffic uses ephemeral **X25519 + AES-256-GCM** ciphers (forward-secret, bound to Ed25519 signatures); neither the gateway nor relay edges hold decryption keys. Each node derives a self-certifying `nodeId` from its public key and pins peers locally (`pinnedPeers`): even a gateway-side credential reset stays blocked (`mismatch`) until explicitly trusted on each peer machine.
- **Trusted client &amp; strict session isolation**: paired desktop clients/peers run remote terminals and file previews as the serving machine's OS user, while unshared sessions are filtered and refused at the relay layer. In LAN mode (`0.0.0.0`), the gateway's private-IP wall rejects unproxied public internet IPs (`403 public-direct-forbidden`), and admin/wizard mutations stay loopback-only.
- **Version tolerance**: both sides must run the same `dsh-zen-remote` version; DSH host versions may differ (interface fingerprints are compared at handshake and degrade only mismatched panels).

In depth: [Public Access &amp; Relay Protocol](docs/remote-access.en.md) · [Interface Design](docs/interface.md) · [Plugin Bridge Guide](docs/plugin-bridge.md) · [Self-Hosted Gateway](gateway-server/README.md)

<details>
<summary>Expand state files &amp; known limitations</summary>

**Data &amp; state files**
- Pairing state lives in `~/.dsh/lan-gate-state.json`; the unified state file `~/.dsh/zen-remote-state.json` (`0600`) stores local `serverId`, `sessions` share table, `servers` list, peer state (`peerIdentity`, `peerNetwork`, `pinnedPeers`), and diagnostic preferences and salt (`telemetryOptOut`, `telemetryPrompted`, `telemetrySalt`); managed Cloudflare tokens live in `0600` files under `~/.dsh/zen-remote-ingress/`.
- **Anonymous diagnostics** are on by default. The plugin can report directly to the official service from startup, even in standalone mode or with a self-hosted gateway. Reports include a monthly rotating ID, versions, platform, role, connection type, feature flags, resource count ranges, daily action counts, setup steps and error codes. They exclude session text, paths, domains and account details. See the [Privacy Policy](https://zen-remote.com/en/legal/privacy). Inspect the last 20 attempts, including failures, in Settings or with `dsh-zen-remote telemetry preview`. Turn reporting off in Settings or with `dsh-zen-remote telemetry off`. Set `ZR_TELEMETRY=0` or `DO_NOT_TRACK=1` before first launch to opt out.

**Known limitations**
- With multiple DSH windows open simultaneously on a client, active-session detection may occasionally dismiss a closed session early.
- Switching between different servers or recreating a workspace with the same ID requires reloading the client page once.
- "Export session" and server-local OS dialogs ("Reveal in Finder" / "Open in app") are hidden in remote sessions.
- DSH's own Settings RPCs are loopback-only by upstream design, so plugin settings must be edited on the machine running DSH rather than through a remote browser.

</details>

---

## npm Downloads

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/dt/dsh-zen-remote?style=flat-square&color=0B7285&label=total%20downloads&logo=npm&logoColor=white" alt="npm total downloads"></a>
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/dm/dsh-zen-remote?style=flat-square&color=5B4CF0&label=monthly%20downloads" alt="npm monthly downloads"></a>
</p>

<p align="center">
  <a href="https://npm-history.com/#dsh-zen-remote">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://npm-history.com/api/svg?packages=dsh-zen-remote&theme=dark" />
      <source media="(prefers-color-scheme: light)" srcset="https://npm-history.com/api/svg?packages=dsh-zen-remote" />
      <img alt="npm Weekly Download History" src="https://npm-history.com/api/svg?packages=dsh-zen-remote" />
    </picture>
  </a>
</p>

## Development &amp; Contributing

Want to build from source, run the test suite, or contribute a fix? Pull requests target **`main`** by default — see [`CONTRIBUTING.md`](CONTRIBUTING.md) for full branch, issue, and PR guidelines.

```sh
pnpm install      # install dependencies (Node >= 24 for full test suite)
pnpm build        # build lib/ (gitignored; built automatically on npm pack/publish)
pnpm verify       # typecheck + build-artifact & comment guardrails
pnpm test         # full test suite + doc-version check
pnpm test:pwa-ui  # Playwright PWA/mobile/desktop UI contract check (scripts/verify-pwa-ui.mjs)
```

If you also touch `gateway-server/`, run `pnpm --dir gateway-server install && pnpm --dir gateway-server verify && pnpm --dir gateway-server build && pnpm --dir gateway-server test`. For engineering invariants and module layout, see [`AGENTS.md`](AGENTS.md) and [`docs/codebase-map.md`](docs/codebase-map.md).

## Documentation Index

| Document | Scope |
| --- | --- |
| [Official Website &amp; Online Docs](https://zen-remote.com/en) | Visual walkthroughs, [5-step Quickstart](https://zen-remote.com/en/docs/quickstart), [Direct Pairing &amp; Self-Hosted Guide](https://zen-remote.com/en/docs/self-hosted-quickstart), and articles |
| [Contributing Guide](CONTRIBUTING.md) | Local development setup, PR workflow (`main`), issue/PR rules, and verification checklist |
| [Public Access &amp; Relay Protocol](docs/remote-access.en.md) | Reverse proxy snippets, device roles &amp; pairing, relay methods, peer virtual networking, security boundaries |
| [Interface Design](docs/interface.md) | Responsive breakpoints, settings &amp; wizard components, mobile safe-area system, compatible plugins |
| [Plugin Bridge Guide](docs/plugin-bridge.md) | Bridge declaration API, WebSocket byte/JSON-frame tunneling, fail-closed `503` contract |
| [Self-Hosted Relay Gateway](gateway-server/README.md) | Docker / Node.js deployment, native TLS, environment variables, web console &amp; `zr-net://` links |

## Upstream credits

Portions of this plugin's interface layer derive from [mexiaosqwq/dsh-web-mobile](https://github.com/mexiaosqwq/dsh-web-mobile), and portions of its channel layer derive from [zylzyqzz/dsh-mobile-pwa](https://github.com/zylzyqzz/dsh-mobile-pwa) (itself derived from [Bernardxu123/dsh-mobile-gate](https://github.com/Bernardxu123/dsh-mobile-gate)), both MIT. The original copyright notices are preserved in [NOTICE.md](NOTICE.md).

## Q&A

**How is dsh-zen-remote different from Tailscale/ZeroTier?**
Both connect machines across private networks, but `dsh-zen-remote` operates at the DSH session layer: it provides live session sharing, a phone PWA, and lock-screen push notifications — not just IP connectivity. You can use the official gateway service ([zen-remote.com](https://zen-remote.com/en)) or self-host the open-source relay gateway (Docker or Node.js, MIT) with `zr-net://` invite links and optional manual device approval.

**How is it different from SSH-based remote tools?**
SSH gives you a channel to a shell. `dsh-zen-remote` shares the DSH session itself — including phone PWA control, lock-screen push, and multi-device mesh. Think "remote control for an AI coding session," not "remote terminal."

**Do I need a public IP or port forwarding?**
Not on your machines. Peers connect via LAN direct or UDP hole-punching first, falling back to an end-to-end encrypted relay where the gateway sees only a 28-byte routing header and ciphertext (no decryption keys). With the official gateway service, your phone PWA also needs no public IP or reverse proxy; standalone `host` mode works without a public IP over LAN or Cloudflare Tunnel as well.

**Is it free?**
The plugin and self-hosted `gateway-server` are MIT-licensed open source. If you prefer not to run your own gateway server, an optional official gateway service is also available at [zen-remote.com](https://zen-remote.com/en).

## Community

This project is published on [Linux.do](https://linux.do) — discover us there and join the discussion.

## License

[MIT](LICENSE)

<p align="right"><a href="#contents">⬆ Back to Top</a></p>
