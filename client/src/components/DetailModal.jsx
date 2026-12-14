import { useEffect, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Maximize2,
  Minimize2,
  ShieldCheck,
  X
} from 'lucide-react';
import { apiFetch, apiUrl } from '../utils/api.js';
import { formatBytes, formatDateTime, formatExposure } from '../utils/format.js';

export default function DetailModal({ imageId, onClose, onNavigate }) {
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [nativeZoom, setNativeZoom] = useState(false);

  useEffect(() => {
    if (!imageId) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setNativeZoom(false);

    apiFetch(`/api/images/${encodeURIComponent(imageId)}`)
      .then(async (res) => {
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || 'Failed to load image details');
        }
        return res.json();
      })
      .then((data) => {
        if (!cancelled) {
          setDetail(data);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err.message);
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [imageId]);

  useEffect(() => {
    function handleKeyDown(e) {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft' && detail?.prevId) onNavigate(detail.prevId);
      if (e.key === 'ArrowRight' && detail?.nextId) onNavigate(detail.nextId);
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [detail, onClose, onNavigate]);

  if (!imageId) return null;

  const exif = detail?.exif;

  return (
    <div className="modal-backdrop" onClick={onClose} role="dialog" aria-modal="true">
      <div className="detail-modal" onClick={(e) => e.stopPropagation()}>
        <div className="detail-stage">
          <div className="detail-stage-toolbar">
            <span className="quality-pill">
              <ShieldCheck size={15} />
              Original Quality Preview (Untouched)
            </span>
            <div className="toolbar-actions">
              <button
                type="button"
                className="icon-btn"
                onClick={() => setNativeZoom((z) => !z)}
                title={nativeZoom ? 'Fit to screen' : 'View 100% native pixels'}
              >
                {nativeZoom ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                <span>{nativeZoom ? 'Fit' : '100%'}</span>
              </button>
              {detail && (
                <a
                  href={apiUrl(detail.originalUrl)}
                  target="_blank"
                  rel="noreferrer"
                  className="icon-btn"
                  title="Open raw original in new tab"
                >
                  <ExternalLink size={16} />
                  <span>Raw Tab</span>
                </a>
              )}
              <button type="button" className="icon-btn close-mobile" onClick={onClose} title="Close">
                <X size={18} />
              </button>
            </div>
          </div>

          <div className={`detail-canvas ${nativeZoom ? 'native-zoom' : ''}`}>
            {loading && <div className="stage-state">Loading original image…</div>}
            {error && <div className="stage-state error">{error}</div>}
            {!loading && !error && detail && (
              <img
                src={apiUrl(detail.originalUrl)}
                alt={detail.filename}
                className={nativeZoom ? 'img-native' : 'img-fit'}
              />
            )}
          </div>

          {detail?.prevId && (
            <button
              type="button"
              className="nav-arrow prev"
              onClick={() => onNavigate(detail.prevId)}
              title="Previous image (Left Arrow)"
            >
              <ChevronLeft size={22} />
            </button>
          )}
          {detail?.nextId && (
            <button
              type="button"
              className="nav-arrow next"
              onClick={() => onNavigate(detail.nextId)}
              title="Next image (Right Arrow)"
            >
              <ChevronRight size={22} />
            </button>
          )}
        </div>

        <aside className="detail-sidebar">
          <div className="sidebar-header">
            <div>
              <h2 title={detail?.filename}>{detail?.filename || 'Loading…'}</h2>
              {detail?.batchName && <p className="batch-sub">From {detail.batchName}</p>}
            </div>
            <button type="button" className="icon-btn" onClick={onClose} title="Close (Esc)">
              <X size={18} />
            </button>
          </div>

          {detail && (
            <>
              <div className="detail-cta-group">
                <a
                  href={apiUrl(detail.downloadUrl)}
                  download={detail.filename}
                  className="btn-primary full-width"
                >
                  <Download size={17} />
                  Download Original ({formatBytes(detail.sizeBytes)})
                </a>
              </div>

              <div className="meta-section">
                <h3>File Details</h3>
                <dl className="meta-list">
                  <div>
                    <dt>Resolution</dt>
                    <dd>
                      {detail.width && detail.height ? `${detail.width} × ${detail.height} px` : '—'}
                    </dd>
                  </div>
                  <div>
                    <dt>File Size</dt>
                    <dd>{formatBytes(detail.sizeBytes)} ({detail.sizeBytes.toLocaleString()} bytes)</dd>
                  </div>
                  <div>
                    <dt>Format</dt>
                    <dd>{detail.format} ({detail.mimeType})</dd>
                  </div>
                  <div>
                    <dt>Archive Path</dt>
                    <dd className="mono break">{detail.entryPath}</dd>
                  </div>
                  <div>
                    <dt>Extracted At</dt>
                    <dd>{formatDateTime(detail.createdAt)}</dd>
                  </div>
                </dl>
              </div>

              <div className="meta-section">
                <h3>EXIF &amp; Camera Info</h3>
                {exif ? (
                  <dl className="meta-list">
                    {(exif.make || exif.model) && (
                      <div>
                        <dt>Camera</dt>
                        <dd>{[exif.make, exif.model].filter(Boolean).join(' ')}</dd>
                      </div>
                    )}
                    {exif.lensModel && (
                      <div>
                        <dt>Lens</dt>
                        <dd>{exif.lensModel}</dd>
                      </div>
                    )}
                    {exif.dateTimeOriginal && (
                      <div>
                        <dt>Captured</dt>
                        <dd>{formatDateTime(exif.dateTimeOriginal)}</dd>
                      </div>
                    )}
                    {exif.focalLength && (
                      <div>
                        <dt>Focal Length</dt>
                        <dd>{exif.focalLength} mm</dd>
                      </div>
                    )}
                    {exif.fNumber && (
                      <div>
                        <dt>Aperture</dt>
                        <dd>f/{exif.fNumber}</dd>
                      </div>
                    )}
                    {exif.exposureTime && (
                      <div>
                        <dt>Shutter</dt>
                        <dd>{formatExposure(exif.exposureTime)}</dd>
                      </div>
                    )}
                    {exif.iso && (
                      <div>
                        <dt>ISO</dt>
                        <dd>{exif.iso}</dd>
                      </div>
                    )}
                    {exif.software && (
                      <div>
                        <dt>Software</dt>
                        <dd>{exif.software}</dd>
                      </div>
                    )}
                    {typeof exif.latitude === 'number' && typeof exif.longitude === 'number' && (
                      <div>
                        <dt>GPS</dt>
                        <dd className="mono">
                          {exif.latitude.toFixed(5)}, {exif.longitude.toFixed(5)}
                        </dd>
                      </div>
                    )}
                  </dl>
                ) : (
                  <p className="muted-note">No embedded EXIF camera tags present in this file.</p>
                )}
              </div>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}

