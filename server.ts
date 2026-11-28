import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import type { ClientWsMessage } from './shared/types.js';
import {
  WS_HEARTBEAT_MS,
  WS_MAX_CONNECTIONS_PER_IP,
  WS_MAX_PAYLOAD_BYTES,
  advancePlayingRooms,
  app,
  broadcastRoomState,
  cleanupExpiredState,
  getClientIp,
  handleSocketDisconnect,
  isAllowedOrigin,
  joinRoomDevice,
  normalizeRoomCode,
  parseCookies,
  processRoomAction,
  roomSockets,
  sendJson,
  socketMeta,
  verifyRoomCookie,
  wsIpConnections,
} from './server/app.js';
import { closeStore, getStoreKind, loadRoom, rooms, saveRoom } from './server/store.js';

const PORT = Number(process.env.PORT || 3000);
const isRunningBundledBuild = import.meta.url.endsWith('.mjs');

function mountStaticProductionAssets() {
  const distDir = path.resolve(process.cwd(), 'dist');
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }
}

async function startServer() {
  const storeKind = getStoreKind();
  if (process.env.NODE_ENV === 'production' && storeKind === 'memory') {
    console.warn(
      '[SyncBeats] Running in production with in-memory store. Set REDIS_URL or KV_REST_API_URL + KV_REST_API_TOKEN for persistent multi-instance rooms.',
    );
  }

  const cleanupTimer = setInterval(cleanupExpiredState, 60_000);
  cleanupTimer.unref();

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    verifyClient: ({ req }, done) => {
      const origin = req.headers.origin;
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
      if (origin && !isAllowedOrigin(origin, host)) {
        done(false, 403, 'Origin not allowed');
        return;
      }
      done(true);
    },
  });

  const playbackTicker = setInterval(advancePlayingRooms, 1000);
  playbackTicker.unref();

  const wsHeartbeatTimer = setInterval(() => {
    for (const client of wss.clients) {
      const meta = socketMeta.get(client);
      if (!meta) continue;
      if (!meta.isAlive) {
        client.terminate();
        continue;
      }
      meta.isAlive = false;
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    }
  }, WS_HEARTBEAT_MS);
  wsHeartbeatTimer.unref();

  wss.on('connection', (ws, req) => {
    const cookies = parseCookies(req.headers.cookie);
    const clientIp = getClientIp(req);
    const activeForIp = wsIpConnections.get(clientIp) ?? 0;
    if (activeForIp >= WS_MAX_CONNECTIONS_PER_IP) {
      sendJson(ws, {
        type: 'room:error',
        message: 'Too many simultaneous speaker connections from this network.',
      });
      ws.close(1008, 'Connection limit reached');
      return;
    }
    wsIpConnections.set(clientIp, activeForIp + 1);

    socketMeta.set(ws, {
      ws,
      roomId: null,
      deviceId: null,
      ip: clientIp,
      isAlive: true,
      chatTimestamps: [],
      actionTimestamps: [],
    });

    ws.on('pong', () => {
      const meta = socketMeta.get(ws);
      if (meta) meta.isAlive = true;
    });

    ws.on('message', async (rawData) => {
      try {
        if (Buffer.byteLength(rawData as Buffer) > WS_MAX_PAYLOAD_BYTES) {
          sendJson(ws, { type: 'room:error', message: 'Payload too large.' });
          return;
        }

        let msg: ClientWsMessage;
        try {
          msg = JSON.parse(rawData.toString()) as ClientWsMessage;
        } catch {
          return;
        }

        if (msg.type === 'sync:ping') {
          sendJson(ws, {
            type: 'sync:pong',
            clientTime: msg.clientTime,
            serverTime: Date.now(),
          });
          return;
        }

        const meta = socketMeta.get(ws);
        if (!meta) return;

        if (msg.type === 'room:join') {
          const code = normalizeRoomCode(msg.roomId);
          if (code.length < 4) {
            sendJson(ws, {
              type: 'room:error',
              code: 'INVALID_ROOM',
              message: 'Room code must be 4–10 alphanumeric characters.',
            });
            return;
          }

          const record = await loadRoom(code);
          if (!record) {
            sendJson(ws, {
              type: 'room:error',
              code: 'ROOM_NOT_FOUND',
              message: `Room "${code}" does not exist or has expired.`,
            });
            return;
          }

          const cookieVal = cookies[`sb_auth_${code}`];
          const cookieAuthorized = cookieVal ? verifyRoomCookie(cookieVal, code) : false;

          const joined = joinRoomDevice(record, {
            deviceId: msg.deviceId,
            deviceName: msg.deviceName,
            platform: msg.platform,
            password: msg.password,
            authToken: msg.authToken,
            cookieAuthorized,
          });

          if (joined.error || !joined.deviceId) {
            if (joined.error?.code === 'ROOM_KICKED') {
              sendJson(ws, {
                type: 'room:kicked',
                reason: joined.error.message,
              });
            } else {
              sendJson(ws, {
                type: 'room:error',
                code: joined.error?.code,
                message: joined.error?.message || 'Unable to join room.',
              });
            }
            return;
          }

          if (meta.roomId && meta.roomId !== code) {
            handleSocketDisconnect(ws, true);
          }

          meta.roomId = code;
          meta.deviceId = joined.deviceId;
          let sockets = roomSockets.get(code);
          if (!sockets) {
            sockets = new Set();
            roomSockets.set(code, sockets);
          }
          sockets.add(ws);

          broadcastRoomState(record.state);
          void saveRoom(record).catch((err) => {
            console.error(`[ws] Failed saving join state for ${code}:`, err instanceof Error ? err.message : String(err));
          });
          return;
        }

        if (!meta.roomId || !meta.deviceId) {
          sendJson(ws, {
            type: 'room:error',
            message: 'Join a room before sending room actions.',
          });
          return;
        }

        const record = rooms.get(meta.roomId);
        if (!record) return;
        const member = record.state.devices.find((d) => d.id === meta.deviceId);
        if (!member) {
          sendJson(ws, { type: 'room:error', message: 'Session expired. Rejoining...' });
          return;
        }

        if (msg.type === 'room:leave') {
          handleSocketDisconnect(ws, true);
          return;
        }

        const outcome = await processRoomAction(record, member, msg, meta);
        if (outcome.error) {
          sendJson(ws, {
            type: 'room:error',
            code: outcome.error.code,
            message: outcome.error.message,
          });
          return;
        }

        if (outcome.mutated) {
          broadcastRoomState(record.state);
          void saveRoom(record).catch((err) => {
            console.error(`[ws] Failed saving action state:`, err instanceof Error ? err.message : String(err));
          });
        }
      } catch (err) {
        console.error('WebSocket message error:', err instanceof Error ? err.message : String(err));
        sendJson(ws, { type: 'room:error', message: 'Unable to process room action.' });
      }
    });

    ws.on('close', () => {
      const meta = socketMeta.get(ws);
      if (meta) {
        const count = wsIpConnections.get(meta.ip) ?? 0;
        if (count <= 1) {
          wsIpConnections.delete(meta.ip);
        } else {
          wsIpConnections.set(meta.ip, count - 1);
        }
      }
      handleSocketDisconnect(ws, false);
    });
  });

  if (process.env.NODE_ENV !== 'production' && !isRunningBundledBuild) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    mountStaticProductionAssets();
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`SyncBeats server listening on http://0.0.0.0:${PORT} (store=${storeKind})`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down SyncBeats server cleanly...`);
    clearInterval(cleanupTimer);
    clearInterval(playbackTicker);
    clearInterval(wsHeartbeatTimer);
    for (const record of rooms.values()) {
      for (const t of record.disconnectTimers.values()) clearTimeout(t);
      record.disconnectTimers.clear();
    }
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.close(1001, 'Server restarting');
      }
    }
    wss.close();
    server.close(async () => {
      await closeStore();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

if (!process.env.VERCEL) {
  startServer().catch((err) => {
    console.error('Failed to start SyncBeats server:', err);
    process.exit(1);
  });
} else {
  mountStaticProductionAssets();
}

export default app;
