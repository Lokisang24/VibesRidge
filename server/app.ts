import express, { type Express } from 'express';
import { getTrustProxySetting } from './config.ts';
import { registerRoutes } from './routes.ts';

export function createApp(): Express {
  const app = express();
  app.set('trust proxy', getTrustProxySetting());
  app.use((req, res, next) => {
    let decoded = req.path;
    try {
      decoded = decodeURIComponent(req.path);
    } catch {
      res.status(400).end();
      return;
    }
    const lower = decoded.toLowerCase();
    if (
      lower === '/backups' ||
      lower.startsWith('/backups/') ||
      lower === '/data' ||
      lower.startsWith('/data/') ||
      lower === '/server' ||
      lower.startsWith('/server/') ||
      lower.startsWith('/.env') ||
      /\.(db|db-wal|db-shm|sqlite|sqlite3|sql|bak|enc)$/i.test(lower)
    ) {
      res.status(404).end();
      return;
    }
    next();
  });
  app.use((_req, res, next) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.json({ limit: '5mb' }));
  registerRoutes(app);
  return app;
}
