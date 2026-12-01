import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import vercelHandler from '../api/index.js';
import {
  findAvailableSlotIndex,
  mapRtdbRoomToState,
  omitUndefined,
  pickNextHostUid,
  sortQueueTracks,
  type RawRtdbRoom,
} from '../src/lib/roomStateMapper.js';

interface TestServer {
  baseUrl: string;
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
      ROOM_PASSWORD_PEPPER: 'syncbeats-automated-test-pepper-0123456789abcdef',
      ALLOWED_ORIGINS: 'https://syncbeats-five.vercel.app',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr?.on('data', (chunk) => {
    stderrBuf += chunk.toString();
  });

  const baseUrl = `http://127.0.0.1:${port}`;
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
      // Wait for server listen
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  if (!ready) {
    child.kill('SIGKILL');
    throw new Error(`Timed out waiting for SyncBeats test server: ${stderrBuf}`);
  }

  return {
    baseUrl,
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

  const testCase = async (name: string, fn: () => Promise<void> | void) => {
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
    await testCase('Health endpoint reports firebase-rtdb mode and legacy /api/rooms returns refresh guidance', async () => {
      const resp = await fetch(`${srv.baseUrl}/api/health`);
      assert.equal(resp.status, 200);
      assert.ok(resp.headers.get('x-request-id'));
      const data = (await resp.json()) as Record<string, unknown>;
      assert.equal(data.ok, true);
      assert.equal(data.mode, 'firebase-rtdb');
      assert.equal(data.ephemeralMediaSupported, true);

      const legacyResp = await fetch(`${srv.baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomName: 'Legacy' }),
      });
      assert.equal(legacyResp.status, 410);
      const legacyBody = (await legacyResp.json()) as Record<string, unknown>;
      assert.equal(legacyBody.code, 'CLIENT_REFRESH_REQUIRED');

      const fbUnset = await fetch(`${srv.baseUrl}/api/firebase-config`);
      assert.equal(fbUnset.status, 200);
      const fbUnsetJson = (await fbUnset.json()) as {
        configured: boolean;
        config: unknown;
        missing: string[];
      };
      assert.equal(fbUnsetJson.configured, false);
      assert.equal(fbUnsetJson.config, null);
      assert.equal(fbUnsetJson.missing.length, 5);
    });

    await testCase('Vercel api/index rewrite handler forwards __path cleanly and enforces serverless mode', async () => {
      const prevVercel = process.env.VERCEL;
      process.env.VERCEL = '1';
      const vercelSrv = http.createServer((req, res) => {
        vercelHandler(req, res);
      });
      await new Promise<void>((resolve) => vercelSrv.listen(0, '127.0.0.1', resolve));
      const addr = vercelSrv.address() as net.AddressInfo;
      const vBase = `http://127.0.0.1:${addr.port}`;

      try {
        const healthResp = await fetch(`${vBase}/api/index?__path=health`);
        assert.equal(healthResp.status, 200);
        const healthJson = (await healthResp.json()) as Record<string, unknown>;
        assert.equal(healthJson.mode, 'firebase-rtdb');
        assert.equal(healthJson.ephemeralMediaSupported, false);

        const uploadResp = await fetch(`${vBase}/api/index?__path=rooms/TEST12/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'audio/wav' },
          body: new Uint8Array(makeSilentWavBuffer()),
        });
        assert.equal(uploadResp.status, 501);
        const uploadJson = (await uploadResp.json()) as Record<string, unknown>;
        assert.equal(uploadJson.code, 'SERVERLESS_MEDIA_UNSUPPORTED');

        // Verify runtime Firebase config normalization and zero secret leakage when env vars exist
        const prevFb = {
          k: process.env.FIREBASE_API_KEY,
          a: process.env.FIREBASE_AUTH_DOMAIN,
          p: process.env.FIREBASE_PROJECT_ID,
          d: process.env.FIREBASE_DATABASE_URL,
          i: process.env.FIREBASE_APP_ID,
        };
        process.env.FIREBASE_API_KEY = '"test-api-key"';
        process.env.FIREBASE_AUTH_DOMAIN = 'syncbeats-test.firebaseapp.com';
        process.env.FIREBASE_PROJECT_ID = 'syncbeats-test';
        process.env.FIREBASE_DATABASE_URL = 'https://syncbeats-test-default-rtdb.firebaseio.com/';
        process.env.FIREBASE_APP_ID = '1:123456:web:abcdef';
        try {
          const fbCfgResp = await fetch(`${vBase}/api/index?__path=firebase-config`);
          assert.equal(fbCfgResp.status, 200);
          assert.equal(fbCfgResp.headers.get('cache-control'), 'no-store');
          const fbCfgJson = (await fbCfgResp.json()) as {
            configured: boolean;
            config: Record<string, string>;
            missing: string[];
          };
          assert.equal(fbCfgJson.configured, true);
          assert.deepEqual(fbCfgJson.missing, []);
          assert.equal(fbCfgJson.config.apiKey, 'test-api-key');
          assert.equal(
            fbCfgJson.config.databaseURL,
            'https://syncbeats-test-default-rtdb.firebaseio.com',
          );
          assert.equal('ROOM_PASSWORD_PEPPER' in fbCfgJson.config, false);
        } finally {
          for (const [envName, val] of [
            ['FIREBASE_API_KEY', prevFb.k],
            ['FIREBASE_AUTH_DOMAIN', prevFb.a],
            ['FIREBASE_PROJECT_ID', prevFb.p],
            ['FIREBASE_DATABASE_URL', prevFb.d],
            ['FIREBASE_APP_ID', prevFb.i],
          ] as const) {
            if (val === undefined) delete process.env[envName];
            else process.env[envName] = val;
          }
        }
      } finally {
        if (prevVercel === undefined) delete process.env.VERCEL;
        else process.env.VERCEL = prevVercel;
        await new Promise<void>((resolve) => vercelSrv.close(() => resolve()));
      }
    });

    await testCase('CORS allows configured Vercel origin and rejects unauthorized origins', async () => {
      const allowed = await fetch(`${srv.baseUrl}/api/health`, {
        headers: { Origin: 'https://syncbeats-five.vercel.app' },
      });
      assert.equal(allowed.status, 200);
      assert.equal(
        allowed.headers.get('access-control-allow-origin'),
        'https://syncbeats-five.vercel.app',
      );
      assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');

      const rejected = await fetch(`${srv.baseUrl}/api/rooms/derive-key`, {
        method: 'POST',
        headers: {
          Origin: 'https://evil.invalid',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ password: 'secret' }),
      });
      assert.equal(rejected.status, 403);
      const body = (await rejected.json()) as Record<string, unknown>;
      assert.equal(body.code, 'CORS_FORBIDDEN');
    });

    await testCase('Room password scrypt key derivation validates inputs, matches deterministically, and rejects mismatches', async () => {
      const badJson = await fetch(`${srv.baseUrl}/api/rooms/derive-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad',
      });
      assert.equal(badJson.status, 400);
      assert.equal(((await badJson.json()) as Record<string, unknown>).code, 'INVALID_JSON');

      const emptyPw = await fetch(`${srv.baseUrl}/api/rooms/derive-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: '   ' }),
      });
      assert.equal(emptyPw.status, 400);
      assert.equal(((await emptyPw.json()) as Record<string, unknown>).code, 'INVALID_PASSWORD');

      const badSalt = await fetch(`${srv.baseUrl}/api/rooms/derive-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'drop808', salt: 'not-hex!' }),
      });
      assert.equal(badSalt.status, 400);
      assert.equal(((await badSalt.json()) as Record<string, unknown>).code, 'INVALID_SALT');

      const first = await fetch(`${srv.baseUrl}/api/rooms/derive-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'dons-den-secret' }),
      });
      assert.equal(first.status, 200);
      const d1 = (await first.json()) as { salt: string; key: string };
      assert.match(d1.salt, /^[a-f0-9]{32}$/);
      assert.match(d1.key, /^[a-f0-9]{64}$/);

      const second = await fetch(`${srv.baseUrl}/api/rooms/derive-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'dons-den-secret', salt: d1.salt }),
      });
      assert.equal(second.status, 200);
      const d2 = (await second.json()) as { salt: string; key: string };
      assert.equal(d2.key, d1.key);

      const wrong = await fetch(`${srv.baseUrl}/api/rooms/derive-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password', salt: d1.salt }),
      });
      assert.equal(wrong.status, 200);
      const d3 = (await wrong.json()) as { salt: string; key: string };
      assert.notEqual(d3.key, d1.key);
    });

    await testCase('Track resolver parses YouTube, Spotify, Direct MP3 and blocks unsafe internal URLs', async () => {
      for (const unsafe of [
        'http://127.0.0.1:3000/beat.mp3',
        'http://169.254.169.254/latest/meta-data/',
        'javascript:alert(1)',
      ]) {
        const res = await fetch(`${srv.baseUrl}/api/tracks/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: unsafe }),
        });
        assert.equal(res.status, 400);
      }

      const ytRes = await fetch(`${srv.baseUrl}/api/tracks/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://youtu.be/dQw4w9WgXcQ',
          addedBy: 'Host Mac',
          addedByDeviceId: 'uid-host',
        }),
      });
      assert.equal(ytRes.status, 200);
      const { track: yt } = (await ytRes.json()) as { track: Record<string, unknown> };
      assert.equal(yt.provider, 'youtube');
      assert.equal(yt.youtubeId, 'dQw4w9WgXcQ');
      assert.ok(Array.isArray(yt.slideUrls) && yt.slideUrls.length >= 4);

      const spRes = await fetch(`${srv.baseUrl}/api/tracks/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=tracking123',
        }),
      });
      assert.equal(spRes.status, 200);
      const { track: sp } = (await spRes.json()) as { track: Record<string, unknown> };
      assert.equal(sp.provider, 'spotify');
      assert.equal(String(sp.externalUrl).includes('si='), false);

      const mp3Res = await fetch(`${srv.baseUrl}/api/tracks/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://cdn.example.com/audio/rooftop-cypher.mp3',
          title: 'Rooftop Cypher',
          artist: 'Crate 808',
        }),
      });
      assert.equal(mp3Res.status, 200);
      const { track: mp3 } = (await mp3Res.json()) as { track: Record<string, unknown> };
      assert.equal(mp3.provider, 'direct_url');
      assert.equal(mp3.title, 'Rooftop Cypher');
    });

    await testCase('Local dev audio upload validates magic bytes and streams HTTP 206 byte ranges', async () => {
      const badUpload = await fetch(`${srv.baseUrl}/api/rooms/TEST01/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: new Uint8Array(Buffer.from('NOT_AUDIO_BYTES')),
      });
      assert.equal(badUpload.status, 400);
      assert.equal(((await badUpload.json()) as Record<string, unknown>).code, 'INVALID_AUDIO');

      const goodUpload = await fetch(`${srv.baseUrl}/api/rooms/TEST01/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav',
          'x-device-id': 'uid-host',
          'x-track-title': encodeURIComponent('Test 808 Stem'),
          'x-track-duration': '18',
        },
        body: new Uint8Array(makeSilentWavBuffer()),
      });
      assert.equal(goodUpload.status, 201);
      const { track } = (await goodUpload.json()) as { track: { id: string; mediaUrl: string } };
      assert.ok(track.mediaUrl.startsWith('/api/media/'));

      const rangeResp = await fetch(`${srv.baseUrl}${track.mediaUrl}`, {
        headers: { Range: 'bytes=0-15' },
      });
      assert.equal(rangeResp.status, 206);
      const bytes = Buffer.from(await rangeResp.arrayBuffer());
      assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF');
    });

    await testCase('Firebase database.rules.json enforces auth, private secrets, capacity, and owner protections', () => {
      const rulesRaw = fs.readFileSync(path.resolve(process.cwd(), 'database.rules.json'), 'utf8');
      const rulesDoc = JSON.parse(rulesRaw) as {
        rules: {
          '.read': boolean;
          '.write': boolean;
          roomMeta: { $roomId: Record<string, string> };
          roomSecrets: { $roomId: { '.read': boolean; '.write': string } };
          roomDirectory: { '.read': string; $roomId: Record<string, string> };
          rooms: {
            $roomId: {
              '.read': string;
              '.write': string;
              members: { $uid: Record<string, string> };
              kicked: { $uid: Record<string, string> };
              meta: { ownerUid: Record<string, string>; hostUid: Record<string, string>; controlMode: Record<string, string> };
              slots: { $slotKey: Record<string, string> };
              devices: { $uid: Record<string, string> };
              playback: Record<string, string>;
              chat: { $msgId: Record<string, string> };
            };
          };
        };
      };

      assert.equal(rulesDoc.rules['.read'], false);
      assert.equal(rulesDoc.rules['.write'], false);
      assert.equal(rulesDoc.rules.roomSecrets.$roomId['.read'], false);
      assert.ok(rulesDoc.rules.roomMeta.$roomId['.read'].includes('auth != null'));
      assert.ok(rulesDoc.rules.rooms.$roomId['.read'].includes('hasPassword'));
      assert.ok(rulesDoc.rules.rooms.$roomId['.read'].includes('members'));
      assert.ok(rulesDoc.rules.rooms.$roomId['.write'].includes("ownerUid').val() === auth.uid"));
      assert.equal(rulesDoc.rules.rooms.$roomId.meta.ownerUid['.write'], 'false');
      assert.ok(rulesDoc.rules.rooms.$roomId.members.$uid['.write'].includes('roomSecrets'));
      assert.ok(rulesDoc.rules.rooms.$roomId.members.$uid['.write'].includes('kicked'));
      assert.ok(rulesDoc.rules.rooms.$roomId.slots.$slotKey['.validate'].includes('maxCapacity'));
      assert.ok(rulesDoc.rules.rooms.$roomId.playback['.write'].includes('hostUid'));
      assert.ok(rulesDoc.rules.rooms.$roomId.chat.$msgId['.validate'].includes('auth.uid'));
    });

    await testCase('RTDB room state mapper, queue voting, slot allocation, and host failover work across clients', () => {
      const rawRoom: RawRtdbRoom = {
        meta: {
          roomId: 'DON808',
          roomName: 'Dons Den',
          visibility: 'private',
          hasPassword: true,
          maxCapacity: 2,
          controlMode: 'collaborative',
          ownerUid: 'uid-host',
          hostUid: 'uid-host',
          updatedAt: 1000,
        },
        playback: {
          currentTrackId: 'builtin-afterhours',
          isPlaying: true,
          anchorPositionSec: 12.5,
          anchorServerTime: 5000,
          version: 2,
          updatedBy: 'uid-host',
        },
        slots: {
          '0': { uid: 'uid-host', slot: 0 },
          '1': { uid: 'uid-guest', slot: 1 },
        },
        devices: {
          'uid-host': {
            id: 'uid-host',
            slot: 0,
            name: 'MacBook Host',
            platform: 'macOS',
            online: true,
            joinedAt: 100,
            lastSeenAt: 1000,
            audioReady: true,
          },
          'uid-guest': {
            id: 'uid-guest',
            slot: 1,
            name: 'iPhone Speaker',
            platform: 'iOS Safari',
            online: true,
            joinedAt: 200,
            lastSeenAt: 1000,
            audioReady: true,
          },
        },
        queue: {
          'builtin-afterhours': {
            id: 'builtin-afterhours',
            title: '808 Afterhours',
            artist: 'Metro District',
            durationSec: 40,
            bpm: 140,
            sourceType: 'builtin',
            provider: 'builtin',
            addedBy: 'Beat Crate',
            addedByDeviceId: 'system',
            addedAt: 100,
          },
          'builtin-boombap': {
            id: 'builtin-boombap',
            title: '94 Boom Bap',
            artist: 'Crate Diggers',
            durationSec: 40,
            bpm: 92,
            sourceType: 'builtin',
            provider: 'builtin',
            addedBy: 'Beat Crate',
            addedByDeviceId: 'system',
            addedAt: 101,
          },
          'builtin-drill': {
            id: 'builtin-drill',
            title: 'Southside Stunt',
            artist: 'Block 808',
            durationSec: 40,
            bpm: 144,
            sourceType: 'builtin',
            provider: 'builtin',
            addedBy: 'Beat Crate',
            addedByDeviceId: 'system',
            addedAt: 102,
            votes: { 'uid-host': true, 'uid-guest': true },
          },
        },
        chat: {
          'm-2': {
            id: 'm-2',
            deviceId: 'uid-guest',
            senderName: 'iPhone Speaker',
            text: 'Synced cleanly!',
            timestamp: 2000,
          },
          'm-1': {
            id: 'm-1',
            deviceId: 'uid-host',
            senderName: 'MacBook Host',
            text: 'Dropping beat now',
            timestamp: 1500,
          },
        },
      };

      const mapped = mapRtdbRoomToState('DON808', rawRoom);
      assert.ok(mapped);
      assert.equal(mapped.roomName, 'Dons Den');
      assert.equal(mapped.isPlaying, true);
      assert.equal(mapped.anchorPositionSec, 12.5);
      // Active track stays at index 0; upvoted track rises to index 1
      assert.equal(mapped.queue[0].id, 'builtin-afterhours');
      assert.equal(mapped.queue[1].id, 'builtin-drill');
      assert.equal(mapped.queue[1].votes.length, 2);
      assert.equal(mapped.chat[0].id, 'm-1');
      assert.equal(mapped.chat[1].id, 'm-2');

      // Capacity full check when both slots online
      const fullCheck = findAvailableSlotIndex(rawRoom.slots, rawRoom.devices, 'uid-third', 2);
      assert.deepEqual(fullCheck, {});

      // Host disconnects -> failover chooses online earliest guest
      assert.equal(pickNextHostUid(mapped.devices, 'uid-host'), null);
      const offlineHostDevices = mapped.devices.map((d) =>
        d.id === 'uid-host' ? { ...d, online: false } : d,
      );
      assert.equal(pickNextHostUid(offlineHostDevices, 'uid-host'), 'uid-guest');

      // Existing slot reuse & offline eviction
      assert.deepEqual(
        findAvailableSlotIndex(rawRoom.slots, rawRoom.devices, 'uid-guest', 2),
        { reuseSlot: 1 },
      );
      const afterDisconnectDevices = {
        ...rawRoom.devices,
        'uid-guest': { ...rawRoom.devices!['uid-guest'], online: false },
      };
      assert.deepEqual(
        findAvailableSlotIndex(rawRoom.slots, afterDisconnectDevices, 'uid-third', 2),
        { evictOfflineSlot: 1 },
      );

      // Undefined property stripping for RTDB writes
      const clean = omitUndefined({ a: 'ok', b: undefined, c: 123 });
      assert.equal('b' in clean, false);
      assert.equal(clean.a, 'ok');

      // Verify sortQueueTracks falls back cleanly if currentTrackId missing
      const fallbackSort = sortQueueTracks(rawRoom.queue, 'deleted-track');
      assert.equal(fallbackSort.currentTrackIndex, 0);
      assert.equal(fallbackSort.queue.length, 3);
    });

    await testCase('SPA fallback serves built index.html on nested /room/:code refresh when dist exists', async () => {
      if (!fs.existsSync(path.resolve(process.cwd(), 'dist/index.html'))) {
        return;
      }
      const nested = await fetch(`${srv.baseUrl}/room/DON808`);
      assert.equal(nested.status, 200);
      const html = await nested.text();
      assert.ok(html.includes('<div id="root"></div>'));
    });

    console.log(`\nAll ${passed} SyncBeats tests passed.`);
  } finally {
    await srv.stop();
  }
}

runTests().catch((err) => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
