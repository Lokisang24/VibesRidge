import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createApp } from './server/app.ts';
import { validateRuntimeConfig } from './server/config.ts';
import { bootstrapFirstAdminFromEnvAsync } from './server/create-admin.ts';
import { closeDatabase, initDatabase } from './server/db.ts';
import { runReconciliationTickAsync } from './server/payments.ts';
import {
  assertDatabaseDriverSupportedForStartup,
  closePgPool,
  ensurePgSchemaMigrated,
  initPgPool,
} from './server/pg.ts';

async function startServer() {
  validateRuntimeConfig();
  const driver = assertDatabaseDriverSupportedForStartup();
  if (driver === 'postgres') {
    await initPgPool();
    await ensurePgSchemaMigrated();
  } else {
    initDatabase();
  }

  try {
    const bootstrapResult = await bootstrapFirstAdminFromEnvAsync();
    if (bootstrapResult.created) {
      console.log('Development administrator account bootstrapped via ADMIN_BOOTSTRAP_ENABLED.');
    }
  } catch (err) {
    console.error(
      'Admin bootstrap skipped:',
      err instanceof Error ? err.message : 'Invalid bootstrap configuration.'
    );
  }
  await runReconciliationTickAsync();
  const reconciliationTimer = setInterval(() => {
    void runReconciliationTickAsync();
  }, 5 * 60 * 1000);
  reconciliationTimer.unref?.();

  const app = createApp();
  const httpServer = http.createServer(app);
  const rawDistDir = path.resolve(process.cwd(), 'dist');
  const compiledDir = path.resolve(process.cwd(), 'compiled');
  const distDir = fs.existsSync(rawDistDir) ? rawDistDir : compiledDir;
  const hasVite = fs.existsSync(path.resolve(process.cwd(), 'node_modules/vite'));
  const isProd =
    process.env.NODE_ENV === 'production' ||
    process.argv.includes('--prod') ||
    (!hasVite && fs.existsSync(distDir));

  if (!isProd) {
    const unregisterSwScript = [
      "self.addEventListener('install', () => { self.skipWaiting(); });",
      "self.addEventListener('activate', (event) => {",
      '  event.waitUntil((async () => {',
      '    try {',
      '      const keys = await caches.keys();',
      '      await Promise.all(keys.map((k) => caches.delete(k)));',
      '    } catch {}',
      '    try { await self.registration.unregister(); } catch {}',
      '    try {',
      "      const clients = await self.clients.matchAll({ type: 'window' });",
      '      for (const client of clients) { client.navigate(client.url); }',
      '    } catch {}',
      '  })());',
      '});',
    ].join('\n');
    app.get(['/sw.js', '/dev-sw.js'], (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.send(unregisterSwScript);
    });

    const disableHmr = process.env.DISABLE_HMR === 'true';
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: disableHmr ? false : { server: httpServer },
        ws: disableHmr ? false : { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(
      express.static(distDir, {
        setHeaders(res, filePath) {
          const base = path.basename(filePath);
          if (base === 'index.html' || base === 'sw.js' || base.startsWith('workbox-')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          }
        },
      })
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(reconciliationTimer);
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    if (driver === 'postgres') {
      await closePgPool();
    } else {
      closeDatabase();
    }
  };
  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });

  const port = Number(process.env.PORT) || 3000;
  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`VibesRidge running on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start VibesRidge server:', err instanceof Error ? err.message : 'Unknown error');
  process.exit(1);
});
