import path from 'node:path';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import express from 'express';
import multer from 'multer';
import { IS_VERCEL, MAX_UPLOAD_MB, ORIGINALS_DIR, THUMBS_DIR, UPLOADS_DIR } from '../config.js';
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

adminRouter.post('/upload', requireAdmin, (req, res) => {
  upload.single('zip')(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Please select a .zip file to upload' });
    }

    const jobId = crypto.randomUUID();
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO zip_jobs (id, original_filename, zip_size_bytes, status, created_at)
      VALUES (?, ?, ?, 'queued', ?)
    `).run(jobId, req.file.originalname, req.file.size, now);

    addAuditLog({
      jobId,
      level: 'info',
      eventType: 'upload_received',
      message: `Uploaded ${req.file.originalname} (${(req.file.size / (1024 * 1024)).toFixed(2)} MB). Queued for background extraction.`
    });

    const extractionPromise = enqueueZipJob(jobId, req.file.path);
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

