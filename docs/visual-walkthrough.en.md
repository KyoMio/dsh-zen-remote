# Visual Setup & UI Walkthrough

> [README](../README.md) · [CLI & Manual Setup](cli-and-setup.en.md) · [Configuration Reference](configuration.en.md) · [API & Compatibility](api-and-compatibility.en.md) · [中文版](visual-walkthrough.md)

> [!NOTE]
> The raw UI screenshots and animated demos below currently capture the Chinese DSH interface until localized English UI captures are added.

## Install

Add `dsh-zen-remote` from **Plugins → + Add plugin**, enable it, and restart DSH:

<p align="center">
  <img src="images/install-plugin.png" alt="DSH Add plugin dialog with dsh-zen-remote" width="760">
</p>

## Setup Wizard Overview

After restarting, open **Plugins → `dsh-zen-remote`** (or click the sidebar onboarding pill on a fresh install) to reach the **Remote Access & Device Pairing** overview card:

![Remote Access & Device Pairing overview card on the plugin detail page](images/wizard-overview.png)

## Official Hosted Gateway (3 Steps + Demo)

| Step 1: Choose Official Remote & Sign In | Step 2: Pick Network & Fastest Edge | Step 3: Connected & Edge Selection |
| --- | --- | --- |
| ![Official Step 1: Choose Official Remote and start OAuth sign-in](images/wizard-official-step1.png) | ![Official Step 2: Select network and edge relay](images/wizard-official-step2.png) | ![Official Step 3: Connected network and multi-edge latency selection](images/wizard-step3-verify-pair.png) |

**Animated walkthrough (OAuth sign-in + edge selection + pinned remote workspaces)**

<p align="center">
  <img src="images/peer-mesh-official-demo.gif" alt="Official gateway 3-step setup and pinned remote workspaces walkthrough" width="880">
</p>

## Self-Hosted Gateway (`zr-net://`, 3 Steps + Demo)

| Step 1: Copy Invite from Console | Step 2: Expand Advanced Options & Pick Peer | Step 3: Paste `zr-net://` Invite & Join |
| --- | --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="images/gateway-console-dark.png"><source media="(prefers-color-scheme: light)" srcset="images/gateway-console.png"><img src="images/gateway-console.png" alt="Self-hosted Step 1: Generate zr-net:// invite in gateway console"></picture> | ![Self-hosted Step 2: Expand Advanced & Self-Hosted Options and select Peer Node](images/wizard-step1-role-path.png) | ![Self-hosted Step 3: Paste zr-net:// invite and join network](images/wizard-step2-peer-join.png) |

**Animated walkthrough (console `zr-net://` invite + Advanced options + pinned remote workspaces)**

<p align="center">
  <img src="images/peer-mesh-demo.gif" alt="Self-hosted gateway setup and peer mesh walkthrough" width="880">
</p>

## Peer Network Device Manager

Click **Manage Network Devices** on the overview card to inspect each peer's path (**LAN Direct**, **P2P Direct**, **Gateway Relay**, **Offline**, **Identity Anomaly**) and RTT (`ms`), toggle **Mount Sessions / Ignore**, trigger **Re-probe**, or **Trust New Identity**:

![Manage Network Devices modal](images/peer-devices-modal.png)

## Session Sharing Controls

| Enable from sidebar menu | Remote-closed banner | Phone session info card (`ⓘ`) |
| --- | --- | --- |
| ![Enable remote from sidebar](images/host-share-menu.png) | ![Remote closed banner](images/client-remote-closed.png) | ![Remote access toggle inside the phone session info card](../assets/info.png) |

## Raw Mobile UI Screenshots (390×844 Viewport)

| Mobile session list | Mobile session view | Session info card | Pairing page |
| --- | --- | --- | --- |
| ![Session list home](../assets/home.png) | ![Session page](../assets/session.png) | ![Session info card](../assets/info.png) | ![Pairing page](../assets/pairing.png) |

> Mobile screenshots show a 390×844 viewport in the light theme; both light and dark themes are supported across the gateway console, mobile UI, and pairing page.
