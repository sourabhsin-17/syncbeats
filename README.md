# SyncBeats — Clan Edition

Real-time multi-device synchronized audio rooms in the browser. Turn phones, tablets, and laptops into one synchronized speaker system over WebSockets with sub-25 ms clock-anchored HTML5 audio sync, room queues, upvoting, live chat, QR invites, and password-protected rooms.

Repository: `https://github.com/sourabhsin-17/syncbeats`

---

## Production Architecture

Because Vercel Serverless Functions are stateless and cannot maintain persistent WebSocket connections, SyncBeats uses a **split real-time production architecture** (or a single long-running Node server):

- **Frontend (Vercel)**: Static React + Vite bundle built to `dist/` (`npm run build:client`), configured with `VITE_API_BASE_URL` and `VITE_WS_BASE_URL` pointing to the persistent backend.
- **Real-Time Backend (Render / Railway / Fly.io)**: Persistent Node.js 22 server (`dist-server/server.mjs`) hosting Express REST routes (`/api/*`), media streaming (`/api/media/*`), and the WebSocket sync hub (`/ws`).
- **Persistent Room Store (Redis)**: Supports `REDIS_URL` (standard Redis TCP via `ioredis`) or `KV_REST_API_URL` + `KV_REST_API_TOKEN` (Upstash/Vercel KV REST) so rooms remain available across restarts and multi-instance deployments, with in-memory fallback for local development.

---

## Requirements

- **Node.js**: `22.x` (matching `package.json` `"engines"`)
- **npm**: `10+`
- **Redis** *(optional locally, recommended in production)*

---

## Local Development

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy environment template and review values:
   ```bash
   cp .env.example .env
   ```
3. Start development server (Express + WebSocket `/ws` + Vite HMR middleware on port `3000`):
   ```bash
   npm run dev
   ```
4. Open `http://localhost:3000`.

---

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start development server (`tsx server.ts`) on port `3000` |
| `npm run build` | Build client bundle (`dist/`) and server bundle (`dist-server/server.mjs`) |
| `npm run build:client` | Build frontend static assets for Vercel (`vite build` -> `dist/`) |
| `npm run build:server` | Bundle Node server (`esbuild` -> `dist-server/server.mjs`) |
| `npm start` | Start compiled production server (`node dist-server/server.mjs`) |
| `npm run typecheck` | Run TypeScript checks (`tsc --noEmit`) |
| `npm test` | Run end-to-end API, auth, room persistence & multi-client WebSocket sync tests |

---

## Production Deployment Steps

### 1. Deploy the Persistent Backend (Render or Railway)

1. Connect the `main` branch of `https://github.com/sourabhsin-17/syncbeats`.
2. Set **Node Version** to `22`.
3. Set **Build Command**:
   ```bash
   npm ci && npm run build
   ```
4. Set **Start Command**:
   ```bash
   npm start
   ```
5. Attach a managed **Redis** instance and configure environment variables on the backend service:
   - `NODE_ENV=production`
   - `PORT=3000` *(or leave platform-assigned `PORT`)*
   - `SESSION_SECRET=<long random secret>`
   - `REDIS_URL=<your-redis-connection-url>` *(or `KV_REST_API_URL` + `KV_REST_API_TOKEN`)*
   - `ALLOWED_ORIGINS=https://<your-vercel-domain>`
6. Verify backend health once live:
   ```bash
   curl https://<your-backend-domain>/api/health
   ```
   Confirm `"websocketSupported": true` in the JSON response.

### 2. Deploy the Frontend (Vercel)

1. Import `https://github.com/sourabhsin-17/syncbeats` (`main` branch) in Vercel.
2. Framework Preset: **Vite** (Root Directory `.`, Build Command `npm run build:client`, Output Directory `dist`).
3. Set Node.js version to **22.x** in Vercel Project Settings.
4. Set Vercel Environment Variables (before building):
   - `VITE_API_BASE_URL=https://<your-backend-domain>`
   - `VITE_WS_BASE_URL=wss://<your-backend-domain>/ws`
5. Deploy, then update `ALLOWED_ORIGINS` on your backend service to include the final production Vercel URL (and any custom domain).

---

## Single-Server Deployment (Alternative)

To serve both the frontend and backend from one Node.js host (Render, Railway, Fly.io, or VPS):

```bash
npm ci
npm run build
NODE_ENV=production SESSION_SECRET=<secret> REDIS_URL=<redis-url> npm start
```

Leave `VITE_API_BASE_URL` and `VITE_WS_BASE_URL` empty so the browser uses the same origin automatically.
