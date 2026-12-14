import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import express from 'express';
import multer from 'multer';
import { IS_VERCEL, MAX_UPLOAD_MB, ORIGINALS_DIR, THUMBS_DIR, UPLOADS_DIR, UPLOAD_CHUNK_BYTES } from '../config.js';
import { db, addAuditLog } from '../db.js';
import {
  clearSessionCookie,
  createSessionToken,
  getTokenFromRequest,
  requireAdmin,
  setSessionCookie,
  verifyPassword,
  verifySessionToken
} from '../auth.js';
import { enqueueZipJob } from '../extractor.js';

export const adminRouter = express.Router();

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, _file, cb) => {
    cb(null, `${crypto.randomUUID()}.zip`);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_UPLOAD_MB * 1024 * 1024
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const validMime = [
      'application/zip',
      'application/x-zip-compressed',
      'multipart/x-zip',
      'application/octet-stream'
    ].includes(file.mimetype);
    if (ext === '.zip' || validMime) {
      cb(null, true);
    } else {
      cb(new Error('Only .zip archive files are allowed'));
    }
  }
});

adminRouter.get('/session', (req, res) => {
  const token = getTokenFromRequest(req);
  res.json({ authenticated: verifySessionToken(token) });
});

adminRouter.post('/login', (req, res) => {
  const { password } = req.body || {};
  if (!verifyPassword(password)) {
    return res.status(401).json({ error: 'Invalid admin password' });
  }
  const token = createSessionToken();
  setSessionCookie(res, token, req);
  return res.json({ authenticated: true });
});

adminRouter.post('/logout', (req, res) => {
  clearSessionCookie(res, req);
  res.json({ authenticated: false });
});

function finalizeZipUpload({ originalFilename, fileSize, zipPath }) {
  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO zip_jobs (id, original_filename, zip_size_bytes, status, created_at)
    VALUES (?, ?, ?, 'queued', ?)
  `).run(jobId, originalFilename, fileSize, now);

  addAuditLog({
    jobId,
    level: 'info',
    eventType: 'upload_received',
    message: `Uploaded ${originalFilename} (${(fileSize / (1024 * 1024)).toFixed(2)} MB). Queued for background extraction.`
  });

  const extractionPromise = enqueueZipJob(jobId, zipPath);
  return { jobId, extractionPromise };
}

function getSafeUploadSessionDir(uploadId) {
  if (typeof uploadId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uploadId)) {
    return null;
  }
  return path.join(UPLOADS_DIR, `session-${uploadId}`);
}

adminRouter.post('/upload/init', requireAdmin, async (req, res) => {
  const { filename, totalSize, totalChunks } = req.body || {};
  const cleanName = typeof filename === 'string' ? path.basename(filename.trim()) : '';
  const sizeNum = Number(totalSize);
  const chunksNum = Number(totalChunks);

  if (!cleanName || !cleanName.toLowerCase().endsWith('.zip')) {
    return res.status(400).json({ error: 'Only .zip archive files are allowed' });
  }
  if (!Number.isSafeInteger(sizeNum) || sizeNum <= 0) {
    return res.status(400).json({ error: 'Invalid totalSize' });
  }
  const maxBytes = MAX_UPLOAD_MB * 1024 * 1024;
  if (sizeNum > maxBytes) {
    return res.status(413).json({ error: `Archive exceeds maximum upload size of ${MAX_UPLOAD_MB} MB` });
  }
  if (IS_VERCEL && sizeNum > 250 * 1024 * 1024) {
    return res.status(507).json({
      error: 'Vercel Serverless /tmp cannot store multi-gigabyte uploads. Host the backend on Render/Railway with a persistent disk and set VITE_API_BASE.'
    });
  }

  const chunkSize = UPLOAD_CHUNK_BYTES;
  const expectedChunks = Math.ceil(sizeNum / chunkSize);
  if (!Number.isSafeInteger(chunksNum) || chunksNum !== expectedChunks) {
    return res.status(400).json({ error: 'Invalid totalChunks for configured chunkSize' });
  }

  const uploadId = crypto.randomUUID();
  const sessionDir = getSafeUploadSessionDir(uploadId);
  await fsp.mkdir(sessionDir, { recursive: true });

  const meta = {
    uploadId,
    filename: cleanName,
    totalSize: sizeNum,
    chunkSize,
    totalChunks: expectedChunks,
    createdAt: new Date().toISOString()
  };

  await Promise.all([
    fsp.writeFile(path.join(sessionDir, 'meta.json'), JSON.stringify(meta)),
    fsp.writeFile(path.join(sessionDir, 'archive.zip.part'), Buffer.alloc(0)),
    fsp.writeFile(path.join(sessionDir, 'chunks.bin'), Buffer.alloc(expectedChunks))
  ]);

  return res.status(201).json({ uploadId, chunkSize, totalChunks: expectedChunks });
});

adminRouter.post(
  '/upload/chunk',
  requireAdmin,
  express.raw({ type: 'application/octet-stream', limit: '6mb' }),
  async (req, res) => {
    const uploadId = String(req.query.uploadId || req.headers['x-upload-id'] || '');
    const chunkIndex = Number(req.query.chunkIndex ?? req.headers['x-chunk-index']);
    const sessionDir = getSafeUploadSessionDir(uploadId);

    if (!sessionDir) {
      return res.status(400).json({ error: 'Invalid uploadId' });
    }

    let meta;
    try {
      meta = JSON.parse(await fsp.readFile(path.join(sessionDir, 'meta.json'), 'utf8'));
    } catch {
      return res.status(404).json({
        error: 'Upload session not found on server. If running on Vercel Serverless, /tmp is not shared across instances — use Render/Railway backend with VITE_API_BASE.'
      });
    }

    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
      return res.status(400).json({ error: 'Invalid chunkIndex' });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: 'Empty chunk payload' });
    }

    const expectedStart = chunkIndex * meta.chunkSize;
    const expectedLen = Math.min(meta.chunkSize, meta.totalSize - expectedStart);
    if (req.body.length !== expectedLen) {
      return res.status(400).json({ error: `Unexpected chunk size (${req.body.length} bytes, expected ${expectedLen})` });
    }

    const partPath = path.join(sessionDir, 'archive.zip.part');
    const bitmapPath = path.join(sessionDir, 'chunks.bin');

    const [partHandle, bitmapHandle] = await Promise.all([
      fsp.open(partPath, 'r+'),
      fsp.open(bitmapPath, 'r+')
    ]);
    try {
      await partHandle.write(req.body, 0, req.body.length, expectedStart);
      await bitmapHandle.write(Buffer.from([1]), 0, 1, chunkIndex);
    } finally {
      await Promise.all([partHandle.close(), bitmapHandle.close()]);
    }

    return res.json({ ok: true, chunkIndex, bytes: req.body.length });
  }
);

adminRouter.post('/upload/complete', requireAdmin, async (req, res) => {
  const { uploadId } = req.body || {};
  const sessionDir = getSafeUploadSessionDir(uploadId);
  if (!sessionDir) {
    return res.status(400).json({ error: 'Invalid uploadId' });
  }

  let meta;
  try {
    meta = JSON.parse(await fsp.readFile(path.join(sessionDir, 'meta.json'), 'utf8'));
  } catch {
    return res.status(404).json({ error: 'Upload session not found' });
  }

  const bitmap = await fsp.readFile(path.join(sessionDir, 'chunks.bin'));
  for (let i = 0; i < meta.totalChunks; i += 1) {
    if (bitmap[i] !== 1) {
      return res.status(400).json({ error: `Missing chunk ${i + 1} of ${meta.totalChunks}` });
    }
  }

  const partPath = path.join(sessionDir, 'archive.zip.part');
  const stat = await fsp.stat(partPath);
  if (stat.size !== meta.totalSize) {
    return res.status(400).json({ error: `Uploaded file size mismatch (${stat.size} vs ${meta.totalSize} bytes)` });
  }

  const finalZipPath = path.join(UPLOADS_DIR, `${crypto.randomUUID()}.zip`);
  await fsp.rename(partPath, finalZipPath);
  await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});

  const { jobId, extractionPromise } = finalizeZipUpload({
    originalFilename: meta.filename,
    fileSize: meta.totalSize,
    zipPath: finalZipPath
  });

  if (IS_VERCEL) {
    await extractionPromise;
  }

  const job = db.prepare(`SELECT * FROM zip_jobs WHERE id = ?`).get(jobId);
  return res.status(202).json({ job });
});

adminRouter.delete('/upload/:uploadId', requireAdmin, async (req, res) => {
  const sessionDir = getSafeUploadSessionDir(req.params.uploadId);
  if (!sessionDir) {
    return res.status(400).json({ error: 'Invalid uploadId' });
  }
  await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
  return res.json({ ok: true });
});

adminRouter.post('/upload', requireAdmin, (req, res) => {
  upload.single('zip')(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Please select a .zip file to upload' });
    }

    const { jobId, extractionPromise } = finalizeZipUpload({
      originalFilename: req.file.originalname,
      fileSize: req.file.size,
      zipPath: req.file.path
    });

    if (IS_VERCEL) {
      await extractionPromise;
    }

    const job = db.prepare(`SELECT * FROM zip_jobs WHERE id = ?`).get(jobId);
    return res.status(202).json({ job });
  });
});

adminRouter.get('/jobs', requireAdmin, (_req, res) => {
  const jobs = db.prepare(`
    SELECT * FROM zip_jobs ORDER BY created_at DESC
  `).all();

  const summary = db.prepare(`
    SELECT
      COUNT(*) AS totalJobs,
      COALESCE(SUM(total_images), 0) AS totalImagesDetected,
      COALESCE(SUM(extracted_count), 0) AS totalExtracted,
      COALESCE(SUM(failed_count), 0) AS totalFailed,
      COALESCE(SUM(skipped_count), 0) AS totalSkipped,
      SUM(CASE WHEN status IN ('queued', 'scanning', 'extracting') THEN 1 ELSE 0 END) AS activeJobs
    FROM zip_jobs
  `).get();

  const storageSummary = db.prepare(`
    SELECT COUNT(*) AS storedImages, COALESCE(SUM(size_bytes), 0) AS totalOriginalBytes FROM images
  `).get();

  res.json({
    jobs,
    summary: {
      ...summary,
      storedImages: storageSummary.storedImages,
      totalOriginalBytes: storageSummary.totalOriginalBytes
    }
  });
});

adminRouter.get('/jobs/:id', requireAdmin, (req, res) => {
  const job = db.prepare(`SELECT * FROM zip_jobs WHERE id = ?`).get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'ZIP job not found' });
  }

  const logs = db.prepare(`
    SELECT * FROM audit_logs WHERE job_id = ? ORDER BY id DESC LIMIT 500
  `).all(req.params.id);

  return res.json({ job, logs });
});

adminRouter.get('/audit-logs', requireAdmin, (req, res) => {
  const jobId = typeof req.query.jobId === 'string' ? req.query.jobId.trim() : '';
  const level = typeof req.query.level === 'string' ? req.query.level.trim().toLowerCase() : '';
  const limit = Math.min(500, Math.max(1, Number.parseInt(req.query.limit, 10) || 150));

  const whereClauses = [];
  const params = [];

  if (jobId && jobId !== 'ALL') {
    whereClauses.push('a.job_id = ?');
    params.push(jobId);
  }
  if (level && level !== 'all') {
    whereClauses.push('a.level = ?');
    params.push(level);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const logs = db.prepare(`
    SELECT
      a.*,
      j.original_filename AS zip_filename
    FROM audit_logs a
    LEFT JOIN zip_jobs j ON j.id = a.job_id
    ${whereSql}
    ORDER BY a.id DESC
    LIMIT ?
  `).all(...params, limit);

  res.json({ logs });
});

adminRouter.delete('/jobs/:id', requireAdmin, async (req, res) => {
  const job = db.prepare(`SELECT * FROM zip_jobs WHERE id = ?`).get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'ZIP job not found' });
  }
  if (['queued', 'scanning', 'extracting'].includes(job.status)) {
    return res.status(409).json({ error: 'Cannot delete a ZIP job while extraction is in progress' });
  }

  db.prepare(`DELETE FROM zip_jobs WHERE id = ?`).run(job.id);

  await Promise.all([
    fsp.rm(path.join(ORIGINALS_DIR, job.id), { recursive: true, force: true }),
    fsp.rm(path.join(THUMBS_DIR, job.id), { recursive: true, force: true })
  ]);

  addAuditLog({
    jobId: null,
    level: 'info',
    eventType: 'job_deleted',
    message: `Deleted ZIP batch "${job.original_filename}" (${job.extracted_count} images removed).`,
    details: { deletedJobId: job.id, originalFilename: job.original_filename }
  });

  return res.json({ ok: true });
});

