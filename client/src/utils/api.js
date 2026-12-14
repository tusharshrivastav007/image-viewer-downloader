const RAW_API_BASE = (import.meta.env.VITE_API_BASE || '').trim().replace(/\/+$/, '');

export const API_BASE = RAW_API_BASE;

export function apiUrl(path) {
  if (!path) return path;
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return RAW_API_BASE ? `${RAW_API_BASE}${normalized}` : normalized;
}

export function apiFetch(path, options = {}) {
  return fetch(apiUrl(path), {
    ...(RAW_API_BASE ? { credentials: 'include' } : {}),
    ...options
  });
}
