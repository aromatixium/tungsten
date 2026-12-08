# WatchParty (Tungsten)

Private, password-protected synchronized watch parties for **Jellyfin 12.x**.

## How It Works

- **Private Named Rooms:** Rooms never appear in any public room list or on the Jellyfin home screen.
  - Click the **WatchParty** icon in the Jellyfin header or video player OSD.
  - **Create Room:** Enter a unique **Room Name** and **Password** (both required).
  - **Join Room:** Enter the **Room Name** and **Password** shared by the host.
- **Synchronized Playback:**
  - Server-clock alignment (`ping`/`pong` RTT-filtered EMA)
  - 3-2-1 start countdown waiting for participants to load
  - Continuous guest drift correction (`playbackRate` smoothing with hysteresis + hard seek fallback)
  - HLS anti-feedback guards, track-switch suppression, host media following, optional democratic mode, and in-room chat
- **Docker-Ready Architecture:**
  - `server/` — Rust (Axum + Tokio) WebSocket session server on port `3000` (+ optional Admin UI on `127.0.0.1:3001`)
  - `plugin/` — C# / .NET 10 Jellyfin 12.x plugin (`WatchParty.Plugin`) serving embedded `web/` modules & minting HS256 JWTs
  - `web/` — Dark glassmorphic WatchParty UI injected into Jellyfin Web & Jellyfin Desktop

## Quick Start (Docker)

1. Copy `.env.example` to `.env` and configure `ALLOWED_ORIGINS` and `JWT_SECRET` (32+ random characters):

```bash
cp .env.example .env
```

2. Build and start the session server:

```bash
docker compose -f docker/compose.yml up -d --build
curl http://localhost:3000/health
```

## Installing the Jellyfin Plugin

### Option 1: Jellyfin Plugin Repository (1-Click Catalog Install)

1. Publish a GitHub Release tag (for example `v1.0.0.0`) on this repository so `.github/workflows/release.yml` builds the zip and updates `plugin/manifest.json`.
2. In Jellyfin, open **Dashboard > Plugins > Repositories** and click **Add**:
   - **Repository Name**: `WatchParty`
   - **Repository URL**: `https://raw.githubusercontent.com/aromatixium/tungsten/main/plugin/manifest.json`
3. Open **Dashboard > Plugins > Catalog**, search for **WatchParty**, install it, and restart Jellyfin.
4. Configure **Dashboard > Plugins > WatchParty** with your `ServerUrl` and matching `JwtSecret`.

### Option 2: Manual Docker Build

1. Build the Jellyfin plugin (`dist/plugin/WatchParty.Plugin.dll`):

```bash
docker compose -f docker/compose.yml --profile tools run --rm plugin-builder
```

2. Copy the built `dist/plugin/` folder into your Jellyfin `plugins/WatchParty/` directory, restart Jellyfin, and set the matching `JwtSecret` in **Dashboard > Plugins > WatchParty**.
