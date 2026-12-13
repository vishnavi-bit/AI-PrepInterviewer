/** @jest-environment node */
// Registration email, forgot password, reset password and the confirmation email, against the real server and database.
// Messages are captured by the in-memory mail transport; SMTP delivery uses the same code path with your credentials.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import type { Server } from 'http';

jest.setTimeout(60000);
let server: Server;
let base: string;
let tmp: string;

async function call(method: string, p: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = body ? { 'content-type': 'application/json' } : {};
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json: any = undefined;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: res.status, json, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

async function waitForMail(to: string, subject?: string) {
  const { sentMail } = await import('../../src/services/email');
  for (let i = 0; i < 50; i++) {
    const mail = sentMail().find((m) => m.to === to && (!subject || m.subject === subject));
    if (mail) return mail;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return undefined;
}

// The reset link in the captured email, e.g. https://prep.example.test/reset-password?token=...
function tokenFrom(mail: { text: string }): string {
  const m = /reset-password\?token=([A-Za-z0-9_\-]+)/.exec(mail.text);
  if (!m) throw new Error('no reset link in the email');
  return decodeURIComponent(m[1]);
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-recovery-'));
  process.env.NODE_ENV = 'test';
  delete process.env.K_SERVICE;
  delete process.env.FUNCTIONS_EMULATOR;
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  delete process.env.DATABASE_AUTH_TOKEN;
  process.env.DATABASE_URL = `file:${path.join(tmp, 'test.db')}`;
  process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
  process.env.JWT_SECRET = 'test-secret-that-is-long-enough-123';
  process.env.MAIL_TRANSPORT = 'memory';
  process.env.FRONTEND_URL = 'https://prep.example.test';
  process.env.PASSWORD_RESET_TOKEN_TTL_MINUTES = '60';
  const { start } = await import('../../src/http/server');
  server = await start(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows keeps the database locked briefly */ }
});

describe('registration', () => {
  it('uses the deployed Firebase Hosting origin instead of a localhost email URL', async () => {
    const saved = {
      service: process.env.K_SERVICE,
      project: process.env.GCLOUD_PROJECT,
      frontend: process.env.FRONTEND_URL,
    };
    process.env.K_SERVICE = 'api';
    delete process.env.GCLOUD_PROJECT;
    process.env.FRONTEND_URL = 'http://localhost:5173';
    try {
      const { resetMessage, resetPasswordLink, welcomeMessage } = await import('../../src/services/email');
      const welcome = welcomeMessage('user@example.com', 'Test User');
      const resetLink = resetPasswordLink('sample-token');
      const reset = resetMessage('user@example.com', 'Test User', resetLink, 60);
      expect(welcome.text).toContain('https://ai-interview-now.web.app/login');
      expect(welcome.html).toContain('href="https://ai-interview-now.web.app/login"');
      expect(resetPasswordLink('sample-token')).toBe('https://ai-interview-now.web.app/reset-password?token=sample-token');
      expect(reset.text).toContain('https://ai-interview-now.web.app/reset-password?token=sample-token');
      expect(reset.html).toContain('href="https://ai-interview-now.web.app/reset-password?token=sample-token"');
    } finally {
      if (saved.service === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = saved.service;
      if (saved.project === undefined) delete process.env.GCLOUD_PROJECT;
      else process.env.GCLOUD_PROJECT = saved.project;
      if (saved.frontend === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = saved.frontend;
    }
  });

  it('keeps localhost email links in local development', async () => {
    const saved = {
      service: process.env.K_SERVICE,
      project: process.env.GCLOUD_PROJECT,
      frontend: process.env.FRONTEND_URL,
    };
    delete process.env.K_SERVICE;
    delete process.env.GCLOUD_PROJECT;
    process.env.FRONTEND_URL = 'http://localhost:5173';
    try {
      const { resetPasswordLink, welcomeMessage } = await import('../../src/services/email');
      expect(welcomeMessage('user@example.com', 'Test User').html).toContain('href="http://localhost:5173/login"');
      expect(resetPasswordLink('sample-token')).toBe('http://localhost:5173/reset-password?token=sample-token');
    } finally {
      if (saved.service === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = saved.service;
      if (saved.project === undefined) delete process.env.GCLOUD_PROJECT;
      else process.env.GCLOUD_PROJECT = saved.project;
      if (saved.frontend === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = saved.frontend;
    }
  });

  it('creates the account without logging in, and sends the welcome email before success', async () => {
    const { resetSentMail, sentMail } = await import('../../src/services/email');
    resetSentMail();
    const r = await call('POST', '/api/auth/register', { name: 'Welcome Person', email: 'welcome@example.com', password: 'StrongPass123' });
    expect(r.status).toBe(201);
    expect(r.cookie).toBeUndefined();
    expect(r.json.email).toBe('welcome@example.com');
    const mail = sentMail().find((m) => m.to === 'welcome@example.com');
    expect(mail).toBeDefined();
    expect(mail!.subject).toBe('Welcome to AI PrepInterviewer!');
    expect(mail!.text).toContain('Thank you for registering! Welcome to AI PrepInterviewer. Your account has been created successfully.');
    expect(mail!.text).toContain('resume-based questions, realistic mock interviews');
    expect(mail!.text).toContain('https://prep.example.test/login');
    expect(mail!.html).toContain('href="https://prep.example.test/login"');
    expect(mail!.html).toMatch(/Welcome to AI PrepInterviewer, Welcome Person!/);
    expect(mail!.html).toContain('resume-based questions, realistic mock interviews');
    expect(mail!.html).toMatch(/Log in to your account/);
  });

  it('keeps registration successful after welcome email failure and never resends for a duplicate account', async () => {
    const email = await import('../../src/services/email');
    const savedPass = process.env.SMTP_PASS;
    process.env.SMTP_PASS = 'test-only-smtp-password';
    const smtpError = Object.assign(new Error(`simulated SMTP outage: ${process.env.SMTP_PASS}`), { code: 'EAUTH', command: 'AUTH', responseCode: 535 });
    const send = jest.spyOn(email, 'sendMail').mockRejectedValueOnce(smtpError);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const r = await call('POST', '/api/auth/register', { name: 'Mail Failure', email: 'mail-failure@example.com', password: 'StrongPass123' });
      expect(r.status).toBe(201);
      expect(r.json.email).toBe('mail-failure@example.com');
      expect(send).toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith('[welcome-email] delivery failed', expect.objectContaining({
        message: 'simulated SMTP outage: [REDACTED]',
        code: 'EAUTH',
        command: 'AUTH',
        responseCode: 535,
      }));
      const retry = await call('POST', '/api/auth/register', { name: 'Mail Failure', email: 'mail-failure@example.com', password: 'StrongPass123' });
      expect(retry.status).toBe(409);
      expect(send).toHaveBeenCalledTimes(1);
      expect((await call('POST', '/api/auth/login', { email: 'mail-failure@example.com', password: 'StrongPass123' })).status).toBe(200);
    } finally {
      send.mockRestore();
      log.mockRestore();
      if (savedPass === undefined) delete process.env.SMTP_PASS;
      else process.env.SMTP_PASS = savedPass;
    }
  });

  it('keeps registration successful when no email transport is configured', async () => {
    const keys = ['MAIL_TRANSPORT', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM'] as const;
    const saved = new Map(keys.map((key) => [key, process.env[key]]));
    const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const key of keys) delete process.env[key];
    try {
      const r = await call('POST', '/api/auth/register', { name: 'No Mail Config', email: 'no-mail-config@example.com', password: 'StrongPass123' });
      expect(r.status).toBe(201);
      expect(r.json.email).toBe('no-mail-config@example.com');
      expect(info).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith('[welcome-email] delivery failed', expect.objectContaining({
        message: expect.stringContaining('SMTP_HOST'),
      }));
    } finally {
      info.mockRestore();
      log.mockRestore();
      for (const key of keys) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('uses Firebase SMTP parameter values and requires a sender address', async () => {
    const email = await import('../../src/services/email');
    const keys = ['NODE_ENV', 'MAIL_TRANSPORT', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM', 'FRONTEND_URL'] as const;
    const saved = new Map(keys.map((key) => [key, process.env[key]]));
    process.env.NODE_ENV = 'production';
    delete process.env.MAIL_TRANSPORT;
    process.env.SMTP_USER = 'test-user@example.test';
    process.env.SMTP_PASS = 'test-only-smtp-password';
    process.env.FRONTEND_URL = 'https://prep.example.test';
    try {
      email.configureSmtpSettings({ host: 'smtp.example.test', port: '587', from: '' });
      expect(email.mailConfigurationIssues()).toContain('MAIL_FROM');

      email.configureSmtpSettings({ host: 'smtp.example.test', port: '587', from: 'sender@example.test' });
      expect(email.mailConfigurationIssues()).toEqual([]);
    } finally {
      email.configureSmtpSettings(undefined);
      for (const key of keys) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('rejects a duplicate email with a clear message', async () => {
    const r = await call('POST', '/api/auth/register', { name: 'Welcome Again', email: 'WELCOME@example.com', password: 'StrongPass123' });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/already exists/);
  });

  it('lets the new user log in straight after registering', async () => {
    const login = await call('POST', '/api/auth/login', { email: 'welcome@example.com', password: 'StrongPass123' });
    expect(login.status).toBe(200);
    expect(login.cookie).toMatch(/^__session=/);
  });
});

describe('forgot password and reset', () => {
  beforeAll(async () => {
    await call('POST', '/api/auth/register', { name: 'Reset Person', email: 'reset@example.com', password: 'OldPassword1' });
  });

  beforeEach(async () => {
    const { resetForgotPasswordRateLimits } = await import('../../src/routes/auth');
    resetForgotPasswordRateLimits();
  });

  it('sends a reset link to a registered address', async () => {
    const { resetSentMail, sentMail } = await import('../../src/services/email');
    resetSentMail();
    const r = await call('POST', '/api/auth/forgot-password', { email: 'reset@example.com' });
    expect(r.status).toBe(200);
    const mail = await waitForMail('reset@example.com');
    expect(mail).toBeDefined();
    expect(mail!.subject).toMatch(/Reset your AI PrepInterviewer password/);
    expect(mail!.text).toMatch(/expires in 60 minutes/);
    expect(mail!.html).toMatch(/Choose a new password/);
    const token = tokenFrom(mail!);
    expect(token.length).toBeGreaterThan(30);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    const client = (await import('@libsql/client')).createClient({ url: process.env.DATABASE_URL! });
    const stored = await client.execute({ sql: 'SELECT token_hash FROM password_reset_tokens', args: [] });
    client.close();
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].token_hash).toBe(crypto.createHash('sha256').update(token).digest('hex'));
    expect(stored.rows[0].token_hash).not.toBe(token);
  });

  it('answers identically for registered and unknown email addresses', async () => {
    const registered = await call('POST', '/api/auth/forgot-password', { email: 'reset@example.com' });
    const unknown = await call('POST', '/api/auth/forgot-password', { email: 'nobody-here@example.com' });
    expect(registered.status).toBe(200);
    expect(unknown.status).toBe(registered.status);
    expect(unknown.json).toEqual(registered.json);
    expect(unknown.json.message).toMatch(/If an account uses this email/);
  });

  it('limits reset requests to five per IP and email in the rate window', async () => {
    const { resetSentMail, sentMail } = await import('../../src/services/email');
    resetSentMail();
    const responses: Awaited<ReturnType<typeof call>>[] = [];
    for (let i = 0; i < 6; i++) {
      responses.push(await call('POST', '/api/auth/forgot-password', { email: 'reset@example.com' }));
    }
    expect(responses.every((response) => response.status === 200 && response.json.message === responses[0].json.message)).toBe(true);
    await waitForMail('reset@example.com');
    expect(sentMail().filter((mail) => mail.to === 'reset@example.com')).toHaveLength(5);
  });

  it('checks a link before the form is shown', async () => {
    const { resetSentMail } = await import('../../src/services/email');
    resetSentMail();
    await call('POST', '/api/auth/forgot-password', { email: 'reset@example.com' });
    const token = tokenFrom((await waitForMail('reset@example.com'))!);
    const ok = await fetch(`${base}/api/auth/reset-password/check?token=${encodeURIComponent(token)}`).then((r) => r.json());
    expect(ok.valid).toBe(true);
    const bad = await fetch(`${base}/api/auth/reset-password/check?token=not-a-real-token-value-here`).then((r) => r.json());
    expect(bad.valid).toBe(false);
  });

  it('resets the password once, sends a confirmation, and refuses the same link again', async () => {
    const { resetSentMail, sentMail } = await import('../../src/services/email');
    resetSentMail();
    const session = await call('POST', '/api/auth/login', { email: 'reset@example.com', password: 'OldPassword1' });
    expect(session.cookie).toMatch(/^__session=/);
    await call('POST', '/api/auth/forgot-password', { email: 'reset@example.com' });
    const token = tokenFrom((await waitForMail('reset@example.com'))!);

    const done = await call('POST', '/api/auth/reset-password', { token, password: 'NewPassword2' });
    expect(done.status).toBe(200);
    const confirm = await waitForMail('reset@example.com', 'Your AI PrepInterviewer password was changed');
    expect(confirm).toBeDefined();
    expect(confirm!.to).toBe('reset@example.com');

    const again = await call('POST', '/api/auth/reset-password', { token, password: 'AnotherPass3' });
    expect(again.status).toBe(400);
    expect(again.json.error).toMatch(/invalid or has expired/);

    expect((await call('POST', '/api/auth/login', { email: 'reset@example.com', password: 'OldPassword1' })).status).toBe(401);
    expect((await call('POST', '/api/auth/login', { email: 'reset@example.com', password: 'NewPassword2' })).status).toBe(200);
    expect((await call('GET', '/api/auth/me', undefined, session.cookie)).status).toBe(401);
  });

  it('refuses an expired link', async () => {
    const { resetSentMail } = await import('../../src/services/email');
    resetSentMail();
    await call('POST', '/api/auth/forgot-password', { email: 'reset@example.com' });
    const token = tokenFrom((await waitForMail('reset@example.com'))!);
    const { createClient } = await import('@libsql/client');
    const client2 = createClient({ url: process.env.DATABASE_URL! });
    await client2.execute({ sql: 'UPDATE password_reset_tokens SET expires_at = ? WHERE used_at IS NULL', args: ['2000-01-01T00:00:00.000Z'] });
    client2.close();
    const r = await call('POST', '/api/auth/reset-password', { token, password: 'ThirdPassword4' });
    expect(r.status).toBe(400);
  });

  it('rejects a weak new password without touching the link', async () => {
    const r = await call('POST', '/api/auth/reset-password', { token: 'x'.repeat(40), password: 'short' });
    expect(r.status).toBe(400);
  });

  it('rejects an invalid reset token', async () => {
    const r = await call('POST', '/api/auth/reset-password', { token: 'x'.repeat(40), password: 'NewPassword2' });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/invalid or has expired/);
  });
});

describe('when email is not configured', () => {
  it('does not claim a reset email was sent when SMTP is missing', async () => {
    const keys = ['MAIL_TRANSPORT', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM'] as const;
    const saved = new Map(keys.map((key) => [key, process.env[key]]));
    const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const key of keys) delete process.env[key];
    try {
      const r = await call('POST', '/api/auth/forgot-password', { email: 'reset@example.com' });
      expect(r.status).toBe(503);
      expect(r.json.error).toMatch(/email is temporarily unavailable/);
      expect(info).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        'Password reset request rejected because email configuration is incomplete.',
        expect.objectContaining({ issues: expect.arrayContaining(['SMTP_HOST', 'MAIL_FROM']) }),
      );
    } finally {
      info.mockRestore();
      log.mockRestore();
      for (const key of keys) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
