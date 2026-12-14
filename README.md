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

