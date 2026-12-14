import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import sharp from 'sharp';
import exifr from 'exifr';
import { ORIGINALS_DIR, THUMBS_DIR, THUMB_SIZE } from './config.js';
import { db, addAuditLog } from './db.js';

const IMAGE_MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff'
};

const SHARP_THUMB_SUPPORTED = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.tif', '.tiff', '.svg'
]);

const jobQueue = [];
let activeWorker = false;

export function recoverInterruptedJobs() {
  const stale = db.prepare(`
    SELECT id, original_filename FROM zip_jobs
    WHERE status IN ('queued', 'scanning', 'extracting')
  `).all();

  if (stale.length === 0) return;

  const updateStmt = db.prepare(`
    UPDATE zip_jobs
    SET status = 'failed', error_message = ?, completed_at = ?
    WHERE id = ?
  `);

  const now = new Date().toISOString();
  for (const job of stale) {
    const msg = 'Server restarted before extraction completed.';
    updateStmt.run(msg, now, job.id);
    addAuditLog({
      jobId: job.id,
      level: 'error',
      eventType: 'job_failed',
      message: `Job interrupted for ${job.original_filename}: ${msg}`
    });
  }
}

export function enqueueZipJob(jobId, zipFilePath) {
  return new Promise((resolve) => {
    jobQueue.push({ jobId, zipFilePath, resolve });
    void processQueue();
  });
}

async function processQueue() {
  if (activeWorker) return;
  activeWorker = true;
  try {
    while (jobQueue.length > 0) {
      const next = jobQueue.shift();
      try {
        await runExtractionJob(next.jobId, next.zipFilePath);
      } finally {
        next.resolve?.();
      }
    }
  } finally {
    activeWorker = false;
  }
}

function isIgnoredSystemEntry(entryPath) {
  const normalized = entryPath.replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  if (normalized.startsWith('__MACOSX/') || normalized.includes('/__MACOSX/')) return true;
  if (base === '.DS_Store' || base === 'Thumbs.db' || base.startsWith('._')) return true;
  return false;
}

function sanitizeSafeSubpath(entryPath) {
  const normalized = entryPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.some((p) => p === '.' || p === '..')) return null;
  return parts.join('/');
}

function openZip(zipFilePath) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipFilePath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err) reject(err);
      else resolve(zipfile);
    });
  });
}

function openEntryStream(zipfile, entry) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, readStream) => {
      if (err) reject(err);
      else resolve(readStream);
    });
  });
}

function pickCleanExif(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fields = {
    make: raw.Make,
    model: raw.Model,
    lensModel: raw.LensModel,
    dateTimeOriginal: raw.DateTimeOriginal instanceof Date
      ? raw.DateTimeOriginal.toISOString()
      : raw.DateTimeOriginal,
    iso: raw.ISO,
    fNumber: raw.FNumber,
    exposureTime: raw.ExposureTime,
    focalLength: raw.FocalLength,
    orientation: raw.Orientation,
    colorSpace: raw.ColorSpace,
    software: raw.Software,
    latitude: raw.latitude,
    longitude: raw.longitude
  };
  const cleaned = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined && v !== null && v !== '') {
      cleaned[k] = v;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

async function extractMetadataAndThumbnail({ originalAbsPath, thumbAbsPath, ext }) {
  let width = null;
  let height = null;
  let format = ext.slice(1).toUpperCase();
  let exif = null;

  if (SHARP_THUMB_SUPPORTED.has(ext)) {
    const image = sharp(originalAbsPath, { failOn: 'error', limitInputPixels: false });
    const meta = await image.metadata();
    width = meta.width ?? null;
    height = meta.height ?? null;
    if (meta.format) format = meta.format.toUpperCase();

    // Verify raster image pixels decode cleanly if non-SVG, and create grid thumbnail
    if (ext !== '.svg') {
      await sharp(originalAbsPath, { failOn: 'error', limitInputPixels: false })
        .rotate()
        .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toFile(thumbAbsPath);
    } else {
      await sharp(originalAbsPath)
        .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toFile(thumbAbsPath);
    }
  }

  try {
    const parsed = await exifr.parse(originalAbsPath, {
      tiff: true,
      exif: true,
      gps: true,
      icc: false,
      iptc: false,
      xmp: false
    });
    exif = pickCleanExif(parsed);
  } catch {
    // Non-EXIF images (e.g. PNG/SVG/GIF) or stripped metadata are normal
  }

  return { width, height, format, exif };
}

async function scanZipCounts(zipFilePath) {
  const zipfile = await openZip(zipFilePath);
  let totalEntries = 0;
  let totalImages = 0;
  let systemIgnored = 0;

  await new Promise((resolve, reject) => {
    zipfile.on('error', reject);
    zipfile.on('end', resolve);
    zipfile.on('entry', (entry) => {
      if (entry.fileName.endsWith('/')) {
        zipfile.readEntry();
        return;
      }
      if (isIgnoredSystemEntry(entry.fileName)) {
        systemIgnored += 1;
        zipfile.readEntry();
        return;
      }
      totalEntries += 1;
      const ext = path.extname(entry.fileName).toLowerCase();
      if (IMAGE_MIME_BY_EXT[ext]) {
        totalImages += 1;
      }
      zipfile.readEntry();
    });
    zipfile.readEntry();
  });

  return { totalEntries, totalImages, systemIgnored };
}

async function runExtractionJob(jobId, zipFilePath) {
  const startedAt = new Date().toISOString();
  const jobOriginalsDir = path.join(ORIGINALS_DIR, jobId);
  const jobThumbsDir = path.join(THUMBS_DIR, jobId);

  try {
    await fsp.mkdir(jobOriginalsDir, { recursive: true });
    await fsp.mkdir(jobThumbsDir, { recursive: true });

    db.prepare(`UPDATE zip_jobs SET status = 'scanning', started_at = ? WHERE id = ?`).run(startedAt, jobId);

    const { totalEntries, totalImages, systemIgnored } = await scanZipCounts(zipFilePath);

    db.prepare(`
      UPDATE zip_jobs
      SET status = 'extracting', total_entries = ?, total_images = ?
      WHERE id = ?
    `).run(totalEntries, totalImages, jobId);

    addAuditLog({
      jobId,
      level: 'info',
      eventType: 'scan_complete',
      message: `Scanned archive: ${totalEntries} files detected (${totalImages} image files${systemIgnored ? `, ${systemIgnored} OS metadata files ignored` : ''}).`,
      details: { totalEntries, totalImages, systemIgnored }
    });

    if (totalImages === 0) {
      const completedAt = new Date().toISOString();
      db.prepare(`
        UPDATE zip_jobs
        SET status = 'completed_with_errors', skipped_count = ?, completed_at = ?
        WHERE id = ?
      `).run(totalEntries, completedAt, jobId);

      addAuditLog({
        jobId,
        level: 'warn',
        eventType: 'job_completed',
        message: 'No supported image files found inside the uploaded ZIP archive.'
      });
      return;
    }

    const zipfile = await openZip(zipFilePath);
    let extractedCount = 0;
    let failedCount = 0;
    let skippedCount = 0;

    const insertImageStmt = db.prepare(`
      INSERT INTO images (
        id, job_id, filename, entry_path, original_rel_path, thumb_rel_path,
        mime_type, format, size_bytes, width, height, exif_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const updateProgressStmt = db.prepare(`
      UPDATE zip_jobs
      SET extracted_count = ?, failed_count = ?, skipped_count = ?
      WHERE id = ?
    `);

    await new Promise((resolve, reject) => {
      zipfile.on('error', reject);
      zipfile.on('end', resolve);

      zipfile.on('entry', async (entry) => {
        try {
          if (entry.fileName.endsWith('/') || isIgnoredSystemEntry(entry.fileName)) {
            zipfile.readEntry();
            return;
          }

          const safeEntryPath = sanitizeSafeSubpath(entry.fileName);
          if (!safeEntryPath) {
            failedCount += 1;
            updateProgressStmt.run(extractedCount, failedCount, skippedCount, jobId);
            addAuditLog({
              jobId,
              level: 'error',
              eventType: 'file_failed',
              entryPath: entry.fileName,
              message: `Rejected unsafe entry path: ${entry.fileName}`
            });
            zipfile.readEntry();
            return;
          }

          const ext = path.extname(safeEntryPath).toLowerCase();
          const mimeType = IMAGE_MIME_BY_EXT[ext];
          if (!mimeType) {
            skippedCount += 1;
            updateProgressStmt.run(extractedCount, failedCount, skippedCount, jobId);
            addAuditLog({
              jobId,
              level: 'warn',
              eventType: 'file_skipped',
              entryPath: safeEntryPath,
              message: `Skipped non-image file: ${safeEntryPath}`
            });
            zipfile.readEntry();
            return;
          }

          const imageId = crypto.randomUUID();
          const originalFileName = path.posix.basename(safeEntryPath);
          const originalRelPath = path.posix.join(jobId, `${imageId}${ext}`);
          const originalAbsPath = path.join(ORIGINALS_DIR, originalRelPath);
          const thumbRelPath = path.posix.join(jobId, `${imageId}.webp`);
          const thumbAbsPath = path.join(THUMBS_DIR, thumbRelPath);

          try {
            // Stream exact untouched bytes from ZIP entry directly to disk
            const readStream = await openEntryStream(zipfile, entry);
            const writeStream = fs.createWriteStream(originalAbsPath);
            await pipeline(readStream, writeStream);

            const stat = await fsp.stat(originalAbsPath);
            if (stat.size === 0) {
              throw new Error('Image file is 0 bytes');
            }

            let meta = { width: null, height: null, format: ext.slice(1).toUpperCase(), exif: null };
            let finalThumbRelPath = null;

            try {
              meta = await extractMetadataAndThumbnail({ originalAbsPath, thumbAbsPath, ext });
              if (fs.existsSync(thumbAbsPath)) {
                finalThumbRelPath = thumbRelPath;
              }
            } catch (thumbErr) {
              // If sharp rejects a corrupted raster image, treat as failed so audit logs catch broken files
              if (SHARP_THUMB_SUPPORTED.has(ext) && ext !== '.svg') {
                throw new Error(`Invalid or corrupted image data (${thumbErr.message})`);
              }
            }

            insertImageStmt.run(
              imageId,
              jobId,
              originalFileName,
              safeEntryPath,
              originalRelPath,
              finalThumbRelPath,
              mimeType,
              meta.format,
              stat.size,
              meta.width,
              meta.height,
              meta.exif ? JSON.stringify(meta.exif) : null,
              new Date().toISOString()
            );

            extractedCount += 1;
            updateProgressStmt.run(extractedCount, failedCount, skippedCount, jobId);
          } catch (fileErr) {
            await fsp.rm(originalAbsPath, { force: true }).catch(() => {});
            await fsp.rm(thumbAbsPath, { force: true }).catch(() => {});
            failedCount += 1;
            updateProgressStmt.run(extractedCount, failedCount, skippedCount, jobId);
            addAuditLog({
              jobId,
              level: 'error',
              eventType: 'file_failed',
              entryPath: safeEntryPath,
              message: `Failed to extract ${safeEntryPath}: ${fileErr.message}`
            });
          }

          zipfile.readEntry();
        } catch (unexpectedErr) {
          reject(unexpectedErr);
        }
      });

      zipfile.readEntry();
    });

    const completedAt = new Date().toISOString();
    const finalStatus = failedCount > 0 ? 'completed_with_errors' : 'completed';

    db.prepare(`
      UPDATE zip_jobs
      SET status = ?, extracted_count = ?, failed_count = ?, skipped_count = ?, completed_at = ?
      WHERE id = ?
    `).run(finalStatus, extractedCount, failedCount, skippedCount, completedAt, jobId);

    addAuditLog({
      jobId,
      level: failedCount > 0 ? 'warn' : 'info',
      eventType: 'job_completed',
      message: `Finished extraction: ${extractedCount} extracted, ${failedCount} failed, ${skippedCount} skipped.`,
      details: { extractedCount, failedCount, skippedCount, totalImages, totalEntries }
    });
  } catch (err) {
    const completedAt = new Date().toISOString();
    db.prepare(`
      UPDATE zip_jobs
      SET status = 'failed', error_message = ?, completed_at = ?
      WHERE id = ?
    `).run(err.message, completedAt, jobId);

    addAuditLog({
      jobId,
      level: 'error',
      eventType: 'job_failed',
      message: `ZIP extraction job failed: ${err.message}`
    });
  } finally {
    await fsp.rm(zipFilePath, { force: true }).catch(() => {});
  }
}

