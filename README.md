# Image Archive — Original Quality Viewer & Downloader

A full-stack web application with a public **Web Gallery (`/`)** and a password-protected **Admin Panel (`/admin`)** for uploading `.zip` image archives (300+ images), extracting them asynchronously in the background without downgrading image quality, and monitoring extraction progress & audit logs.

## Architecture & Quality Guarantee

- **Zero Quality Downgrade**: ZIP entries are streamed directly to disk (`storage/originals/<jobId>/`) byte-for-byte untouched.
- **Fast Grid & List Browsing**: Lightweight WebP thumbnails (`storage/thumbs/<jobId>/`) are generated *separately* for the grid/list view so 300+ images load quickly.
- **Full-Resolution Preview & Download**: Detail view (`/image/:id`) previews the untouched original file, displays resolution/file size/EXIF metadata, and downloads exact original bytes.
- **Admin Audit Log & Live Monitoring (`/admin`)**: Tracks total files in ZIP, detected images, extracted count, failed files (with reasons), skipped non-image files, and batch deletion.

## Setup & Running

1. Configure environment variables in `.env` (already initialized for local use):
   - `PORT=5000`
   - `ADMIN_PASSWORD=admin123`
   - `AUTH_SECRET=...`

2. Install dependencies (if not already installed):
   ```bash
   npm run install:all
   ```

3. **Development mode** (Vite HMR on `:5173` + Express API on `:3000`):
   ```bash
   npm run dev
   ```
   - Web Gallery: `http://localhost:5173/`
   - Admin Panel: `http://localhost:5173/admin`

4. **Production mode** (single Express server serving built React app + API):
   ```bash
   npm run build
   npm start
   ```
   - Web Gallery: `http://localhost:5000/`
   - Admin Panel: `http://localhost:5000/admin`

## Production Deployment (Persistent Node / Docker Host)

Because the backend stores SQLite (`data/app.db`), original/thumbnail images (`storage/`), and runs an in-memory background ZIP extractor, deploy the full-stack app as a single Node 22+ / Docker service with persistent storage rather than Vercel static/serverless hosting.

- **Large ZIPs (e.g. 3.2 GB+):** Archives larger than 3 MB are automatically uploaded in **3 MB chunks** (`/api/admin/upload/init`, `/api/admin/upload/chunk`, `/api/admin/upload/complete`) with automatic retries, up to `MAX_UPLOAD_MB` (default `10240` MB = 10 GB).
- **Optional Vercel frontend + Render/Railway backend:** Set `VITE_API_BASE=https://<your-backend-url>` on Vercel and `CORS_ORIGIN=https://<your-vercel-url>` on the backend.

### Option A: Render (`render.yaml`)
1. Push this repo to GitHub and create a **Blueprint** in Render pointing to the repo.
2. Render will use `render.yaml` + `Dockerfile`, attach a persistent disk at `/var/data`, and prompt for `ADMIN_PASSWORD`.
3. Health check is configured at `/api/health`.

### Option B: Railway (`railway.toml`)
1. Create a new Railway project from this GitHub repo (`railway.toml` uses `Dockerfile`).
2. Add a **Volume** (e.g., mounted at `/var/data`) and set:
   - `NODE_ENV=production`
   - `ADMIN_PASSWORD=<your-password>`
   - `AUTH_SECRET=<long-random-secret>`
   - `DATA_DIR=/var/data/data`
   - `STORAGE_DIR=/var/data/storage`

### Option C: Docker on any VPS
```bash
docker build -t image-viewer-downloader .
docker run -d \
  --name image-viewer \
  -p 5000:5000 \
  -e NODE_ENV=production \
  -e ADMIN_PASSWORD=changeme123 \
  -e AUTH_SECRET=replace-with-a-long-random-secret \
  -e DATA_DIR=/var/data/data \
  -e STORAGE_DIR=/var/data/storage \
  -v ivd_data:/var/data \
  --restart unless-stopped \
  image-viewer-downloader
```

