import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { app, cleanupExpiredMedia } from './server/app.js';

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
  const cleanupTimer = setInterval(cleanupExpiredMedia, 60_000);
  cleanupTimer.unref();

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

  const server = http.createServer(app);
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`SyncBeats server listening on http://0.0.0.0:${PORT} (Firebase RTDB mode)`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down SyncBeats server cleanly...`);
    clearInterval(cleanupTimer);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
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
