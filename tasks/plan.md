# Implementation Plan: LAN discovery and client-only mode

## Overview

Allow desktop installations on the same LAN to find one existing LanChat room and join it as a client. Start a local server only when no compatible room is found. Keep the existing Web UI shared by desktop and browser clients.

## Architecture decisions

- Use mDNS/Bonjour with service type `_lanchat._tcp` so macOS and Windows use the same discovery path.
- Publish a public `/api/health` response containing only product identity, protocol version, room ID, process instance ID, hostname, and port.
- Verify every discovery result through `/api/health` before loading its UI.
- Prefer a verified localhost service, then a single verified LAN room. Present a chooser when several rooms already exist.
- Resolve simultaneous startup races by comparing persistent room IDs; the higher ID stops its provisional server and joins the lower ID.
- In client mode the desktop app does not own the server. Closing the app must not stop the remote room.
- Keep the existing Web interface and pass desktop-only role and address parameters through the URL.

## Task list

### Phase 1: Server identity and discovery

- [x] Task 1: Add persistent room identity, `/api/health`, and mDNS publication to `server.mjs`.
- [x] Task 2: Add a desktop discovery module for localhost probes, mDNS browsing, health verification, private address filtering, and deduplication.

### Checkpoint: Discovery foundation

- [x] A running server is visible through `dns-sd -B _lanchat._tcp local.`
- [x] Health responses identify compatible rooms and reject unrelated services.

### Phase 2: Desktop roles and UI

- [x] Task 3: Add desktop startup orchestration, single-room auto-join, multi-room chooser, simultaneous-start arbitration, and local fallback.
- [x] Task 4: Add dynamic tray actions for server/client modes, create-room, clipboard connect, and correct quit semantics.
- [x] Task 5: Show server/client role and room name in the shared chat UI.

### Checkpoint: End-to-end behavior

- [x] First app instance starts a server and advertises it.
- [x] Second app instance discovers the first and opens it without starting another server.
- [x] Quitting the second app leaves the first room running.
- [ ] Multiple existing rooms produce an explicit chooser.

### Phase 3: Documentation and release

- [x] Task 6: Document discovery, fallback, firewall requirements, and role behavior.
- [x] Task 7: Bump the version, run existing tests and desktop smoke checks, build the latest macOS DMG, and verify the packaged app.

### Verification record

- `npm test` passed.
- `npm run desktop:smoke` passed with `DESKTOP_SMOKE_OK`.
- The development client and packaged app both joined the existing `:81` room without starting `:8787`.
- Quitting the packaged client left the `:81` server running.
- The packaged app passed `desktop/check.cjs` and reports macOS arm64.

### 1.3.1 hostname regression

- [x] Reproduce the macOS Bonjour conflict caused by publishing A/AAAA records under the system hostname.
- [x] Publish each room under a dedicated `lanchat-<roomId>.local` host record.
- [x] Restore `LocalHostName` to `joey` and confirm `hostname` returns `joey.local`.
- [x] Restart the service three times and the packaged client once without another hostname change.
- [x] Build and verify `LanChat-1.3.1-mac-arm64.dmg`; SHA-256 is `57f7447eaa8aec6b2e67d6efa40614c9e7ef73c844278a923b072ea7030bdcce`.

## Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Corporate Wi-Fi blocks multicast | Automatic discovery fails | Start a local room; retain clipboard-host connect fallback |
| Unrelated service occupies port 81/8787 | Wrong UI or duplicate room | Require a strict `/api/health` match before attaching |
| Two machines start simultaneously | Temporary split room | Second discovery pass and deterministic room-ID arbitration |
| mDNS package omitted from packaged app | Discovery works in dev only | Include production dependency and verify packaged smoke test |
| JavaScript mDNS responder reuses system hostname | macOS renames `joey.local` after Bonjour conflicts | Publish a dedicated host record derived from the room ID |
| Remote host disappears | Client reconnect loop | Keep room identity visible; do not silently create a new room |

## Open questions

- None blocking implementation. Manual address entry uses the clipboard to avoid adding a separate form window.
