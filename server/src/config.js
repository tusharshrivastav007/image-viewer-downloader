import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_DIR = path.resolve(__dirname, '..');
export const ROOT_DIR = path.resolve(SERVER_DIR, '..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

export const IS_VERCEL = Boolean(process.env.VERCEL);
export const CORS_ORIGINS = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);
export const PORT = Number(process.env.PORT || 5000);
export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
export const AUTH_SECRET = process.env.AUTH_SECRET || 'local-dev-secret-change-in-production';
export const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 10240);
export const UPLOAD_CHUNK_BYTES = Number(process.env.UPLOAD_CHUNK_BYTES || 3 * 1024 * 1024);
export const THUMB_SIZE = Number(process.env.THUMB_SIZE || 480);

const DEFAULT_BASE_DIR = IS_VERCEL
  ? path.join(os.tmpdir(), 'image-viewer-downloader')
  : ROOT_DIR;

export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(DEFAULT_BASE_DIR, 'data');
export const STORAGE_DIR = process.env.STORAGE_DIR ? path.resolve(process.env.STORAGE_DIR) : path.join(DEFAULT_BASE_DIR, 'storage');
export const UPLOADS_DIR = path.join(STORAGE_DIR, 'uploads');
export const ORIGINALS_DIR = path.join(STORAGE_DIR, 'originals');
export const THUMBS_DIR = path.join(STORAGE_DIR, 'thumbs');
export const CLIENT_DIST_DIR = path.join(ROOT_DIR, 'client', 'dist');

export function ensureDirectories() {
  for (const dir of [DATA_DIR, STORAGE_DIR, UPLOADS_DIR, ORIGINALS_DIR, THUMBS_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
