import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { ORIGINALS_DIR, THUMBS_DIR } from '../config.js';
import { db } from '../db.js';

export const publicRouter = express.Router();

const SORT_SQL = {
  newest: 'i.created_at DESC, i.id ASC',
  oldest: 'i.created_at ASC, i.id ASC',
  name_asc: 'i.filename COLLATE NOCASE ASC, i.id ASC',
  name_desc: 'i.filename COLLATE NOCASE DESC, i.id ASC',
  size_desc: 'i.size_bytes DESC, i.id ASC',
  size_asc: 'i.size_bytes ASC, i.id ASC'
};

function mapImageRow(row) {
  return {
    id: row.id,
    jobId: row.job_id,
    batchName: row.batch_name || null,
    filename: row.filename,
    entryPath: row.entry_path,
    mimeType: row.mime_type,
    format: row.format,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    createdAt: row.created_at,
    thumbUrl: `/files/thumb/${row.id}`,
    originalUrl: `/files/original/${row.id}`,
    downloadUrl: `/files/download/${row.id}`
  };
}

publicRouter.get('/api/health', (_req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() });
});

publicRouter.get('/api/images', (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 60));
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const format = typeof req.query.format === 'string' ? req.query.format.trim().toUpperCase() : '';
  const jobId = typeof req.query.jobId === 'string' ? req.query.jobId.trim() : '';
  const sortKey = typeof req.query.sort === 'string' && SORT_SQL[req.query.sort] ? req.query.sort : 'newest';

  const whereClauses = [];
  const params = [];

  if (q) {
    whereClauses.push('(i.filename LIKE ? OR i.entry_path LIKE ?)');
    params.push(`%${q}%`, `%${q}%`);
  }
  if (format && format !== 'ALL') {
    whereClauses.push('UPPER(i.format) = ?');
    params.push(format);
  }
  if (jobId && jobId !== 'ALL') {
    whereClauses.push('i.job_id = ?');
    params.push(jobId);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const offset = (page - 1) * limit;

  const countRow = db.prepare(`SELECT COUNT(*) AS total FROM images i ${whereSql}`).get(...params);
  const total = countRow.total;

  const rows = db.prepare(`
    SELECT
      i.id, i.job_id, j.original_filename AS batch_name,
      i.filename, i.entry_path, i.mime_type, i.format,
      i.size_bytes, i.width, i.height, i.created_at
    FROM images i
    LEFT JOIN zip_jobs j ON j.id = i.job_id
    ${whereSql}
    ORDER BY ${SORT_SQL[sortKey]}
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);

  const formats = db.prepare(`
    SELECT DISTINCT UPPER(format) AS format FROM images ORDER BY format ASC
  `).all().map((r) => r.format);

  const batches = db.prepare(`
    SELECT j.id, j.original_filename AS name, COUNT(i.id) AS count
    FROM zip_jobs j
    INNER JOIN images i ON i.job_id = j.id
    GROUP BY j.id
    ORDER BY j.created_at DESC
  `).all();

  res.json({
    items: rows.map(mapImageRow),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    filters: { formats, batches }
  });
});

publicRouter.get('/api/images/:id', (req, res) => {
  const row = db.prepare(`
    SELECT
      i.*, j.original_filename AS batch_name
    FROM images i
    LEFT JOIN zip_jobs j ON j.id = i.job_id
    WHERE i.id = ?
  `).get(req.params.id);

  if (!row) {
    return res.status(404).json({ error: 'Image not found' });
  }

  let exif = null;
  if (row.exif_json) {
    try {
      exif = JSON.parse(row.exif_json);
    } catch {
      exif = null;
    }
  }

  const neighbors = db.prepare(`
    SELECT id FROM images ORDER BY created_at DESC, id ASC
  `).all();
  const idx = neighbors.findIndex((n) => n.id === row.id);
  const prevId = idx > 0 ? neighbors[idx - 1].id : null;
  const nextId = idx >= 0 && idx < neighbors.length - 1 ? neighbors[idx + 1].id : null;

  return res.json({
    ...mapImageRow(row),
    exif,
    prevId,
    nextId
  });
});

publicRouter.get('/files/thumb/:id', (req, res) => {
  const row = db.prepare(`
    SELECT id, original_rel_path, thumb_rel_path, mime_type
    FROM images WHERE id = ?
  `).get(req.params.id);

  if (!row) {
    return res.status(404).json({ error: 'Image not found' });
  }

  if (row.thumb_rel_path) {
    const thumbAbs = path.join(THUMBS_DIR, row.thumb_rel_path);
    if (fs.existsSync(thumbAbs)) {
      res.setHeader('Content-Type', 'image/webp');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.sendFile(thumbAbs);
    }
  }

  const origAbs = path.join(ORIGINALS_DIR, row.original_rel_path);
  if (!fs.existsSync(origAbs)) {
    return res.status(404).json({ error: 'Image file missing on disk' });
  }
  res.setHeader('Content-Type', row.mime_type);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  return res.sendFile(origAbs);
});

publicRouter.get('/files/original/:id', (req, res) => {
  const row = db.prepare(`
    SELECT filename, original_rel_path, mime_type
    FROM images WHERE id = ?
  `).get(req.params.id);

  if (!row) {
    return res.status(404).json({ error: 'Image not found' });
  }

  const origAbs = path.join(ORIGINALS_DIR, row.original_rel_path);
  if (!fs.existsSync(origAbs)) {
    return res.status(404).json({ error: 'Original file missing on disk' });
  }

  const safeName = row.filename.replace(/["\r\n]/g, '_');
  res.setHeader('Content-Type', row.mime_type);
  res.setHeader('Content-Disposition', `inline; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(row.filename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  return res.sendFile(origAbs);
});

publicRouter.get('/files/download/:id', (req, res) => {
  const row = db.prepare(`
    SELECT filename, original_rel_path, mime_type
    FROM images WHERE id = ?
  `).get(req.params.id);

  if (!row) {
    return res.status(404).json({ error: 'Image not found' });
  }

  const origAbs = path.join(ORIGINALS_DIR, row.original_rel_path);
  if (!fs.existsSync(origAbs)) {
    return res.status(404).json({ error: 'Original file missing on disk' });
  }

  const safeName = row.filename.replace(/["\r\n]/g, '_');
  res.setHeader('Content-Type', row.mime_type);
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(row.filename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.sendFile(origAbs);
});

