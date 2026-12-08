import fs from 'fs';
import os from 'os';
import path from 'path';
import { asExecutor, createDb } from '../../../../src/db/client';

async function withEnvironment(updates: Record<string, string | undefined>, run: () => void | Promise<void>): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(updates)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('database client contract', () => {
  it('creates, inserts, reads and counts rows', async () => {
    const db = createDb({ url: ':memory:' });
    await db.execute('CREATE TABLE t (a TEXT, n INTEGER)');
    const r = await db.execute({ sql: 'INSERT INTO t VALUES (?, ?)', args: ['x', 1] });
    expect(r.rowsAffected).toBe(1);
    expect((await db.execute('SELECT a, n FROM t')).rows[0]).toMatchObject({ a: 'x', n: 1 });
  });

  it('a file URL creates its folder and the data survives a new client', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knm-db-'));
    try {
      const url = `file:${path.join(dir, 'nested/deeper/app.db')}`;
      const a = createDb({ url });
      await a.execute('CREATE TABLE t (a TEXT)'); await a.execute({ sql: 'INSERT INTO t VALUES (?)', args: ['kept'] }); a.close();
      const b = createDb({ url });
      expect((await b.execute('SELECT a FROM t')).rows[0].a).toBe('kept');
      b.close();
    } finally {
      // Windows: libSQL keeps the file locked until the client is released, so the temp folder may stay behind (the OS cleans it).
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* locked: leave it */ }
    }
  });

  it('prefers Turso environment settings and permits explicitly selected local SQLite', async () => {
    const legacyPath = path.join(os.tmpdir(), `knm-legacy-${Date.now()}.db`);
    const tursoPath = path.join(os.tmpdir(), `knm-turso-${Date.now()}.db`);
    await withEnvironment({
      TURSO_DATABASE_URL: `file:${tursoPath}`,
      DATABASE_URL: `file:${legacyPath}`,
      TURSO_AUTH_TOKEN: undefined,
      DATABASE_AUTH_TOKEN: undefined,
      NODE_ENV: 'test',
      K_SERVICE: undefined,
      FUNCTIONS_EMULATOR: undefined,
    }, () => {
      expect(() => createDb()).toThrow(/TURSO_DATABASE_URL must be a remote/);
      expect(fs.existsSync(legacyPath)).toBe(false);
      expect(fs.existsSync(tursoPath)).toBe(false);
    });

    await withEnvironment({
      TURSO_DATABASE_URL: undefined,
      DATABASE_URL: ':memory:',
      TURSO_AUTH_TOKEN: undefined,
      DATABASE_AUTH_TOKEN: undefined,
      NODE_ENV: 'test',
      K_SERVICE: undefined,
      FUNCTIONS_EMULATOR: undefined,
    }, async () => {
      const db = createDb();
      await db.execute('SELECT 1');
      db.close();
    });
  });

  it('requires Turso URL and secret token in Firebase/production', async () => {
    await withEnvironment({
      NODE_ENV: 'production',
      K_SERVICE: 'test-service',
      FUNCTIONS_EMULATOR: undefined,
      TURSO_DATABASE_URL: undefined,
      TURSO_AUTH_TOKEN: undefined,
      DATABASE_URL: 'file:./data/test.db',
      DATABASE_AUTH_TOKEN: 'legacy-token',
    }, () => {
      expect(() => createDb()).toThrow(/TURSO_DATABASE_URL is required/);
    });

    await withEnvironment({
      NODE_ENV: 'production',
      K_SERVICE: 'test-service',
      FUNCTIONS_EMULATOR: undefined,
      TURSO_DATABASE_URL: 'libsql://example.turso.io',
      TURSO_AUTH_TOKEN: undefined,
      DATABASE_URL: 'file:./data/test.db',
      DATABASE_AUTH_TOKEN: 'legacy-token',
    }, () => {
      expect(() => createDb()).toThrow(/TURSO_AUTH_TOKEN is required/);
    });
  });

  it('fails clearly when local development has no explicit database configuration', async () => {
    await withEnvironment({
      NODE_ENV: 'test',
      K_SERVICE: undefined,
      FUNCTIONS_EMULATOR: undefined,
      TURSO_DATABASE_URL: undefined,
      TURSO_AUTH_TOKEN: undefined,
      DATABASE_URL: undefined,
      DATABASE_AUTH_TOKEN: undefined,
    }, () => {
      expect(() => createDb()).toThrow(/No database is configured/);
    });
  });

  it('lets explicit options win in development and rejects unsupported URLs', async () => {
    await withEnvironment({
      NODE_ENV: 'test',
      K_SERVICE: undefined,
      FUNCTIONS_EMULATOR: undefined,
      TURSO_DATABASE_URL: undefined,
      DATABASE_URL: 'file:./data/test.db',
    }, () => {
      const db = createDb({ url: ':memory:' });
      db.close();
      expect(() => createDb({ url: 'ftp://nope' })).toThrow(/unsupported database URL/);
      expect(() => createDb({ url: 'mysql://x' })).toThrow(/unsupported/);
    });
  });

  it('asExecutor gives the execute(sql, args) shape with plain rows and the affected count', async () => {
    const db = createDb({ url: ':memory:' });
    await db.execute('CREATE TABLE t (a TEXT)');
    const ex = asExecutor(db);
    expect((await ex.execute('INSERT INTO t VALUES (?)', ['a'])).rowsAffected).toBe(1);
    const r = await ex.execute('SELECT a FROM t WHERE a = ?', ['a']);
    expect(r.rows).toEqual([{ a: 'a' }]);
    expect(Object.getPrototypeOf(r.rows[0])).toBe(Object.prototype);
    expect((await ex.execute('DELETE FROM t WHERE a = ?', ['zzz'])).rowsAffected).toBe(0);
  });
});
