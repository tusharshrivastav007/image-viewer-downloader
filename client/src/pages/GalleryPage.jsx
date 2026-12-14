import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  Download,
  Eye,
  Grid,
  Image as ImageIcon,
  List,
  Search,
  Settings,
  ShieldCheck
} from 'lucide-react';
import DetailModal from '../components/DetailModal.jsx';
import { apiFetch, apiUrl } from '../utils/api.js';
import { formatBytes } from '../utils/format.js';

export default function GalleryPage() {
  const { id: routeImageId } = useParams();
  const navigate = useNavigate();

  const [images, setImages] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [filters, setFilters] = useState({ formats: [], batches: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [format, setFormat] = useState('ALL');
  const [jobId, setJobId] = useState('ALL');
  const [sort, setSort] = useState('newest');
  const [viewMode, setViewMode] = useState('grid');

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQ(q);
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [q]);

  const fetchImages = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({
        page: String(page),
        limit: '60',
        sort
      });
      if (debouncedQ) params.set('q', debouncedQ);
      if (format !== 'ALL') params.set('format', format);
      if (jobId !== 'ALL') params.set('jobId', jobId);

      const res = await apiFetch(`/api/images?${params.toString()}`);
      if (!res.ok) throw new Error('Failed to load images');
      const data = await res.json();
      setImages(data.items);
      setTotal(data.total);
      setTotalPages(data.totalPages);
      setFilters(data.filters);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [page, debouncedQ, format, jobId, sort]);

  useEffect(() => {
    void fetchImages();
  }, [fetchImages]);

  const openDetail = (id) => navigate(`/image/${id}`);
  const closeDetail = () => navigate('/');

  return (
    <div className="page-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="brand">
            <span className="brand-icon">
              <ImageIcon size={20} />
            </span>
            <div>
              <strong>Image Archive</strong>
              <span>Original Quality Viewer &amp; Downloader</span>
            </div>
          </Link>

          <div className="topbar-right">
            <span className="badge-pill">
              <ShieldCheck size={14} />
              {total.toLocaleString()} Original {total === 1 ? 'Image' : 'Images'}
            </span>
            <Link to="/admin" className="btn-secondary">
              <Settings size={16} />
              Admin Panel
            </Link>
          </div>
        </div>
      </header>

      <main className="container">
        <section className="controls-bar">
          <div className="search-box">
            <Search size={16} />
            <input
              type="search"
              placeholder="Search filename or folder path…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>

          <div className="filter-group">
            <select
              value={jobId}
              onChange={(e) => {
                setJobId(e.target.value);
                setPage(1);
              }}
              aria-label="Filter by ZIP batch"
            >
              <option value="ALL">All ZIP Batches</option>
              {filters.batches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.count})
                </option>
              ))}
            </select>

            <select
              value={format}
              onChange={(e) => {
                setFormat(e.target.value);
                setPage(1);
              }}
              aria-label="Filter by image format"
            >
              <option value="ALL">All Formats</option>
              {filters.formats.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>

            <select
              value={sort}
              onChange={(e) => {
                setSort(e.target.value);
                setPage(1);
              }}
              aria-label="Sort images"
            >
              <option value="newest">Newest First</option>
              <option value="oldest">Oldest First</option>
              <option value="name_asc">Name (A–Z)</option>
              <option value="name_desc">Name (Z–A)</option>
              <option value="size_desc">Largest File First</option>
              <option value="size_asc">Smallest File First</option>
            </select>

            <div className="view-toggle" role="group" aria-label="View mode">
              <button
                type="button"
                className={viewMode === 'grid' ? 'active' : ''}
                onClick={() => setViewMode('grid')}
                title="Grid View"
              >
                <Grid size={16} />
              </button>
              <button
                type="button"
                className={viewMode === 'list' ? 'active' : ''}
                onClick={() => setViewMode('list')}
                title="List View"
              >
                <List size={16} />
              </button>
            </div>
          </div>
        </section>

        {error && <div className="alert error">{error}</div>}

        {loading ? (
          <div className="empty-state">Loading images…</div>
        ) : images.length === 0 ? (
          <div className="empty-state">
            <ImageIcon size={40} strokeWidth={1.5} />
            <h2>No images available yet</h2>
            <p>
              Upload a ZIP archive of images in the <Link to="/admin">Admin Panel</Link> to extract
              and browse them here at full original quality.
            </p>
          </div>
        ) : viewMode === 'grid' ? (
          <section className="image-grid">
            {images.map((img) => (
              <article key={img.id} className="image-card">
                <button
                  type="button"
                  className="thumb-wrap"
                  onClick={() => openDetail(img.id)}
                  title={`Preview ${img.filename}`}
                >
                  <img src={apiUrl(img.thumbUrl)} alt={img.filename} loading="lazy" />
                  <span className="format-tag">{img.format}</span>
                </button>
                <div className="card-body">
                  <div className="card-title" title={img.entryPath}>
                    {img.filename}
                  </div>
                  <div className="card-meta">
                    <span>
                      {img.width && img.height ? `${img.width}×${img.height}` : 'Original'}
                    </span>
                    <span>{formatBytes(img.sizeBytes)}</span>
                  </div>
                  <div className="card-actions">
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => openDetail(img.id)}
                    >
                      <Eye size={14} />
                      Preview
                    </button>
                    <a
                      href={apiUrl(img.downloadUrl)}
                      download={img.filename}
                      className="btn-ghost primary"
                    >
                      <Download size={14} />
                      Download
                    </a>
                  </div>
                </div>
              </article>
            ))}
          </section>
        ) : (
          <section className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Image</th>
                  <th>Filename / Archive Path</th>
                  <th>ZIP Batch</th>
                  <th>Dimensions</th>
                  <th>Format</th>
                  <th>Original Size</th>
                  <th className="right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {images.map((img) => (
                  <tr key={img.id}>
                    <td>
                      <button
                        type="button"
                        className="list-thumb-btn"
                        onClick={() => openDetail(img.id)}
                      >
                        <img src={apiUrl(img.thumbUrl)} alt={img.filename} loading="lazy" />
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => openDetail(img.id)}
                      >
                        {img.filename}
                      </button>
                      <div className="sub-path">{img.entryPath}</div>
                    </td>
                    <td className="muted">{img.batchName || '—'}</td>
                    <td>{img.width && img.height ? `${img.width} × ${img.height}` : '—'}</td>
                    <td>
                      <span className="pill neutral">{img.format}</span>
                    </td>
                    <td>{formatBytes(img.sizeBytes)}</td>
                    <td className="right">
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => openDetail(img.id)}
                        >
                          <Eye size={14} />
                          Detail
                        </button>
                        <a
                          href={apiUrl(img.downloadUrl)}
                          download={img.filename}
                          className="btn-ghost primary"
                        >
                          <Download size={14} />
                          Download
                        </a>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {totalPages > 1 && (
          <nav className="pagination" aria-label="Pagination">
            <button
              type="button"
              className="btn-secondary"
              disabled={page <= 1}
              onClick={() => {
                setPage((p) => p - 1);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
            >
              Previous
            </button>
            <span>
              Page {page} of {totalPages} ({total.toLocaleString()} items)
            </span>
            <button
              type="button"
              className="btn-secondary"
              disabled={page >= totalPages}
              onClick={() => {
                setPage((p) => p + 1);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
            >
              Next
            </button>
          </nav>
        )}
      </main>

      {routeImageId && (
        <DetailModal
          imageId={routeImageId}
          onClose={closeDetail}
          onNavigate={(nextId) => navigate(`/image/${nextId}`)}
        />
      )}
    </div>
  );
}

