/** @jest-environment node */
import argon2 from 'argon2';
import { createClient } from '@libsql/client';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'http';
import { hashPassword, verifyPassword } from '../../src/lib/passwords';

jest.setTimeout(60000);

let server: Server;
let base: string;
let tmp: string;

async function callLogin(email: string, password: string) {
  const response = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  return { status: response.status, cookie: response.headers.get('set-cookie') };
}

async function insertUser(email: string, passwordHash: string): Promise<void> {
  const stamp = new Date().toISOString();
  const client = createClient({ url: process.env.DATABASE_URL! });
  try {
    await client.execute({
      sql: 'INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      args: [crypto.randomUUID(), email, 'Password Migration Test', passwordHash, stamp, stamp],
    });
  } finally {
    client.close();
  }
}

async function readPasswordHash(email: string): Promise<string> {
  const client = createClient({ url: process.env.DATABASE_URL! });
  try {
    const result = await client.execute({
      sql: 'SELECT password_hash FROM users WHERE email = ?',
      args: [email],
    });
    if (result.rows.length !== 1) throw new Error('test user was not found');
    return String(result.rows[0].password_hash);
  } finally {
    client.close();
  }
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-password-migration-'));
  process.env.NODE_ENV = 'test';
  delete process.env.K_SERVICE;
  delete process.env.FUNCTIONS_EMULATOR;
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  delete process.env.DATABASE_AUTH_TOKEN;
  process.env.DATABASE_URL = `file:${path.join(tmp, 'test.db')}`;
  process.env.MAIL_TRANSPORT = 'memory';
  process.env.JWT_SECRET = 'test-secret-that-is-long-enough-123';
  const { start } = await import('../../src/http/server');
  server = await start(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Windows may keep the temporary SQLite file locked briefly.
  }
});

describe('legacy password hash migration', () => {
  it('accepts a valid Argon2 password and migrates only that user to scrypt', async () => {
    const email = 'legacy-login@example.test';
    const otherEmail = 'other-legacy-login@example.test';
    const password = 'LegacyPassword123';
    const legacyHash = await argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: 1024,
      timeCost: 1,
      parallelism: 1,
    });
    const otherHash = await argon2.hash('OtherPassword123', {
      type: argon2.argon2id,
      memoryCost: 1024,
      timeCost: 1,
      parallelism: 1,
    });
    await insertUser(email, legacyHash);
    await insertUser(otherEmail, otherHash);

    const login = await callLogin(email, password);

    expect(login.status).toBe(200);
    expect(login.cookie).toMatch(/^pp_session=/);
    const migratedHash = await readPasswordHash(email);
    expect(migratedHash).not.toBe(legacyHash);
    expect(migratedHash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword(password, migratedHash)).toBe(true);
    expect(await readPasswordHash(otherEmail)).toBe(otherHash);
  });

  it('continues to accept scrypt hashes without changing them', async () => {
    const email = 'scrypt-login@example.test';
    const password = 'ScryptPassword123';
    const scryptHash = await hashPassword(password);
    await insertUser(email, scryptHash);

    const login = await callLogin(email, password);

    expect(login.status).toBe(200);
    expect(login.cookie).toMatch(/^pp_session=/);
    expect(await readPasswordHash(email)).toBe(scryptHash);
  });

  it('rejects an incorrect password for an Argon2 account', async () => {
    const email = 'wrong-password@example.test';
    const legacyHash = await argon2.hash('CorrectPassword123', {
      type: argon2.argon2id,
      memoryCost: 1024,
      timeCost: 1,
      parallelism: 1,
    });
    await insertUser(email, legacyHash);

    const login = await callLogin(email, 'IncorrectPassword123');

    expect(login.status).toBe(401);
  });

  it('does not update a hash when login verification fails', async () => {
    const email = 'unchanged-hash@example.test';
    const legacyHash = await argon2.hash('CorrectPassword123', {
      type: argon2.argon2id,
      memoryCost: 1024,
      timeCost: 1,
      parallelism: 1,
    });
    await insertUser(email, legacyHash);

    const login = await callLogin(email, 'IncorrectPassword123');

    expect(login.status).toBe(401);
    expect(await readPasswordHash(email)).toBe(legacyHash);
  });
});
