import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { CLIENT_DIST_DIR, CORS_ORIGINS, IS_VERCEL, PORT, ensureDirectories } from './config.js';
import { recoverInterruptedJobs } from './extractor.js';
import { publicRouter } from './routes/public.js';
import { adminRouter } from './routes/admin.js';

ensureDirectories();
recoverInterruptedJobs();

const app = express();
app.set('trust proxy', 1);

if (CORS_ORIGINS.length > 0) {
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && (CORS_ORIGINS.includes('*') || CORS_ORIGINS.includes(origin))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Upload-Id,X-Chunk-Index');
    }
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    return next();
  });
}

app.use(express.json());

app.use(publicRouter);
app.use('/api/admin', adminRouter);

if (fs.existsSync(CLIENT_DIST_DIR)) {
  app.use(express.static(CLIENT_DIST_DIR));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/files/')) {
      return next();
    }
    return res.sendFile(path.join(CLIENT_DIST_DIR, 'index.html'));
  });
} else if (!IS_VERCEL && process.env.NODE_ENV === 'production') {
  console.warn(`Client build not found at ${CLIENT_DIST_DIR}. Run "npm run build" to serve the UI.`);
}

app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

if (!IS_VERCEL) {
  app.listen(PORT, () => {
    console.log(`Server listening on http://localhost:${PORT}`);
  });
}

export default app;

