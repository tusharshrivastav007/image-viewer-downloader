import crypto from 'node:crypto';
import { ADMIN_PASSWORD, AUTH_SECRET, CORS_ORIGINS } from './config.js';

const COOKIE_NAME = 'ivd_admin_session';
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function signPayload(payloadB64) {
  return crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(payloadB64)
    .digest('base64url');
}

export function verifyPassword(input) {
  if (typeof input !== 'string') return false;
  const expected = Buffer.from(ADMIN_PASSWORD, 'utf8');
  const actual = Buffer.from(input, 'utf8');
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

export function createSessionToken() {
  const payload = {
    role: 'admin',
    exp: Date.now() + TOKEN_TTL_MS
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signPayload(payloadB64);
  return `${payloadB64}.${sig}`;
}

export function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sig] = parts;
  const expectedSig = signPayload(payloadB64);
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length) return false;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return false;

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    return payload?.role === 'admin' && typeof payload.exp === 'number' && payload.exp > Date.now();
  } catch {
    return false;
  }
}

export function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    result[key] = decodeURIComponent(val);
  }
  return result;
}

export function getTokenFromRequest(req) {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[COOKIE_NAME] || null;
}

function isHttpsRequest(req) {
  if (!req) return false;
  if (req.secure) return true;
  const proto = req.headers?.['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim() === 'https';
  }
  return false;
}

function getCookieOptions(req) {
  const secure = isHttpsRequest(req);
  const crossOrigin = CORS_ORIGINS.length > 0 && secure;
  return {
    httpOnly: true,
    sameSite: crossOrigin ? 'none' : 'lax',
    secure,
    path: '/'
  };
}

export function setSessionCookie(res, token, req) {
  res.cookie(COOKIE_NAME, token, {
    ...getCookieOptions(req),
    maxAge: TOKEN_TTL_MS
  });
}

export function clearSessionCookie(res, req) {
  res.clearCookie(COOKIE_NAME, getCookieOptions(req));
}

export function requireAdmin(req, res, next) {
  const token = getTokenFromRequest(req);
  if (!verifySessionToken(token)) {
    return res.status(401).json({ error: 'Unauthorized. Please sign in to the admin panel.' });
  }
  return next();
}

