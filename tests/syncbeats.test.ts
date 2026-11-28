import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { WebSocket } from 'ws';

interface TestServer {
  baseUrl: string;
  wsUrl: string;
  stop: () => Promise<void>;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to obtain free port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

async function startTestServer(): Promise<TestServer> {
  const port = await getFreePort();
  const builtEntry = path.resolve(process.cwd(), 'dist-server/server.mjs');
  const hasBuilt = fs.existsSync(builtEntry);

  const cmd = hasBuilt ? process.execPath : 'npx';
  const args = hasBuilt ? [builtEntry] : ['tsx', 'server.ts'];

  const child: ChildProcess = spawn(cmd, args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'production',
      SESSION_SECRET: 'syncbeats-automated-test-secret-0123456789abcdef',
      ALLOWED_ORIGINS: 'https://syncbeats.example.vercel.app',
      REDIS_URL: '',
      KV_REST_API_URL: '',
      KV_REST_API_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr?.on('data', (chunk) => {
    stderrBuf += chunk.toString();
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Test server exited early (${child.exitCode}): ${stderrBuf}`);
    }
    try {
      const resp = await fetch(`${baseUrl}/api/health`);
      if (resp.ok) {
        ready = true;
        break;
      }
    } catch {
      // Wait for listen
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  if (!ready) {
    child.kill('SIGKILL');
    throw new Error(`Timed out waiting for SyncBeats test server: ${stderrBuf}`);
  }

  return {
    baseUrl,
    wsUrl,
    stop: async () => {
      if (child.exitCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill('SIGTERM');
      });
    },
  };
}

class WsTestClient {
  ws: WebSocket;
  private messages: Array<Record<string, unknown>> = [];
  private waiters: Array<{
    predicate: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
        for (let i = 0; i < this.waiters.length; i += 1) {
          const w = this.waiters[i];
          if (w.predicate(parsed)) {
            this.waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(parsed);
            return;
          }
        }
        this.messages.push(parsed);
      } catch {
        // ignore non-json
      }
    });
  }

  static connect(url: string, headers?: Record<string, string>): Promise<WsTestClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('WebSocket connect timeout'));
      }, 5000);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve(new WsTestClient(ws));
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  send(payload: Record<string, unknown>) {
    this.ws.send(JSON.stringify(payload));
  }

  waitFor(predicate: (m: Record<string, unknown>) => boolean, timeoutMs = 4000): Promise<Record<string, unknown>> {
    const existingIdx = this.messages.findIndex(predicate);
    if (existingIdx >= 0) {
      const [found] = this.messages.splice(existingIdx, 1);
      return Promise.resolve(found);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error('Timed out waiting for matching WebSocket message'));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

function makeSilentWavBuffer(): Buffer {
  const dataBytes = 32;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(44100, 24);
  buf.writeUInt32LE(88200, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

async function runTests() {
  const srv = await startTestServer();
  let passed = 0;

  const testCase = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      passed += 1;
      console.log(`PASS  ${name}`);
    } catch (err) {
      console.error(`FAIL  ${name}:`, err);
      throw err;
    }
  };

  try {
    await testCase('Health endpoint reports websocketSupported=true and X-Request-Id', async () => {
      const resp = await fetch(`${srv.baseUrl}/api/health`);
      assert.equal(resp.status, 200);
      assert.ok(resp.headers.get('x-request-id'));
      const data = (await resp.json()) as Record<string, unknown>;
      assert.equal(data.ok, true);
      assert.equal(data.websocketSupported, true);
    });

    await testCase('CORS allows configured origin and rejects unauthorized origins cleanly', async () => {
      const allowed = await fetch(`${srv.baseUrl}/api/health`, {
        headers: { Origin: 'https://syncbeats.example.vercel.app' },
      });
      assert.equal(allowed.status, 200);
      assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://syncbeats.example.vercel.app');
      assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');

      const rejected = await fetch(`${srv.baseUrl}/api/rooms`, {
        method: 'POST',
        headers: {
          Origin: 'https://evil.invalid',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ roomName: 'Blocked' }),
      });
      assert.equal(rejected.status, 403);
      const body = (await rejected.json()) as Record<string, unknown>;
      assert.equal(body.code, 'CORS_FORBIDDEN');
      assert.ok(body.requestId);
    });

    await testCase('Input validation returns structured JSON errors with requestId', async () => {
      const invalidJson = await fetch(`${srv.baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-valid-json',
      });
      assert.equal(invalidJson.status, 400);
      const invalidJsonBody = (await invalidJson.json()) as Record<string, unknown>;
      assert.equal(invalidJsonBody.code, 'INVALID_JSON');
      assert.ok(invalidJsonBody.requestId);

      const badBody = await fetch(`${srv.baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visibility: 'secret_invalid', maxCapacity: 999 }),
      });
      assert.equal(badBody.status, 400);
      const badJson = (await badBody.json()) as Record<string, unknown>;
      assert.equal(badJson.code, 'INVALID_VISIBILITY');
      assert.ok(badJson.requestId);
    });

    let publicRoomId = '';
    let privateRoomId = '';
    let privateAuthToken = '';

    await testCase('Create public and private password-protected rooms without leaking secrets', async () => {
      const pubResp = await fetch(`${srv.baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomName: 'Cipher Studio Public',
          visibility: 'public',
          password: '',
          maxCapacity: 8,
          controlMode: 'collaborative',
        }),
      });
      assert.equal(pubResp.status, 201);
      const pubData = (await pubResp.json()) as Record<string, unknown>;
      assert.equal(typeof pubData.roomId, 'string');
      assert.equal(pubData.hasPassword, false);
      assert.equal('passwordHash' in pubData, false);
      assert.equal('passwordSalt' in pubData, false);
      publicRoomId = String(pubData.roomId);

      const privResp = await fetch(`${srv.baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomName: 'VIP Locked Vault',
          visibility: 'private',
          password: 'drop808password',
          maxCapacity: 2,
          controlMode: 'collaborative',
        }),
      });
      assert.equal(privResp.status, 201);
      const privData = (await privResp.json()) as Record<string, unknown>;
      assert.equal(privData.hasPassword, true);
      assert.equal(privData.visibility, 'private');
      assert.equal(typeof privData.authToken, 'string');
      assert.equal('password' in privData, false);
      privateRoomId = String(privData.roomId);
      privateAuthToken = String(privData.authToken);

      const listResp = await fetch(`${srv.baseUrl}/api/rooms`);
      assert.equal(listResp.status, 200);
      const listData = (await listResp.json()) as { rooms: Array<{ roomId: string }> };
      assert.ok(listData.rooms.some((r) => r.roomId === publicRoomId));
      assert.ok(!listData.rooms.some((r) => r.roomId === privateRoomId));
    });

    await testCase('Private room password verification blocks wrong passwords and issues authToken on match', async () => {
      const lookup = await fetch(`${srv.baseUrl}/api/rooms/${privateRoomId}`);
      assert.equal(lookup.status, 200);
      const lookupJson = (await lookup.json()) as Record<string, unknown>;
      assert.equal(lookupJson.hasPassword, true);
      assert.equal(lookupJson.authorized, false);

      const badPw = await fetch(`${srv.baseUrl}/api/rooms/${privateRoomId}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      assert.equal(badPw.status, 401);

      const goodPw = await fetch(`${srv.baseUrl}/api/rooms/${privateRoomId}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'drop808password' }),
      });
      assert.equal(goodPw.status, 200);
      const goodJson = (await goodPw.json()) as Record<string, unknown>;
      assert.equal(goodJson.authorized, true);
      assert.equal(typeof goodJson.authToken, 'string');
      assert.ok((goodPw.headers.get('set-cookie') || '').includes(`sb_auth_${privateRoomId}=`));
      privateAuthToken = String(goodJson.authToken);
    });

    await testCase('WebSocket blocks unauthenticated access and enforces capacity limits', async () => {
      const unauthSocket = await WsTestClient.connect(srv.wsUrl);
      unauthSocket.send({
        type: 'room:join',
        roomId: privateRoomId,
        deviceId: 'dev-unauth',
        deviceName: 'Blocked',
        platform: 'Test',
      });
      const pwErr = await unauthSocket.waitFor((m) => m.type === 'room:error');
      assert.equal(pwErr.code, 'PASSWORD_REQUIRED');
      await unauthSocket.close();

      // Join 2 allowed devices using signed authToken
      const s1 = await WsTestClient.connect(srv.wsUrl);
      s1.send({
        type: 'room:join',
        roomId: privateRoomId,
        deviceId: 'priv-dev-1',
        deviceName: 'Speaker 1',
        platform: 'Test',
        authToken: privateAuthToken,
      });
      await s1.waitFor((m) => m.type === 'room:state');

      const s2 = await WsTestClient.connect(srv.wsUrl);
      s2.send({
        type: 'room:join',
        roomId: privateRoomId,
        deviceId: 'priv-dev-2',
        deviceName: 'Speaker 2',
        platform: 'Test',
        authToken: privateAuthToken,
      });
      await s2.waitFor((m) => m.type === 'room:state');

      // 3rd device exceeds maxCapacity=2
      const s3 = await WsTestClient.connect(srv.wsUrl);
      s3.send({
        type: 'room:join',
        roomId: privateRoomId,
        deviceId: 'priv-dev-3',
        deviceName: 'Speaker 3',
        platform: 'Test',
        authToken: privateAuthToken,
      });
      const fullErr = await s3.waitFor((m) => m.type === 'room:error');
      assert.equal(fullErr.code, 'ROOM_FULL');

      await s1.close();
      await s2.close();
      await s3.close();
    });

    await testCase('Multi-client WebSocket playback sync, voting, chat, host_only enforcement, uploads, and reconnection', async () => {
      const host = await WsTestClient.connect(srv.wsUrl);
      host.send({ type: 'sync:ping', clientTime: 12345 });
      const pong = await host.waitFor((m) => m.type === 'sync:pong');
      assert.equal(pong.clientTime, 12345);
      assert.equal(typeof pong.serverTime, 'number');

      host.send({
        type: 'room:join',
        roomId: publicRoomId,
        deviceId: 'host-dev',
        deviceName: 'MacBook Aux',
        platform: 'macOS',
      });
      const hostInitial = await host.waitFor((m) => m.type === 'room:state');
      const hostUploadToken = String(hostInitial.yourUploadToken || '');
      assert.ok(hostUploadToken.length > 10);

      const guest = await WsTestClient.connect(srv.wsUrl);
      guest.send({
        type: 'room:join',
        roomId: publicRoomId,
        deviceId: 'guest-dev',
        deviceName: 'iPhone Pocket',
        platform: 'iOS Safari',
      });
      const guestJoined = await guest.waitFor(
        (m) => m.type === 'room:state' && (m.state as { devices: unknown[] }).devices.length === 2,
      );
      const joinedState = guestJoined.state as { hostDeviceId: string; devices: Array<{ id: string }> };
      assert.equal(joinedState.hostDeviceId, 'host-dev');

      // Host starts playback -> Guest receives isPlaying=true with anchorServerTime + anchorPositionSec
      host.send({ type: 'playback:play', positionSec: 5 });
      const guestPlayState = await guest.waitFor(
        (m) => m.type === 'room:state' && (m.state as { isPlaying: boolean }).isPlaying === true,
      );
      const pState = guestPlayState.state as { anchorPositionSec: number; anchorServerTime: number };
      assert.equal(pState.anchorPositionSec, 5);
      assert.ok(pState.anchorServerTime > Date.now() - 2000);

      // Host seeks -> Guest receives updated anchor
      host.send({ type: 'playback:seek', positionSec: 18 });
      await guest.waitFor(
        (m) =>
          m.type === 'room:state' &&
          Math.abs((m.state as { anchorPositionSec: number }).anchorPositionSec - 18) < 0.01,
      );

      // Switch to host_only mode -> Guest cannot pause
      host.send({ type: 'room:settings', controlMode: 'host_only' });
      await guest.waitFor(
        (m) => m.type === 'room:state' && (m.state as { controlMode: string }).controlMode === 'host_only',
      );
      guest.send({ type: 'playback:pause', positionSec: 18 });
      const denied = await guest.waitFor((m) => m.type === 'room:error');
      assert.ok(String(denied.message).includes('Only the host'));

      // Chat synchronization
      guest.send({ type: 'chat:send', text: 'Locked in from second device!' });
      await host.waitFor(
        (m) =>
          m.type === 'room:state' &&
          (m.state as { chat: Array<{ text: string }> }).chat.some(
            (c) => c.text === 'Locked in from second device!',
          ),
      );

      // Upload WAV track as host & verify HTTP 206 byte range streaming + cleanup on remove
      const badUpload = await fetch(`${srv.baseUrl}/api/rooms/${publicRoomId}/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav',
          'x-device-id': 'host-dev',
          'x-device-token': hostUploadToken,
        },
        body: new Uint8Array(Buffer.from('NOT_A_VALID_AUDIO_FILE')),
      });
      assert.equal(badUpload.status, 400);
      assert.equal(((await badUpload.json()) as Record<string, unknown>).code, 'INVALID_AUDIO');

      const wav = makeSilentWavBuffer();
      const goodUpload = await fetch(`${srv.baseUrl}/api/rooms/${publicRoomId}/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav',
          'x-device-id': 'host-dev',
          'x-device-token': hostUploadToken,
          'x-track-title': encodeURIComponent('Test 808 Stem'),
          'x-track-artist': encodeURIComponent('Unit Tester'),
          'x-track-duration': '12',
        },
        body: new Uint8Array(wav),
      });
      assert.equal(goodUpload.status, 201);
      const { track } = (await goodUpload.json()) as { track: { id: string; mediaUrl: string } };
      assert.ok(track.mediaUrl.startsWith('/api/media/'));

      const rangeResp = await fetch(`${srv.baseUrl}${track.mediaUrl}`, {
        headers: { Range: 'bytes=0-15' },
      });
      assert.equal(rangeResp.status, 206);
      const chunk = Buffer.from(await rangeResp.arrayBuffer());
      assert.equal(chunk.subarray(0, 4).toString('ascii'), 'RIFF');

      // Guest observes uploaded track, host removes it, media cleans up
      await guest.waitFor(
        (m) =>
          m.type === 'room:state' &&
          (m.state as { queue: Array<{ id: string }> }).queue.some((q) => q.id === track.id),
      );
      host.send({ type: 'queue:remove', trackId: track.id });
      await guest.waitFor(
        (m) =>
          m.type === 'room:state' &&
          !(m.state as { queue: Array<{ id: string }> }).queue.some((q) => q.id === track.id),
      );
      const removedMedia = await fetch(`${srv.baseUrl}${track.mediaUrl}`);
      assert.equal(removedMedia.status, 404);

      // Host explicit leave transfers host to guest
      host.send({ type: 'room:leave' });
      const transferred = await guest.waitFor(
        (m) => m.type === 'room:state' && (m.state as { hostDeviceId: string }).hostDeviceId === 'guest-dev',
      );
      assert.equal((transferred.state as { hostDeviceId: string }).hostDeviceId, 'guest-dev');

      // Reconnection restores state
      await guest.close();
      const guestReconnected = await WsTestClient.connect(srv.wsUrl);
      guestReconnected.send({
        type: 'room:join',
        roomId: publicRoomId,
        deviceId: 'guest-dev',
        deviceName: 'iPhone Pocket',
        platform: 'iOS Safari',
      });
      const restored = await guestReconnected.waitFor((m) => m.type === 'room:state');
      assert.equal((restored.state as { roomId: string }).roomId, publicRoomId);

      await host.close();
      await guestReconnected.close();
    });

    await testCase('SPA fallback serves built index.html on nested /room/:code refresh when dist exists', async () => {
      if (!fs.existsSync(path.resolve(process.cwd(), 'dist/index.html'))) {
        return;
      }
      const nested = await fetch(`${srv.baseUrl}/room/${publicRoomId}`);
      assert.equal(nested.status, 200);
      const html = await nested.text();
      assert.ok(html.includes('<div id="root"></div>'));
    });

    console.log(`\nAll ${passed} SyncBeats integration tests passed.`);
  } finally {
    await srv.stop();
  }
}

runTests().catch((err) => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
