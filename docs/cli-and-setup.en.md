# CLI Reference, Manual Setup, Upgrading & State Files

> [README](../README.md) · [Configuration Reference](configuration.en.md) · [API & Compatibility](api-and-compatibility.en.md) · [Visual Walkthrough](visual-walkthrough.en.md) · [中文版](cli-and-setup.md)

## Bundled Headless CLI (`dsh-zen-remote`)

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

## Manual Profile Edit / Local Development (`link:`)

Add the dependency to the profile's `package.json` (`~/.dsh/profiles/desktop` for the desktop app, `~/.dsh/profiles/web` for the web service) and append `"dsh-zen-remote"` to the `dsh.profile.bundles` array:

```jsonc
// ~/.dsh/profiles/desktop/package.json
{
  "dependencies": {
    "dsh-zen-remote": "^3.1.6"        // for local development: "link:/path/to/dsh-zen-remote"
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

## Upgrading & Uninstall

- **Upgrading with HMR on**: remove `dsh-zen-remote` first, then install the new version (`dsh plugin --profile <name> remove dsh-zen-remote` → `add dsh-zen-remote`, or Uninstall → Add in the Plugins page).
- **DSH 0.2.1-alpha.3+ profile reset**: `dsh --profile <name> --from-default-profile <template>` replaces an existing custom profile with a fresh copy; back up `~/.dsh/profiles/<name>` first.
- **Upgrading from 1.x**: since 2.0.0 the composition layer is a single row (`dsh-zen-remote`). Remove legacy `dsh-zen-remote-gateway`, `dsh-zen-remote-push`, or manual `dsh-push.mjs` lines from `cordis.patch.yml`. Existing `~/.dsh/lan-gate.config.json` and paired devices carry over automatically.
- **Uninstalling**: click **Uninstall** on the `dsh-zen-remote` plugin page and restart. To wipe pairing and share state too, delete `~/.dsh/lan-gate-state.json`, `~/.dsh/lan-gate.config.json`, and `~/.dsh/zen-remote-state.json`.

## Data, State Files & Anonymous Diagnostics

- **State files**: pairing state lives in `~/.dsh/lan-gate-state.json`; the unified state file `~/.dsh/zen-remote-state.json` (`0600`) stores local `serverId`, `sessions` share table, `servers` list, peer state (`peerIdentity`, `peerNetwork`, `pinnedPeers`), and diagnostic preferences and salt (`telemetryOptOut`, `telemetryPrompted`, `telemetrySalt`); managed Cloudflare tokens live in `0600` files under `~/.dsh/zen-remote-ingress/`.
- **Anonymous diagnostics**: enabled by default. The plugin can report directly to the official service from startup, even in standalone mode or with a self-hosted gateway. Reports include a monthly rotating ID, versions, platform, role, connection type, feature flags, resource count ranges, daily action counts, setup steps, and error codes. They exclude session text, paths, domains, and account details. See the [Privacy Policy](https://zen-remote.com/en/legal/privacy). Inspect the last 20 attempts (including failures) in Settings or with `dsh-zen-remote telemetry preview`. Turn reporting off in Settings or with `dsh-zen-remote telemetry off`, or set `ZR_TELEMETRY=0` / `DO_NOT_TRACK=1` before first launch.

## Known Limitations

- With multiple DSH windows open simultaneously on a client, active-session detection may occasionally dismiss a closed session early.
- Switching between different servers or recreating a workspace with the same ID requires reloading the client page once.
- "Export session" and server-local OS dialogs ("Reveal in Finder" / "Open in app") are hidden in remote sessions.
- DSH's own Settings RPCs are loopback-only by upstream design, so plugin settings must be edited on the machine running DSH rather than through a remote browser.
