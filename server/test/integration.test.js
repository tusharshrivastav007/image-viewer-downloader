import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import sharp from 'sharp';

const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');
const TEST_PORT = 4123;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

let serverProc;
let tmpDir;

async function waitForServerReady(url, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server failed to start in time');
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Image Archive End-to-End Flow', () => {
  let adminCookie = '';
  let expectedPngHash = '';
  let expectedJpgHash = '';
  let zipPath = '';
  let uploadedJobId = '';

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ivd-test-'));

    // Create sample high-res valid images and a test ZIP with 1 nested valid PNG, 1 valid JPEG, 1 skipped txt, 1 corrupted jpg
    const srcDir = path.join(tmpDir, 'src');
    await fsp.mkdir(path.join(srcDir, 'nested'), { recursive: true });

    const pngBuf = await sharp({
      create: { width: 800, height: 600, channels: 3, background: { r: 30, g: 120, b: 220 } }
    }).png().toBuffer();
    expectedPngHash = sha256(pngBuf);
    await fsp.writeFile(path.join(srcDir, 'nested', 'hero-photo.png'), pngBuf);

    const jpgBuf = await sharp({
      create: { width: 1024, height: 768, channels: 3, background: { r: 240, g: 160, b: 40 } }
    }).jpeg({ quality: 98 }).toBuffer();
    expectedJpgHash = sha256(jpgBuf);
    await fsp.writeFile(path.join(srcDir, 'portrait.jpg'), jpgBuf);

    await fsp.writeFile(path.join(srcDir, 'readme.txt'), 'not an image');
    await fsp.writeFile(path.join(srcDir, 'broken.jpg'), Buffer.from('corrupted-not-jpeg-bytes'));

    zipPath = path.join(tmpDir, 'sample-batch.zip');
    execFileSync('python3', [
      '-c',
      `
import os, zipfile, sys
src_dir, out_zip = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out_zip, 'w', zipfile.ZIP_DEFLATED) as zf:
    for root, _, files in os.walk(src_dir):
        for f in files:
            full = os.path.join(root, f)
            rel = os.path.relpath(full, src_dir)
            zf.write(full, rel)
      `,
      srcDir,
      zipPath
    ]);

    serverProc = spawn('node', ['server/src/index.js'], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        ADMIN_PASSWORD: 'test-password-123',
        AUTH_SECRET: 'test-secret',
        DATA_DIR: path.join(tmpDir, 'data'),
        STORAGE_DIR: path.join(tmpDir, 'storage')
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    await waitForServerReady(BASE_URL);
  });

  after(async () => {
    if (uploadedJobId && adminCookie) {
      await fetch(`${BASE_URL}/api/admin/jobs/${uploadedJobId}`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie }
      }).catch(() => {});
    }
    if (serverProc) {
      serverProc.kill('SIGTERM');
    }
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('rejects unauthenticated admin access and wrong password', async () => {
    const unauth = await fetch(`${BASE_URL}/api/admin/jobs`);
    assert.equal(unauth.status, 401);

    const badLogin = await fetch(`${BASE_URL}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' })
    });
    assert.equal(badLogin.status, 401);
  });

  it('authenticates admin, uploads ZIP, extracts originals untouched, and logs audit events', async () => {
    const loginRes = await fetch(`${BASE_URL}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-password-123' })
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie');
    assert.ok(setCookie, 'Expected session cookie');
    adminCookie = setCookie.split(';')[0];

    const zipBytes = await fsp.readFile(zipPath);
    const form = new FormData();
    form.append('zip', new Blob([zipBytes], { type: 'application/zip' }), 'sample-batch.zip');

    const uploadRes = await fetch(`${BASE_URL}/api/admin/upload`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: form
    });
    assert.equal(uploadRes.status, 202);
    const uploadData = await uploadRes.json();
    uploadedJobId = uploadData.job.id;
    assert.ok(uploadedJobId);

    // Poll until background extraction finishes
    let jobDetail;
    for (let i = 0; i < 40; i += 1) {
      const res = await fetch(`${BASE_URL}/api/admin/jobs/${uploadedJobId}`, {
        headers: { Cookie: adminCookie }
      });
      assert.equal(res.status, 200);
      jobDetail = await res.json();
      if (!['queued', 'scanning', 'extracting'].includes(jobDetail.job.status)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.equal(jobDetail.job.status, 'completed_with_errors');
    assert.equal(jobDetail.job.total_entries, 4);
    assert.equal(jobDetail.job.total_images, 3);
    assert.equal(jobDetail.job.extracted_count, 2);
    assert.equal(jobDetail.job.failed_count, 1);
    assert.equal(jobDetail.job.skipped_count, 1);

    const eventTypes = jobDetail.logs.map((l) => l.event_type);
    assert.ok(eventTypes.includes('upload_received'));
    assert.ok(eventTypes.includes('scan_complete'));
    assert.ok(eventTypes.includes('file_skipped'));
    assert.ok(eventTypes.includes('file_failed'));
    assert.ok(eventTypes.includes('job_completed'));

    // Verify public gallery list & exact untouched download bytes
    const listRes = await fetch(`${BASE_URL}/api/images?jobId=${uploadedJobId}&sort=name_asc`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.total, 2);

    const pngItem = listData.items.find((i) => i.filename === 'hero-photo.png');
    const jpgItem = listData.items.find((i) => i.filename === 'portrait.jpg');
    assert.ok(pngItem);
    assert.ok(jpgItem);
    assert.equal(pngItem.width, 800);
    assert.equal(pngItem.height, 600);
    assert.equal(jpgItem.width, 1024);
    assert.equal(jpgItem.height, 768);

    const dlPng = await fetch(`${BASE_URL}${pngItem.downloadUrl}`);
    assert.equal(dlPng.status, 200);
    const dlPngBuf = Buffer.from(await dlPng.arrayBuffer());
    assert.equal(sha256(dlPngBuf), expectedPngHash, 'PNG bytes must match original untouched bytes');

    const dlJpg = await fetch(`${BASE_URL}${jpgItem.downloadUrl}`);
    assert.equal(dlJpg.status, 200);
    const dlJpgBuf = Buffer.from(await dlJpg.arrayBuffer());
    assert.equal(sha256(dlJpgBuf), expectedJpgHash, 'JPEG bytes must match original untouched bytes');

    const thumbRes = await fetch(`${BASE_URL}${pngItem.thumbUrl}`);
    assert.equal(thumbRes.status, 200);
    assert.equal(thumbRes.headers.get('content-type'), 'image/webp');
  });

  it('extracts a 300-image ZIP in the background and cleans up on batch delete', async () => {
    const batchDir = path.join(tmpDir, 'batch300');
    await fsp.mkdir(batchDir, { recursive: true });
    const basePng = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 90, g: 190, b: 120 } }
    }).png().toBuffer();

    for (let i = 1; i <= 300; i += 1) {
      await fsp.writeFile(path.join(batchDir, `img_${String(i).padStart(3, '0')}.png`), basePng);
    }

    const zip300Path = path.join(tmpDir, 'images-300.zip');
    execFileSync('python3', [
      '-c',
      `
import os, zipfile, sys
src_dir, out_zip = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out_zip, 'w', zipfile.ZIP_STORED) as zf:
    for f in sorted(os.listdir(src_dir)):
        zf.write(os.path.join(src_dir, f), f)
      `,
      batchDir,
      zip300Path
    ]);

    const zipBytes = await fsp.readFile(zip300Path);
    const form = new FormData();
    form.append('zip', new Blob([zipBytes], { type: 'application/zip' }), 'images-300.zip');

    const uploadRes = await fetch(`${BASE_URL}/api/admin/upload`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: form
    });
    assert.equal(uploadRes.status, 202);
    const { job } = await uploadRes.json();

    let finalJob;
    for (let i = 0; i < 120; i += 1) {
      const res = await fetch(`${BASE_URL}/api/admin/jobs/${job.id}`, {
        headers: { Cookie: adminCookie }
      });
      const data = await res.json();
      finalJob = data.job;
      if (!['queued', 'scanning', 'extracting'].includes(finalJob.status)) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    assert.equal(finalJob.status, 'completed');
    assert.equal(finalJob.total_entries, 300);
    assert.equal(finalJob.total_images, 300);
    assert.equal(finalJob.extracted_count, 300);
    assert.equal(finalJob.failed_count, 0);

    const galleryPage1 = await fetch(`${BASE_URL}/api/images?jobId=${job.id}&page=1&limit=60`);
    const page1Data = await galleryPage1.json();
    assert.equal(page1Data.total, 300);
    assert.equal(page1Data.totalPages, 5);
    assert.equal(page1Data.items.length, 60);

    // Clean up 300-image batch
    const delRes = await fetch(`${BASE_URL}/api/admin/jobs/${job.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert.equal(delRes.status, 200);
  });
});
