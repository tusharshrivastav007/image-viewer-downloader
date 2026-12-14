import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, ensureDirectories } from './config.js';

ensureDirectories();

const DB_PATH = path.join(DATA_DIR, 'app.db');
export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS zip_jobs (
    id TEXT PRIMARY KEY,
    original_filename TEXT NOT NULL,
    zip_size_bytes INTEGER NOT NULL,
    status TEXT NOT NULL,
    total_entries INTEGER NOT NULL DEFAULT 0,
    total_images INTEGER NOT NULL DEFAULT 0,
    extracted_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS images (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES zip_jobs(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    entry_path TEXT NOT NULL,
    original_rel_path TEXT NOT NULL,
    thumb_rel_path TEXT,
    mime_type TEXT NOT NULL,
    format TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    exif_json TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_images_job_id ON images(job_id);
  CREATE INDEX IF NOT EXISTS idx_images_created_at ON images(created_at DESC);

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT REFERENCES zip_jobs(id) ON DELETE CASCADE,
    level TEXT NOT NULL,
    event_type TEXT NOT NULL,
    entry_path TEXT,
    message TEXT NOT NULL,
    details_json TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_audit_logs_job_id ON audit_logs(job_id);
  CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(id DESC);
`);

export function addAuditLog({ jobId = null, level = 'info', eventType, entryPath = null, message, details = null }) {
  const stmt = db.prepare(`
    INSERT INTO audit_logs (job_id, level, event_type, entry_path, message, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    jobId,
    level,
    eventType,
    entryPath,
    message,
    details ? JSON.stringify(details) : null,
    new Date().toISOString()
  );
}

