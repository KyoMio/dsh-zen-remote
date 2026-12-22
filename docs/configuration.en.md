# Configuration Reference & Environment Variables

> [README](../README.md) · [CLI & Manual Setup](cli-and-setup.en.md) · [API & Compatibility](api-and-compatibility.en.md) · [Visual Walkthrough](visual-walkthrough.en.md) · [中文版](configuration.md)

Day-to-day setup, device management, and permission switches (`allowRemoteEnvironments`, `hostedAutoApproveSameAccount`, **Plugin Bridge**) are handled in the **Remote Access & Device Pairing Wizard** and its **Advanced Options** modal (or `npx dsh-zen-remote setup`). To fine-tune individual low-level fields, click `dsh-zen-remote` a second time under **Included components** on the plugin detail page.

## Resolution Order & Reload Behavior

Each field resolves in order: **environment variable > plugin row settings > `~/.dsh/lan-gate.config.json` > default**. Saving a field that requires a gateway or push restart reloads the plugin row automatically without restarting DSH. Fields marked **live-read** take effect per request without reloading the plugin row.

## Configuration Fields (All 37 `Config` Schema Fields)

| Field | Default | What it does |
| --- | --- | --- |
| `role` | `host` | `peer` joins an official or self-hosted virtual network (cross-machine mesh + gateway-backed mobile PWA & push); `host` runs standalone local gateway (`:3088`) + push + direct pairing; `client` connects to paired hosts only |
| `serverName` | computer name | **Device name** (≤ 40 chars): sidebar group title on a serving machine, registered name on a client (renaming on a client broadcasts one-way to paired servers) |
| `port` | `3088` | Gateway port; retries upward (up to `+20`) if occupied |
| `host` | `127.0.0.1` | Gateway bind address (`127.0.0.1` for local proxy/tunnel, `0.0.0.0` for LAN/Tailscale direct) |
| `targetPort` | *(auto)* | Local DSH Web UI port; leave empty to auto-discover |
| `rateLimit` | `120` | Per-minute cap on unpaired requests per client IP |
| `trustedProxies` | empty | Comma-separated trusted proxy IPs when the reverse proxy runs on another machine |
| `vapidSubject` | `mailto:support@zen-remote.com` | Web Push contact. The built-in default is routable and works for iOS out of the box; override with your own `mailto:` or `https://` URL if needed |
| `lang` | `auto` | Gateway & notification language: `auto` (browser `Accept-Language`), `zh`, or `en` |
| `pushEnabled` | on | Master switch for session notifications; off stops automatic pushes and unregisters `push_notify` |
| `pushSessionName` | off | Prepend `Session: <name>` to notification bodies |
| `pushTurnEnd` | off | Also push when ordinary turns finish (approvals/questions always push) |
| `pushEvents` | `agent/turn-stopping` | Comma-separated events treated as turn end when `pushTurnEnd` is on |
| `pushDebounceMs` | `15000` | Minimum interval (ms) between automatic pushes |
| `pushSummary` | off | Include up to 120 chars of the final reply in notification bodies |
| `pushTool` | on | Register the model-callable `push_notify` tool |
| `idleHours` | `48` | Idle-sleep window in hours for shared sessions; range `(0, 8760]` (live-read) |
| `maxServers` | `8` | Paired host limit (`1..64`, live-read; env `LAN_GATE_MAX_SERVERS` outranks). In `peer` mode, remote mounts are bounded by `min(maxPeers - 1, maxServers)` |
| `logLevel` | `info` | Logging threshold (`info` / `debug` / `warn`, live-read; env `LAN_GATE_LOG_LEVEL` outranks) |
| `autoShareNewSessions` | off | Automatically enable remote access on newly created sessions |
| `hideInactiveRemoteWorkspaces` | on | Hide remote workspace groups with no active shared sessions from the sidebar and mobile filter drawer (all workspaces remain available when creating a new session; live-read) |
| `hostedAutoApproveSameAccount` | on | Auto-approve gateway QR / `?grant=` mobile sign-ins in `peer` mode without waiting for a desktop approval click |
| `allowRemoteEnvironments` | off | Allow paired desktops to inspect and switch this host's remote execution environments (shown only when DSH `0.2.3-alpha.4+` enables the execution host service; hiding preserves the saved setting) |
| `telemetryEnabled` | on | Anonymous diagnostics switch. Set `ZR_TELEMETRY=0` or `DO_NOT_TRACK=1` to disable reporting before startup |
| `pluginBridgeConsent` | `{}` | Whole-machine data consent map (`pluginName -> boolean`, live-read) for the Plugin Bridge |
| `ingressMode` | `off` | Public-ingress mode managed by the gateway wizard (`off` / `caddy` / `external` / `cloudflared`). Live-read by wizard routes; does not trigger a plugin row restart |
| `ingressDomain` | `""` (empty) | Public ingress domain as a bare hostname (e.g. `dsh.example.com`, no scheme or path). Live-read by wizard routes; does not trigger a plugin row restart |
| `ingressHttpsPort` | `443` | HTTPS listen port (`1..65535`) for plugin-managed Caddy. Live-read by wizard routes; does not trigger a plugin row restart |
| `ingressAcmeEmail` | `""` (empty) | ACME account contact email for managed Caddy certificate notices. Live-read by wizard routes; does not trigger a plugin row restart |
| `ingressPublicUrl` | `""` (empty) | Verified public origin (`scheme + host + optional port`, root path only) populated after ingress verification. Live-read by wizard routes; does not trigger a plugin row restart |
| `serverUrl` | `""` (empty) | Legacy single-server client URL, auto-migrated into `~/.dsh/zen-remote-state.json` on first start |
| `deviceToken` | `""` (empty) | Legacy single-server client pairing token (`role('secret')`), auto-migrated into `~/.dsh/zen-remote-state.json` on first start |
| `turnFoldDesktop` | off | Enable turn-process folding on desktop widths as well as mobile (live-read) |
| `keyboardLiftRatio` | `0.42` | Soft-keyboard lift ratio calibration fallback when keyboard height is unavailable (live-read) |
| `keyboardLiftMaxPx` | `400` | Maximum soft-keyboard lift offset in pixels (live-read) |
| `keyboardSafetyPadPx` | `15` | Extra safety padding in pixels above the soft keyboard (live-read) |
| `maxUploadBytes` | `20 MB` | Mobile attachment upload size cap (live-read) |

## Environment Variables

Legacy environment variables (outrank plugin row settings):

- **Gateway**: `LAN_GATE_PORT`, `LAN_GATE_HOST`, `LAN_GATE_TARGET_PORT`, `LAN_GATE_RATE_LIMIT`, `LAN_GATE_TRUSTED_PROXIES`, `LAN_GATE_VAPID_SUBJECT`, `LAN_GATE_LANG`, `LAN_GATE_LOG_LEVEL`, `LAN_GATE_MAX_SERVERS`
- **Web Push**: `DSH_PUSH_ENABLED`, `DSH_PUSH_SESSION_NAME`, `DSH_PUSH_TURN_END`, `DSH_PUSH_EVENTS`, `DSH_PUSH_DEBOUNCE_MS`, `DSH_PUSH_SUMMARY`, `DSH_PUSH_TOOL`, `DSH_PUSH_LANG`, `DSH_PUSH_APPROVAL_GRACE_MS`
- **Telemetry hard-disable**: `ZR_TELEMETRY`, `DO_NOT_TRACK`
