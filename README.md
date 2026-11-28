# SyncBeats — Clan Edition

Real-time multi-device synchronized audio rooms in the browser powered by a **100% free-tier architecture**: **Vercel Free Plan** (Vite React SPA + stateless `/api` helpers) and **Firebase Spark Free Plan** (Firebase Realtime Database + Anonymous Authentication).

Repository: `https://github.com/sourabhsin-17/syncbeats`
Production URL: `https://syncbeats-five.vercel.app`

---

## Free-Tier Architecture Overview

- **Frontend (Vercel Hobby / Free Plan)**: Static React + Vite bundle (`dist/` built via `npm run build:client`) with SPA fallback routing for `/room/<code>`.
- **Real-Time Sync, Presence, Chat & Queue (Firebase Realtime Database — Spark Free Plan)**:
  - Subscribes directly to `/rooms/$roomId` and `/roomDirectory` using Firebase RTDB real-time listeners.
  - Uses Firebase `.info/serverTimeOffset` so every device aligns playback anchors (`anchorServerTime` + `anchorPositionSec`) to the same clock without a paid WebSocket server.
  - Uses Firebase Anonymous Authentication (`signInAnonymously`) with per-tab session persistence so each browser tab/device gets a unique authenticated `uid`.
  - Uses `onDisconnect` handlers and slot transactions (`/rooms/$roomId/slots`) to track online speakers and enforce capacity (`2–50` speakers) under Firebase Security Rules (`database.rules.json`).
- **Stateless Vercel Serverless API (`/api/index.ts` -> `/server/app.ts`)**:
  - `GET /api/health` — runtime health and capability check.
  - `POST /api/rooms/derive-key` — server-side `scrypt` key derivation for password-protected private rooms (`ROOM_PASSWORD_PEPPER` stays server-side; RTDB `/roomSecrets` is unreadable by clients and checked strictly inside Firebase Security Rules).
  - `POST /api/tracks/resolve` — SSRF-safe metadata resolver for YouTube, Spotify, Apple Music, SoundCloud, and direct MP3/WAV/OGG links.

### Firebase Spark (Free) Plan Limits

- **Simultaneous connections**: `100` concurrent RTDB connections (hard cap; no surprise billing).
- **Database storage**: `1 GB` stored data.
- **Bandwidth / downloads**: `10 GB/month` downloaded data.
- **Authentication**: Unlimited Anonymous Auth users on the free Spark plan.

> **Note on local audio file uploads**: Vercel's free serverless functions are stateless and ephemeral. In local Node.js development (`npm run dev`), direct MP3/WAV file uploads stream from `/api/media/:id`. On Vercel production, use the built-in Beat Crate, YouTube links, or direct audio URLs.

---

## Step 1: Firebase Console Setup (Free Spark Plan)

1. Go to [Firebase Console](https://console.firebase.google.com/) and create a project (or select an existing project) on the **Spark (No-cost)** plan.
2. **Enable Anonymous Authentication**:
   - Open **Build -> Authentication -> Get started -> Sign-in method**.
   - Enable **Anonymous** and click **Save**.
3. **Create Realtime Database**:
   - Open **Build -> Realtime Database -> Create Database**.
   - Choose your preferred region and start in **Locked mode**.
4. **Publish Security Rules (`database.rules.json`)**:
   - Open **Realtime Database -> Rules**.
   - Paste the exact contents of `database.rules.json` from this repository and click **Publish**.
5. **Register a Web App & Copy Credentials**:
   - Go to **Project Settings (gear icon) -> Your apps -> Add app (`</> Web`)**.
   - Copy `apiKey`, `authDomain`, `projectId`, `databaseURL`, and `appId`.

---

## Step 2: Environment Variables

### Local Development (`.env`)

Copy `.env.example` to `.env` and fill in your Firebase values:

```env
PORT="3000"
NODE_ENV="development"

VITE_FIREBASE_API_KEY="your-firebase-api-key"
VITE_FIREBASE_AUTH_DOMAIN="your-project-id.firebaseapp.com"
VITE_FIREBASE_PROJECT_ID="your-project-id"
VITE_FIREBASE_DATABASE_URL="https://your-project-id-default-rtdb.firebaseio.com"
VITE_FIREBASE_APP_ID="1:1234567890:web:abcdef123456"

ROOM_PASSWORD_PEPPER="generate-a-long-random-hex-secret"
```

### Vercel Environment Variables

In Vercel **Project Settings -> Environment Variables**, add:

| Variable | Scope | Value |
| --- | --- | --- |
| `VITE_FIREBASE_API_KEY` | Production & Preview | Firebase Web `apiKey` |
| `VITE_FIREBASE_AUTH_DOMAIN` | Production & Preview | Firebase Web `authDomain` |
| `VITE_FIREBASE_PROJECT_ID` | Production & Preview | Firebase `projectId` |
| `VITE_FIREBASE_DATABASE_URL` | Production & Preview | Firebase RTDB `databaseURL` |
| `VITE_FIREBASE_APP_ID` | Production & Preview | Firebase Web `appId` |
| `ROOM_PASSWORD_PEPPER` | Production & Preview | Long random hex string (`openssl rand -hex 32`) |

> Trigger a **Redeploy** after adding `VITE_FIREBASE_*` variables because Vite bakes `VITE_*` variables into the frontend bundle at build time.

---

## Step 3: Deploy to Vercel (Free Hobby Plan)

1. Import `https://github.com/sourabhsin-17/syncbeats` (`main` branch) into Vercel.
2. Verify Project Settings match `vercel.json`:
   - **Framework Preset**: Vite
   - **Root Directory**: `.`
   - **Build Command**: `npm run build:client`
   - **Output Directory**: `dist`
   - **Node.js Version**: `22.x`
3. Deploy and verify:
   - `GET https://<your-domain>/api/health` returns `{"ok":true,"mode":"firebase-rtdb","ephemeralMediaSupported":false}`.
   - Creating a room redirects cleanly to `/?room=<code>`, joins immediately as Host, and syncs across multiple devices/tabs.

---

## Local Development & Scripts

```bash
npm install
cp .env.example .env
# Fill VITE_FIREBASE_* values in .env
npm run dev
```

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run local Express `/api` + Vite frontend on `http://localhost:3000` |
| `npm run build` | Build frontend (`dist/`) and local Node server (`dist-server/server.mjs`) |
| `npm run build:client` | Build frontend static assets (`dist/`) for Vercel |
| `npm run typecheck` | Run TypeScript type checking (`tsc --noEmit`) |
| `npm test` | Run automated API, RTDB security rules, room creation & sync tests |
