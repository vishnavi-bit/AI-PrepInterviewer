// Registration, login, logout, the current user, and password recovery (forgot and reset).
import crypto from 'crypto';
import { Router } from 'express';
import { z } from 'zod';
import { hashPassword, isArgon2PasswordHash, verifyPassword } from '../lib/passwords';
import { endSession, requireUser, startSession, userIdOf } from '../lib/session';
import { badRequest, conflict, notFound, serviceUnavailable, unauthorized } from '../lib/errors';
import { db, newId, now, one, run, type Row } from '../lib/db';
import { wrap, parseBody } from '../lib/http';
import { mailConfigurationIssues, mailConfigured, MailNotConfiguredError, passwordChangedMessage, passwordResetTokenTtlMinutes, resetMessage, resetPasswordLink, sendMail, type OutgoingMail, welcomeMessage } from '../services/email';

const RESET_LIMIT = 5;
const RESET_WINDOW_MS = 15 * 60 * 1000;
const RESET_LIMIT_SALT = crypto.randomBytes(32);
const resetRequestBuckets = new Map<string, number[]>();

const registerSchema = z.object({
  name: z.string().trim().min(2, 'Enter your full name.').max(80),
  email: z.email('Enter a valid email address.').max(254).transform((e) => e.toLowerCase()),
  password: z.string().min(8, 'Use at least 8 characters for your password.').max(200),
});
const loginSchema = z.object({
  email: z.email('Enter a valid email address.').max(254).transform((e) => e.toLowerCase()),
  password: z.string().min(1, 'Enter your password.').max(200),
});
const forgotSchema = z.object({
  email: z.email('Enter a valid email address.').max(254).transform((e) => e.toLowerCase()),
});
const resetSchema = z.object({
  token: z.string().min(20, 'This reset link is not valid.').max(200),
  password: z.string().min(8, 'Use at least 8 characters for your new password.').max(200),
});

export const publicUser = (row: Row) => ({ id: String(row.id), name: String(row.name), email: String(row.email), createdAt: String(row.created_at) });

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const isUniqueViolation = (err: unknown) => err instanceof Error && /UNIQUE constraint failed/i.test(err.message);

function resetBucketKey(scope: string, value: string): string {
  return crypto.createHmac('sha256', RESET_LIMIT_SALT).update(`${scope}:${value}`).digest('hex');
}

function activeRequests(key: string, cutoff: number): number[] {
  const requests = (resetRequestBuckets.get(key) ?? []).filter((time) => time > cutoff);
  if (requests.length) resetRequestBuckets.set(key, requests);
  else resetRequestBuckets.delete(key);
  return requests;
}

function allowResetRequest(ip: string, email: string): boolean {
  const cutoff = Date.now() - RESET_WINDOW_MS;
  const ipKey = resetBucketKey('ip', ip);
  const ipRequests = activeRequests(ipKey, cutoff);
  if (ipRequests.length >= RESET_LIMIT) return false;

  const emailKey = resetBucketKey('email', email);
  const emailRequests = activeRequests(emailKey, cutoff);
  ipRequests.push(Date.now());
  resetRequestBuckets.set(ipKey, ipRequests);
  if (emailRequests.length >= RESET_LIMIT) return false;
  emailRequests.push(Date.now());
  resetRequestBuckets.set(emailKey, emailRequests);

  if (resetRequestBuckets.size > 10000) {
    for (const [key, requests] of resetRequestBuckets) {
      const active = requests.filter((time) => time > cutoff);
      if (active.length) resetRequestBuckets.set(key, active);
      else resetRequestBuckets.delete(key);
    }
  }
  return true;
}

export function resetForgotPasswordRateLimits(): void {
  resetRequestBuckets.clear();
}

function tokenHashMatches(token: string, storedHash: string): boolean {
  const supplied = Buffer.from(hashToken(token), 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  return supplied.length === stored.length && crypto.timingSafeEqual(supplied, stored);
}

function emailErrorDetails(error: unknown): Record<string, string | number> {
  if (!(error instanceof Error)) return { name: 'UnknownError', message: 'Unknown email delivery error.' };
  const smtpError = error as Error & { code?: unknown; command?: unknown; responseCode?: unknown };
  const message = [process.env.SMTP_USER, process.env.SMTP_PASS]
    .filter((credential): credential is string => Boolean(credential))
    .reduce((safeMessage, credential) => safeMessage.split(credential).join('[REDACTED]'), error.message);
  return {
    name: error.name,
    message,
    ...(typeof smtpError.code === 'string' ? { code: smtpError.code } : {}),
    ...(typeof smtpError.command === 'string' ? { command: smtpError.command } : {}),
    ...(typeof smtpError.responseCode === 'number' ? { responseCode: smtpError.responseCode } : {}),
  };
}

function queueMail(label: string, createMessage: () => OutgoingMail): void {
  setImmediate(() => {
    void Promise.resolve()
      .then(createMessage)
      .then(sendMail)
      .catch((err) => console.error(`${label} email failed:`, err instanceof Error ? err.message : 'unknown error'));
  });
}

async function processPasswordResetRequest(database: ReturnType<typeof db>, email: string): Promise<void> {
  const user = await one(database, 'SELECT id, name, email FROM users WHERE email = ?', [email]);
  if (!user) return;

  const token = crypto.randomBytes(32).toString('base64url');
  const ttlMinutes = passwordResetTokenTtlMinutes();
  const stamp = now();
  const expires = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
  await run(database, 'INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)', [newId(), String(user.id), hashToken(token), expires, stamp]);
  try {
    if (!mailConfigured()) {
      const issues = mailConfigurationIssues();
      throw new MailNotConfiguredError(`Email configuration is incomplete. Missing or invalid settings: ${issues.join(', ') || 'SMTP configuration'}.`);
    }
    await sendMail(resetMessage(
      String(user.email),
      String(user.name),
      resetPasswordLink(token),
      ttlMinutes,
    ));
  } catch (err) {
    console.error('Password reset email delivery failed.', emailErrorDetails(err));
  }
}

export function mountAuth(router: Router): void {
  // Send one welcome email only for a newly created account; mail failure must not undo registration.
  router.post('/api/auth/register', wrap(async (req, res) => {
    const input = parseBody(registerSchema, req.body);
    const database = db(req);
    const id = newId();
    const stamp = now();
    try {
      await run(database, 'INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [id, input.email, input.name, await hashPassword(input.password), stamp, stamp]);
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('An account with this email already exists. Log in instead.');
      throw err;
    }
    const user = { id, name: input.name, email: input.email, created_at: stamp };
    try {
      if (!mailConfigured()) {
        const issues = mailConfigurationIssues();
        throw new MailNotConfiguredError(`Email configuration is incomplete. Missing or invalid settings: ${issues.join(', ') || 'SMTP configuration'}.`);
      }
      await sendMail(welcomeMessage(input.email, input.name));
    } catch (err) {
      console.error('[welcome-email] delivery failed', emailErrorDetails(err));
    }
    res.status(201).json(publicUser(user));
  }));

  router.post('/api/auth/login', wrap(async (req, res) => {
    const input = parseBody(loginSchema, req.body);
    const database = db(req);
    const user = await one(database, 'SELECT * FROM users WHERE email = ?', [input.email]);
    // The same message for an unknown email and a wrong password, so accounts cannot be probed.
    const storedHash = user ? String(user.password_hash) : '';
    const ok = user ? await verifyPassword(input.password, storedHash) : false;
    if (!user || !ok) throw unauthorized('Invalid email or password.');
    if (isArgon2PasswordHash(storedHash)) {
      const upgradedHash = await hashPassword(input.password);
      await run(database, 'UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?', [upgradedHash, String(user.id), storedHash]);
    }
    await startSession(res, String(user.id), Number(user.session_version ?? 0));
    res.json(publicUser(user));
  }));

  router.post('/api/auth/logout', (_req, res) => {
    endSession(res);
    res.status(204).end();
  });

  router.get('/api/auth/me', requireUser, wrap(async (req, res) => {
    const user = await one(db(req), 'SELECT * FROM users WHERE id = ?', [userIdOf(req)]);
    if (!user) throw notFound('Your account could not be found. Please log in again.');
    res.json(publicUser(user));
  }));

  // Step 1 of recovery: send a single-use reset link to a registered address.
  // The answer is the same whether or not the address has an account, so the form cannot be used to find accounts.
  router.post('/api/auth/forgot-password', wrap(async (req, res) => {
    const input = parseBody(forgotSchema, req.body);
    const generic = { message: 'If an account uses this email, we will try to send a reset link. Check your inbox and spam folder.' };
    if (!mailConfigured()) {
      const issues = mailConfigurationIssues();
      console.error('Password reset request rejected because email configuration is incomplete.', { issues });
      throw serviceUnavailable('Password reset email is temporarily unavailable. Please try again later.');
    }
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    if (!allowResetRequest(ip, input.email)) return res.json(generic);
    const database = db(req);
    await processPasswordResetRequest(database, input.email);
    res.json(generic);
  }));

  // Checks a reset link before the form is shown, so an expired link is explained up front.
  router.get('/api/auth/reset-password/check', wrap(async (req, res) => {
    const token = String(req.query.token ?? '');
    if (token.length < 20) return res.json({ valid: false });
    const row = await one(db(req), 'SELECT id, token_hash FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?', [hashToken(token), now()]);
    res.json({ valid: Boolean(row && tokenHashMatches(token, String(row.token_hash))) });
  }));

  // Step 2 of recovery: set a new password with a valid, unused token. The token is spent in the same step.
  router.post('/api/auth/reset-password', wrap(async (req, res) => {
    const input = parseBody(resetSchema, req.body);
    const database = db(req);
    const row = await one(database, 'SELECT id, user_id, token_hash FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?', [hashToken(input.token), now()]);
    if (row && !tokenHashMatches(input.token, String(row.token_hash))) throw badRequest('This reset link is invalid or has expired. Request a new one.');
    if (!row) throw badRequest('This reset link is invalid or has expired. Request a new one.');
    const userId = String(row.user_id);
    const stamp = now();
    const passwordHash = await hashPassword(input.password);
    // The conditional token spend and password update share a transaction; only one concurrent reset can succeed.
    const results = await database.batch([
      { sql: 'UPDATE password_reset_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?', args: [stamp, String(row.id), stamp] },
      { sql: 'UPDATE users SET password_hash = ?, updated_at = ?, session_version = session_version + 1 WHERE id = ? AND EXISTS (SELECT 1 FROM password_reset_tokens WHERE id = ? AND used_at = ?)', args: [passwordHash, stamp, userId, String(row.id), stamp] },
      { sql: 'UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL', args: [stamp, userId] },
    ], 'write');
    if (results[0].rowsAffected !== 1 || results[1].rowsAffected !== 1) {
      throw badRequest('This reset link is invalid or has expired. Request a new one.');
    }
    const user = await one(database, 'SELECT name, email FROM users WHERE id = ?', [userId]);
    if (user) queueMail('password changed', () => passwordChangedMessage(String(user.email), String(user.name)));
    res.json({ message: 'Your password has been reset. You can log in with your new password.' });
  }));
}
