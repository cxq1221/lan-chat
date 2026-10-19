# LAN discovery implementation checklist

- [x] Add persistent room ID and `/api/health` endpoint.
- [x] Publish and stop `_lanchat._tcp` mDNS service with the server lifecycle.
- [x] Add localhost and LAN discovery with health verification.
- [x] Add automatic single-room client mode.
- [x] Add multi-room chooser and simultaneous-start arbitration.
- [x] Add dynamic tray actions for client/server roles and independent room creation.
- [x] Add clipboard address connection fallback.
- [x] Show connection role and room name in the shared chat UI.
- [x] Update README and changelog; bump version.
- [x] Run tests, smoke checks, mDNS verification, and build the macOS package.
- [ ] Exercise the multiple-room chooser on two physical devices before release.
