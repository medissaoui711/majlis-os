import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Router } from 'express';

const scryptAsync = promisify(scrypt);
const SCRYPT = Object.freeze({ N: 131072, r: 8, p: 1, keyLength: 64, maxmem: 256 * 1024 * 1024 });
const SESSION_COOKIE = 'majlis_session_local';
const CSRF_COOKIE = 'majlis_csrf_local';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const DUMMY_HASH = 'scrypt$131072$8$1$AAAAAAAAAAAAAAAAAAAAAA$' + 'A'.repeat(86);
const attempts = new Map();

export function isValidEmail(value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function normalizeEmail(value) {
  return value.trim().normalize('NFKC').toLowerCase();
}

export function hashOpaqueToken(value) {
  return createHash('sha256').update(value).digest('hex');
}

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new Error('Password must contain 12 to 128 characters.');
  }
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, SCRYPT.keyLength, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem,
  });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${Buffer.from(derived).toString('base64url')}`;
}

export async function verifyPassword(password, encoded = DUMMY_HASH) {
  if (typeof password !== 'string' || typeof encoded !== 'string') return false;
  const [algorithm, nText, rText, pText, saltText, hashText] = encoded.split('$');
  if (algorithm !== 'scrypt' || !saltText || !hashText) {
    await scryptAsync(password, Buffer.alloc(16), SCRYPT.keyLength, {
      N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem,
    });
    return false;
  }
  const n = Number(nText), r = Number(rText), p = Number(pText);
  if (![n, r, p].every(Number.isSafeInteger) || n < 32768 || n > 131072 || r !== 8 || p !== 1) return false;
  const salt = Buffer.from(saltText, 'base64url');
  const expected = Buffer.from(hashText, 'base64url');
  if (salt.length !== 16 || expected.length !== SCRYPT.keyLength) return false;
  const actual = Buffer.from(await scryptAsync(password, salt, expected.length, {
    N: n, r, p, maxmem: SCRYPT.maxmem,
  }));
  return timingSafeEqual(actual, expected);
}

function isLoopbackAddress(address = '') {
  const normalized = address.toLowerCase().replace(/^::ffff:/, '');
  return normalized === '127.0.0.1' || normalized.startsWith('127.')
    || normalized === '::1' || normalized === '0:0:0:0:0:0:0:1';
}

function isLocalRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress || '')) return false;
  if (req.get('forwarded') || req.get('x-forwarded-for') || req.get('x-forwarded-host') || req.get('x-forwarded-proto')) return false;
  try {
    const host = new URL(`http://${req.get('host') || ''}`).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  } catch {
    return false;
  }
}

function hasSameOrigin(req) {
  const origin = req.get('origin');
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    const host = new URL(`http://${req.get('host') || ''}`);
    return parsed.host.toLowerCase() === host.host.toLowerCase()
      && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
  } catch {
    return false;
  }
}

function readCookie(req, name) {
  const header = req.get('cookie') || '';
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function recordAttempt(key, now) {
  const current = attempts.get(key);
  if (!current || now - current.startedAt > 15 * 60 * 1000) {
    attempts.set(key, { startedAt: now, count: 1 });
    return 1;
  }
  current.count += 1;
  return current.count;
}

function clearAttempt(key) {
  attempts.delete(key);
}

function sendUnauthenticated(res) {
  return res.status(401).set('Cache-Control', 'no-store').json({ error: { code: 'UNAUTHENTICATED', message: 'Authentication is required.' } });
}

export function createAuthRouter({ crmStore, securityAnchor }) {
  const router = Router();

  async function resolveSession(req, res, requireCsrf = false) {
    if (!isLocalRequest(req)) {
      res.status(403).set('Cache-Control', 'no-store').json({ error: { code: 'LOCAL_ACCESS_ONLY', message: 'Authentication is available only through the local loopback interface.' } });
      return null;
    }
    const token = readCookie(req, SESSION_COOKIE);
    if (!token || token.length < 40 || token.length > 100) {
      sendUnauthenticated(res);
      return null;
    }
    const session = crmStore.getSessionByTokenHash(hashOpaqueToken(token));
    if (!session || session.revoked_at || session.user_status !== 'active'
      || session.membership_status !== 'active' || session.workspace_status !== 'active'
      || session.pending_recovery_operation_id || Date.parse(session.expires_at) <= Date.now()) {
      sendUnauthenticated(res);
      return null;
    }
    try {
      const anchor = securityAnchor.read();
      if (anchor.workspaceId !== session.workspace_id
        || anchor.generation !== session.security_generation
        || session.security_generation !== session.security_generation_mirror) {
        throw new Error('Security generation mismatch.');
      }
    } catch {
      res.status(503).set('Cache-Control', 'no-store').json({ error: { code: 'SECURITY_ANCHOR_UNAVAILABLE', message: 'Security state cannot be verified; access is disabled.' } });
      return null;
    }
    if (requireCsrf) {
      const cookieToken = readCookie(req, CSRF_COOKIE);
      const headerToken = req.get('x-csrf-token');
      if (!hasSameOrigin(req) || !cookieToken || !headerToken || cookieToken !== headerToken
        || hashOpaqueToken(headerToken) !== session.csrf_token_hash) {
        res.status(403).set('Cache-Control', 'no-store').json({ error: { code: 'CSRF_REJECTED', message: 'The request origin or CSRF token is invalid.' } });
        return null;
      }
    }
    return session;
  }

  router.post('/login', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!isLocalRequest(req)) return res.status(403).json({ error: { code: 'LOCAL_ACCESS_ONLY', message: 'Authentication is available only through the local loopback interface.' } });
    if (!hasSameOrigin(req)) return res.status(403).json({ error: { code: 'ORIGIN_REJECTED', message: 'A same-origin request is required.' } });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    if (Object.keys(body).some((key) => !['email', 'password'].includes(key))
      || typeof body.email !== 'string' || body.email.length > 254
      || typeof body.password !== 'string' || body.password.length > 128) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Email and password are required.' } });
    }

    const email = normalizeEmail(body.email);
    const attemptKey = req.socket.remoteAddress || 'local';
    if (recordAttempt(attemptKey, Date.now()) > 5) {
      return res.status(429).json({ error: { code: 'LOGIN_RATE_LIMITED', message: 'Too many login attempts. Try again later.' } });
    }

    let anchor;
    try {
      anchor = securityAnchor.read();
      const user = crmStore.findUserForLogin(email);
      const validPassword = await verifyPassword(body.password, user?.password_hash || DUMMY_HASH);
      if (!user || user.user_status !== 'active' || user.membership_status !== 'active'
        || user.workspace_id !== anchor.workspaceId || user.pending_recovery_operation_id
        || user.security_generation_mirror !== anchor.generation || !validPassword) {
        if (user?.workspace_id) {
          try { crmStore.recordAuthenticationFailure(user.workspace_id, new Date().toISOString(), randomUUID()); } catch { /* do not leak audit/storage errors to login callers */ }
        }
        return sendUnauthenticated(res);
      }

      const token = randomBytes(32).toString('base64url');
      const csrfToken = randomBytes(32).toString('base64url');
      const createdAt = new Date();
      const expiresAt = new Date(createdAt.getTime() + SESSION_TTL_MS);
      crmStore.createSession({
        id: randomUUID(),
        userId: user.user_id,
        workspaceId: user.workspace_id,
        tokenHash: hashOpaqueToken(token),
        csrfTokenHash: hashOpaqueToken(csrfToken),
        securityGeneration: anchor.generation,
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        auditId: randomUUID(),
      });
      clearAttempt(attemptKey);
      res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', path: '/', maxAge: SESSION_TTL_MS });
      res.cookie(CSRF_COOKIE, csrfToken, { httpOnly: false, sameSite: 'strict', path: '/', maxAge: SESSION_TTL_MS });
      return res.status(200).json({
        user: { id: user.user_id, email: user.email, displayName: user.display_name, role: user.role },
        workspaceId: user.workspace_id,
        csrfToken,
        expiresAt: expiresAt.toISOString(),
      });
    } catch {
      return res.status(503).json({ error: { code: 'AUTHENTICATION_UNAVAILABLE', message: 'Authentication is not configured or its security state cannot be verified.' } });
    }
  });

  router.get('/me', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const session = await resolveSession(req, res);
    if (!session) return;
    return res.json({
      user: { id: session.user_id, email: session.email, displayName: session.display_name, role: session.role },
      workspaceId: session.workspace_id,
      expiresAt: session.expires_at,
    });
  });

  router.post('/logout', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const session = await resolveSession(req, res, true);
    if (!session) return;
    const token = readCookie(req, SESSION_COOKIE);
    try {
      crmStore.revokeSession(hashOpaqueToken(token), new Date().toISOString(), randomUUID());
    } catch {
      return res.status(500).json({ error: { code: 'LOGOUT_FAILED', message: 'The session could not be revoked.' } });
    }
    res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', path: '/' });
    res.clearCookie(CSRF_COOKIE, { httpOnly: false, sameSite: 'strict', path: '/' });
    return res.status(200).json({ ok: true });
  });

  return router;
}


export function createRequireAuth({ crmStore, securityAnchor }) {
  return (req, res, next) => {
    if (!isLocalRequest(req)) {
      return res.status(403).set('Cache-Control', 'no-store').json({
        error: { code: 'LOCAL_ACCESS_ONLY', message: 'CRM access is available only through the local loopback interface.' },
      });
    }
    const token = readCookie(req, SESSION_COOKIE);
    if (!token || token.length < 40 || token.length > 100) return sendUnauthenticated(res);
    const session = crmStore.getSessionByTokenHash(hashOpaqueToken(token));
    if (!session || session.revoked_at || session.user_status !== 'active'
      || session.membership_status !== 'active' || session.workspace_status !== 'active'
      || session.pending_recovery_operation_id || Date.parse(session.expires_at) <= Date.now()) return sendUnauthenticated(res);
    try {
      const anchor = securityAnchor.read();
      if (anchor.workspaceId !== session.workspace_id
        || anchor.generation !== session.security_generation
        || session.security_generation !== session.security_generation_mirror) {
        throw new Error('Security generation mismatch.');
      }
      const permissions = crmStore.listWorkspacePermissions(
        session.workspace_id, session.user_id, new Date().toISOString(),
      );
      req.auth = Object.freeze({
        actorId: session.user_id,
        workspaceId: session.workspace_id,
        role: session.role,
        sessionId: session.session_id,
        csrfTokenHash: session.csrf_token_hash,
        permissions: Object.freeze(permissions),
      });
      return next();
    } catch {
      return res.status(503).set('Cache-Control', 'no-store').json({
        error: { code: 'SECURITY_ANCHOR_UNAVAILABLE', message: 'Security state cannot be verified; CRM access is disabled.' },
      });
    }
  };
}

export function requireCsrf(req, res, next) {
  const cookieToken = readCookie(req, CSRF_COOKIE);
  const headerToken = req.get('x-csrf-token');
  if (!hasSameOrigin(req) || !cookieToken || !headerToken || cookieToken !== headerToken
    || !req.auth?.csrfTokenHash || hashOpaqueToken(headerToken) !== req.auth.csrfTokenHash) {
    return res.status(403).set('Cache-Control', 'no-store').json({
      error: { code: 'CSRF_REJECTED', message: 'The request origin or CSRF token is invalid.' },
    });
  }
  return next();
}
