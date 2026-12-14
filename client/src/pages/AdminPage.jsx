import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  CheckCircle2,
  Clock,
  FileWarning,
  Lock,
  LogOut,
  RefreshCw,
  ScrollText,
  Trash2,
  UploadCloud,
  XCircle
} from 'lucide-react';
import { API_BASE, apiFetch, apiUrl } from '../utils/api.js';
import { formatBytes, formatDateTime } from '../utils/format.js';

const ACTIVE_STATUSES = new Set(['queued', 'scanning', 'extracting']);
const CLIENT_CHUNK_BYTES = 3 * 1024 * 1024;

function StatusBadge({ status }) {
  const map = {
    queued: { label: 'Queued', cls: 'neutral', icon: Clock },
    scanning: { label: 'Scanning ZIP', cls: 'info', icon: RefreshCw },
    extracting: { label: 'Extracting', cls: 'info', icon: RefreshCw },
    completed: { label: 'Completed', cls: 'success', icon: CheckCircle2 },
    completed_with_errors: { label: 'Completed w/ Errors', cls: 'warn', icon: AlertTriangle },
    failed: { label: 'Failed', cls: 'error', icon: XCircle }
  };
  const cfg = map[status] || { label: status, cls: 'neutral', icon: Clock };
  const Icon = cfg.icon;
  return (
    <span className={`pill ${cfg.cls}`}>
      <Icon size={13} className={ACTIVE_STATUSES.has(status) ? 'spin' : ''} />
      {cfg.label}
    </span>
  );
}

export default function AdminPage() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState('');

  const [jobs, setJobs] = useState([]);
  const [summary, setSummary] = useState(null);
  const [logs, setLogs] = useState([]);
  const [selectedJobFilter, setSelectedJobFilter] = useState('ALL');
  const [selectedLevelFilter, setSelectedLevelFilter] = useState('all');

  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadFilename, setUploadFilename] = useState('');
  const [uploadDetail, setUploadDetail] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });

  const fileInputRef = useRef(null);
  const uploadAbortRef = useRef(null);

  const checkSession = useCallback(async () => {
    try {
      const res = await apiFetch('/api/admin/session');
      const data = await res.json();
      setAuthenticated(Boolean(data.authenticated));
    } finally {
      setAuthChecked(true);
    }
  }, []);

  const loadAdminData = useCallback(async () => {
    if (!authenticated) return;
    try {
      const logParams = new URLSearchParams({ limit: '200' });
      if (selectedJobFilter !== 'ALL') logParams.set('jobId', selectedJobFilter);
      if (selectedLevelFilter !== 'all') logParams.set('level', selectedLevelFilter);

      const [jobsRes, logsRes] = await Promise.all([
        apiFetch('/api/admin/jobs'),
        apiFetch(`/api/admin/audit-logs?${logParams.toString()}`)
      ]);

      if (jobsRes.status === 401 || logsRes.status === 401) {
        setAuthenticated(false);
        return;
      }

      const jobsData = await jobsRes.json();
      const logsData = await logsRes.json();
      setJobs(jobsData.jobs || []);
      setSummary(jobsData.summary || null);
      setLogs(logsData.logs || []);
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    }
  }, [authenticated, selectedJobFilter, selectedLevelFilter]);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  useEffect(() => {
    if (authenticated) {
      void loadAdminData();
    }
  }, [authenticated, loadAdminData]);

  // Poll live progress every 1.5s while any extraction job is running
  useEffect(() => {
    if (!authenticated) return;
    const hasActive = jobs.some((j) => ACTIVE_STATUSES.has(j.status));
    if (!hasActive) return;

    const timer = setInterval(() => {
      void loadAdminData();
    }, 1500);
    return () => clearInterval(timer);
  }, [authenticated, jobs, loadAdminData]);

  async function handleLogin(e) {
    e.preventDefault();
    setAuthError('');
    try {
      const res = await apiFetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password })
      });
      const data = await res.json();
      if (!res.ok) {
        setAuthError(data.error || 'Login failed');
        return;
      }
      setPassword('');
      setAuthenticated(true);
    } catch {
      setAuthError('Unable to reach server');
    }
  }

  async function handleLogout() {
    await apiFetch('/api/admin/logout', { method: 'POST' });
    setAuthenticated(false);
    setJobs([]);
    setLogs([]);
  }

  async function uploadChunkWithRetry({ uploadId, chunkIndex, blob, signal }) {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal.aborted) {
        throw new Error('Upload cancelled');
      }
      try {
        const res = await apiFetch(
          `/api/admin/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&chunkIndex=${chunkIndex}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: blob,
            signal
          }
        );

        if (res.status === 401) {
          const err = new Error('Session expired. Please sign in again.');
          err.status = 401;
          throw err;
        }
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          const err = new Error(data.error || `Chunk ${chunkIndex + 1} failed (${res.status})`);
          err.status = res.status;
          if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
            err.fatal = true;
          }
          throw err;
        }
        return;
      } catch (err) {
        if (signal.aborted || err.name === 'AbortError') {
          throw new Error('Upload cancelled');
        }
        if (err.status === 401 || err.fatal || attempt === maxAttempts) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
  }

  async function uploadZipInChunks(file) {
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    let uploadId = null;

    const totalChunks = Math.ceil(file.size / CLIENT_CHUNK_BYTES);

    try {
      setUploadDetail(`Initializing upload (${formatBytes(file.size)})…`);
      const initRes = await apiFetch('/api/admin/upload/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: file.name,
          totalSize: file.size,
          totalChunks
        }),
        signal: controller.signal
      });

      if (initRes.status === 401) {
        setAuthenticated(false);
        return;
      }

      const initData = await initRes.json().catch(() => ({}));
      if (!initRes.ok) {
        throw new Error(initData.error || `Failed to start upload (${initRes.status})`);
      }

      uploadId = initData.uploadId;
      const serverChunkSize = initData.chunkSize || CLIENT_CHUNK_BYTES;
      const serverTotalChunks = initData.totalChunks || totalChunks;

      for (let i = 0; i < serverTotalChunks; i += 1) {
        const start = i * serverChunkSize;
        const end = Math.min(file.size, start + serverChunkSize);
        const slice = file.slice(start, end);

        await uploadChunkWithRetry({
          uploadId,
          chunkIndex: i,
          blob: slice,
          signal: controller.signal
        });

        const pct = Math.min(99, Math.round((end / file.size) * 100));
        setUploadPct(pct);
        setUploadDetail(
          `${formatBytes(end)} / ${formatBytes(file.size)} — chunk ${i + 1} / ${serverTotalChunks}`
        );
      }

      setUploadDetail('Finalizing archive and starting extraction…');
      const completeRes = await apiFetch('/api/admin/upload/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId }),
        signal: controller.signal
      });

      if (completeRes.status === 401) {
        setAuthenticated(false);
        return;
      }

      const completeData = await completeRes.json().catch(() => ({}));
      if (!completeRes.ok) {
        throw new Error(completeData.error || 'Failed to finalize uploaded archive');
      }

      setUploadPct(100);
      setFeedback({
        type: 'success',
        text: `Uploaded "${completeData.job.original_filename}". Extraction ${completeData.job.status === 'completed' ? 'completed' : 'started'}.`
      });
      void loadAdminData();
    } catch (err) {
      if (uploadId) {
        void apiFetch(`/api/admin/upload/${encodeURIComponent(uploadId)}`, { method: 'DELETE' }).catch(() => {});
      }
      if (err.status === 401) {
        setAuthenticated(false);
      } else {
        setFeedback({ type: 'error', text: err.message || 'Upload failed' });
      }
    } finally {
      uploadAbortRef.current = null;
      setUploading(false);
      setUploadPct(0);
      setUploadFilename('');
      setUploadDetail('');
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  function uploadZipFile(file) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      setFeedback({ type: 'error', text: 'Please select a valid .zip file.' });
      return;
    }

    setFeedback({ type: '', text: '' });
    setUploading(true);
    setUploadPct(0);
    setUploadFilename(file.name);
    setUploadDetail('');

    if (file.size > CLIENT_CHUNK_BYTES) {
      void uploadZipInChunks(file);
      return;
    }

    const formData = new FormData();
    formData.append('zip', file);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', apiUrl('/api/admin/upload'));
    if (API_BASE) {
      xhr.withCredentials = true;
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        setUploadPct(Math.round((event.loaded / event.total) * 100));
        setUploadDetail(`${formatBytes(event.loaded)} / ${formatBytes(event.total)}`);
      }
    };

    xhr.onload = () => {
      setUploading(false);
      setUploadPct(0);
      setUploadFilename('');
      setUploadDetail('');
      if (fileInputRef.current) fileInputRef.current.value = '';

      if (xhr.status === 401) {
        setAuthenticated(false);
        return;
      }

      if (xhr.status === 413) {
        setFeedback({
          type: 'error',
          text: 'Upload rejected (413): file exceeds the server/platform limit.'
        });
        return;
      }

      try {
        const resp = JSON.parse(xhr.responseText);
        if (xhr.status >= 200 && xhr.status < 300) {
          setFeedback({
            type: 'success',
            text: `Uploaded "${resp.job.original_filename}". Extraction ${resp.job.status === 'completed' ? 'completed' : 'started'}.`
          });
          void loadAdminData();
        } else {
          setFeedback({ type: 'error', text: resp.error || 'Upload failed' });
        }
      } catch {
        setFeedback({ type: 'error', text: 'Unexpected server response during upload' });
      }
    };

    xhr.onerror = () => {
      setUploading(false);
      setUploadDetail('');
      setFeedback({ type: 'error', text: 'Network error while uploading ZIP archive' });
    };

    xhr.send(formData);
  }

  async function handleDeleteJob(job) {
    if (!window.confirm(`Delete "${job.original_filename}" and all ${job.extracted_count} extracted images?`)) {
      return;
    }
    try {
      const res = await apiFetch(`/api/admin/jobs/${job.id}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Delete failed');
      if (selectedJobFilter === job.id) setSelectedJobFilter('ALL');
      setFeedback({ type: 'success', text: `Deleted batch "${job.original_filename}".` });
      void loadAdminData();
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    }
  }

  if (!authChecked) {
    return <div className="empty-state">Checking admin session…</div>;
  }

  if (!authenticated) {
    return (
      <div className="login-shell">
        <form className="login-card" onSubmit={handleLogin}>
          <div className="login-icon">
            <Lock size={24} />
          </div>
          <h1>Admin Panel</h1>
          <p>Sign in to upload ZIP archives and monitor background extraction logs.</p>
          {authError && <div className="alert error">{authError}</div>}
          <input
            type="password"
            placeholder="Admin password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoFocus
            required
          />
          <button type="submit" className="btn-primary full-width">
            Sign In to Admin
          </button>
          <Link to="/" className="back-link">
            <ArrowLeft size={14} /> Back to Web Gallery
          </Link>
        </form>
      </div>
    );
  }

  return (
    <div className="page-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <span className="brand-icon admin">
              <Archive size={20} />
            </span>
            <div>
              <strong>Admin Panel</strong>
              <span>ZIP Uploader &amp; Extraction Audit Monitor</span>
            </div>
          </div>

          <div className="topbar-right">
            <Link to="/" className="btn-secondary">
              <ArrowLeft size={15} />
              Web Gallery
            </Link>
            <button type="button" className="btn-secondary" onClick={loadAdminData}>
              <RefreshCw size={15} />
              Refresh
            </button>
            <button type="button" className="btn-secondary" onClick={handleLogout}>
              <LogOut size={15} />
              Sign Out
            </button>
          </div>
        </div>
      </header>

      <main className="container admin-stack">
        {summary && (
          <section className="kpi-grid">
            <div className="kpi-card">
              <span>Uploaded ZIP Batches</span>
              <strong>{summary.totalJobs}</strong>
              <small>{summary.activeJobs} active in background</small>
            </div>
            <div className="kpi-card">
              <span>Images Extracted</span>
              <strong>{summary.storedImages.toLocaleString()}</strong>
              <small>{summary.totalImagesDetected.toLocaleString()} detected across ZIPs</small>
            </div>
            <div className="kpi-card">
              <span>Failed / Skipped</span>
              <strong className={summary.totalFailed > 0 ? 'text-danger' : ''}>
                {summary.totalFailed} / {summary.totalSkipped}
              </strong>
              <small>Corrupted vs non-image files</small>
            </div>
            <div className="kpi-card">
              <span>Original Storage Used</span>
              <strong>{formatBytes(summary.totalOriginalBytes)}</strong>
              <small>100% untouched originals</small>
            </div>
          </section>
        )}

        {feedback.text && (
          <div className={`alert ${feedback.type}`}>{feedback.text}</div>
        )}

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Upload Image ZIP Archive</h2>
              <p>
                Images are extracted asynchronously in the background with zero compression or quality loss.
              </p>
            </div>
          </div>

          <div
            className={`dropzone ${dragOver ? 'drag-over' : ''} ${uploading ? 'disabled' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              if (!uploading && e.dataTransfer.files?.[0]) {
                uploadZipFile(e.dataTransfer.files[0]);
              }
            }}
            onClick={() => !uploading && fileInputRef.current?.click()}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,application/zip"
              hidden
              onChange={(e) => uploadZipFile(e.target.files?.[0])}
            />
            <UploadCloud size={36} />
            {uploading ? (
              <div className="upload-progress-wrap">
                <strong>Uploading {uploadFilename}… {uploadPct}%</strong>
                {uploadDetail && <span>{uploadDetail}</span>}
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${uploadPct}%` }} />
                </div>
                {uploadAbortRef.current && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={(e) => {
                      e.stopPropagation();
                      uploadAbortRef.current?.abort();
                    }}
                  >
                    Cancel Upload
                  </button>
                )}
              </div>
            ) : (
              <>
                <strong>Drop a .zip archive here or click to browse</strong>
                <span>Supports 300+ high-resolution images (JPG, PNG, WebP, GIF, AVIF, TIFF, BMP, SVG)</span>
              </>
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>ZIP Extraction Batches</h2>
              <p>Live status of uploaded archives, total files detected, extracted count, and failures.</p>
            </div>
          </div>

          {jobs.length === 0 ? (
            <div className="muted-box">No ZIP archives uploaded yet.</div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Archive</th>
                    <th>Status</th>
                    <th>Files in ZIP</th>
                    <th>Images</th>
                    <th>Extracted</th>
                    <th>Failed</th>
                    <th>Skipped</th>
                    <th>Progress</th>
                    <th>Uploaded</th>
                    <th className="right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((job) => {
                    const processed = job.extracted_count + job.failed_count;
                    const pct = job.total_images > 0
                      ? Math.min(100, Math.round((processed / job.total_images) * 100))
                      : job.status === 'completed' ? 100 : 0;
                    const busy = ACTIVE_STATUSES.has(job.status);

                    return (
                      <tr key={job.id}>
                        <td>
                          <strong>{job.original_filename}</strong>
                          <div className="sub-path">{formatBytes(job.zip_size_bytes)}</div>
                        </td>
                        <td>
                          <StatusBadge status={job.status} />
                        </td>
                        <td>{job.total_entries}</td>
                        <td>{job.total_images}</td>
                        <td className="text-success">{job.extracted_count}</td>
                        <td className={job.failed_count > 0 ? 'text-danger' : ''}>{job.failed_count}</td>
                        <td>{job.skipped_count}</td>
                        <td style={{ minWidth: 130 }}>
                          <div className="progress-track small">
                            <div
                              className={`progress-fill ${job.failed_count > 0 ? 'warn' : ''}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <span className="sub-path">{pct}%</span>
                        </td>
                        <td className="muted">{formatDateTime(job.created_at)}</td>
                        <td className="right">
                          <div className="row-actions">
                            <button
                              type="button"
                              className="btn-ghost"
                              onClick={() => setSelectedJobFilter(job.id)}
                            >
                              <ScrollText size={14} />
                              Logs
                            </button>
                            <button
                              type="button"
                              className="btn-ghost danger"
                              disabled={busy}
                              onClick={() => handleDeleteJob(job)}
                              title={busy ? 'Wait for extraction to finish' : 'Delete batch'}
                            >
                              <Trash2 size={14} />
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-header wrap">
            <div>
              <h2>Audit Log</h2>
              <p>Detailed timeline of uploads, scan counts, skipped files, and any extraction failures.</p>
            </div>

            <div className="filter-group">
              <select
                value={selectedJobFilter}
                onChange={(e) => setSelectedJobFilter(e.target.value)}
                aria-label="Filter logs by ZIP batch"
              >
                <option value="ALL">All ZIP Batches</option>
                {jobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.original_filename}
                  </option>
                ))}
              </select>

              <select
                value={selectedLevelFilter}
                onChange={(e) => setSelectedLevelFilter(e.target.value)}
                aria-label="Filter logs by severity"
              >
                <option value="all">All Levels</option>
                <option value="info">Info</option>
                <option value="warn">Warnings</option>
                <option value="error">Errors / Failures</option>
              </select>
            </div>
          </div>

          {logs.length === 0 ? (
            <div className="muted-box">No audit log entries match the current filter.</div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Level</th>
                    <th>Event</th>
                    <th>ZIP Batch</th>
                    <th>File / Entry</th>
                    <th>Message</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((log) => (
                    <tr key={log.id}>
                      <td className="muted nowrap">{formatDateTime(log.created_at)}</td>
                      <td>
                        <span className={`pill ${log.level === 'error' ? 'error' : log.level === 'warn' ? 'warn' : 'info'}`}>
                          {log.level === 'error' && <FileWarning size={12} />}
                          {log.level.toUpperCase()}
                        </span>
                      </td>
                      <td className="mono">{log.event_type}</td>
                      <td className="muted">{log.zip_filename || '—'}</td>
                      <td className="mono">{log.entry_path || '—'}</td>
                      <td>{log.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

