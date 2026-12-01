import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDb } from '../../../../src/db/client';
import { migrate } from '../../../../src/db/migrate';
import { migrations } from '../../../../src/db/migrations';

const m1 = { id: '001-users', sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); CREATE INDEX users_name ON users(name)' };
const m2 = { id: '002-add-email', sql: 'ALTER TABLE users ADD COLUMN email TEXT' };

async function createLegacyDatabase(withInterviewSession = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-db-'));
  const db = createDb({ url: `file:${path.join(dir, 'legacy.db')}` });
  const statements = [
    `CREATE TABLE users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL, target_role TEXT, avatar_path TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`,
    `INSERT INTO users VALUES ('user-1', 'Test User', 'test@example.invalid', 'hash', 'Engineer', NULL, '2024-01-01', '2024-01-01')`,
    `CREATE TABLE resumes (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
      original_filename TEXT NOT NULL, content_type TEXT NOT NULL, size_bytes INTEGER NOT NULL,
      storage_key TEXT NOT NULL, extracted_text TEXT NOT NULL, uploaded_at TEXT NOT NULL,
      delete_requested_at TEXT
    )`,
    `INSERT INTO resumes VALUES ('resume-1', 'user-1', 'resume.pdf', 'application/pdf', 123, 'resume-key', 'resume text', '2024-01-02', NULL)`,
    `CREATE TABLE resume_analyses (id TEXT PRIMARY KEY, user_id TEXT, ai_output TEXT, corrections TEXT, analyzed_at TEXT)`,
    `CREATE TABLE role_recommendations (id TEXT PRIMARY KEY, user_id TEXT, position TEXT, role_name TEXT, reason TEXT)`,
    `CREATE TABLE interview_sessions (
      id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), role TEXT, interview_type TEXT,
      difficulty TEXT, duration_minutes INTEGER, status TEXT, plan TEXT, started_at TEXT,
      deadline_at TEXT, ended_at TEXT
    )`,
    `CREATE TABLE interview_answers (id TEXT PRIMARY KEY, session_id TEXT, user_id TEXT, seq INTEGER, question TEXT, answer TEXT)`,
    `CREATE TABLE interview_reports (
      id TEXT PRIMARY KEY, session_id TEXT, user_id TEXT, overall_score INTEGER,
      category_scores TEXT, strengths TEXT, improvements TEXT, created_at TEXT
    )`,
    `CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token TEXT)`,
    `INSERT INTO sessions VALUES ('legacy-session', 'user-1', 'session-value')`,
    `CREATE TABLE user_activity (id TEXT PRIMARY KEY, user_id TEXT, activity TEXT)`,
    `INSERT INTO user_activity VALUES ('activity-1', 'user-1', 'login')`,
    `CREATE TABLE interview_configurations (id TEXT PRIMARY KEY, settings TEXT)`,
    `INSERT INTO interview_configurations VALUES ('config-1', 'legacy-config')`,
    `CREATE TABLE interview_settings (id TEXT PRIMARY KEY, settings TEXT)`,
    `INSERT INTO interview_settings VALUES ('settings-1', 'legacy-settings')`,
  ];
  if (withInterviewSession) {
    statements.push(
      `INSERT INTO interview_sessions VALUES ('session-1', 'user-1', 'Engineer', 'Technical', 'Easy', 30, 'completed', '{}', '2024-01-03', '2024-01-03', NULL)`,
    );
  }
  await db.batch(statements.map((sql) => ({ sql, args: [] })), 'write');
  return { db, dir };
}

function closeLegacyDatabase(fixture: Awaited<ReturnType<typeof createLegacyDatabase>>) {
  fixture.db.close();
  try { fs.rmSync(fixture.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* locked: leave it */ }
}

describe('migrations contract', () => {
  it('applies each migration once, in order, and is idempotent', async () => {
    const db = createDb({ url: ':memory:' });
    expect(await migrate(db, [m1, m2])).toEqual(['001-users', '002-add-email']);
    expect(await migrate(db, [m1, m2])).toEqual([]);
    expect((await db.execute('SELECT id FROM schema_migrations ORDER BY id')).rows.map((r) => r.id)).toEqual(['001-users', '002-add-email']);
    await db.execute("INSERT INTO users (name, email) VALUES ('a', 'a@x')");
  });

  it('runs only the new ones when migrations are added later', async () => {
    const db = createDb({ url: ':memory:' });
    await migrate(db, [m1]);
    expect(await migrate(db, [m1, m2])).toEqual(['002-add-email']);
  });

  it('refuses a migration that was edited after it was applied', async () => {
    const db = createDb({ url: ':memory:' });
    await migrate(db, [m1]);
    await expect(migrate(db, [{ ...m1, sql: m1.sql + '; CREATE TABLE sneaky (a TEXT)' }])).rejects.toThrow(/changed after it was applied/);
  });

  it('refuses duplicate or malformed ids before touching the database', async () => {
    const db = createDb({ url: ':memory:' });
    await expect(migrate(db, [m1, m1])).rejects.toThrow(/duplicate migration id/);
    await expect(migrate(db, [{ id: 'bad id!', sql: 'SELECT 1' }])).rejects.toThrow(/bad migration id/);
    await expect(db.execute('SELECT * FROM schema_migrations')).rejects.toThrow();
  });

  it('a failing migration leaves nothing behind (no partial table, no record) and the next run retries it', async () => {
    const db = createDb({ url: ':memory:' });
    const bad = { id: '001-bad', sql: 'CREATE TABLE ok_table (a TEXT); CREATE TABLE ok_table (a TEXT)' };
    await expect(migrate(db, [bad])).rejects.toThrow();
    expect((await db.execute("SELECT name FROM sqlite_master WHERE name = 'ok_table'")).rows).toEqual([]);
    expect((await db.execute('SELECT id FROM schema_migrations')).rows).toEqual([]);
    expect(await migrate(db, [{ id: '001-bad', sql: 'CREATE TABLE ok_table (a TEXT)' }])).toEqual(['001-bad']);
  });

  it('adopts the known legacy schema while preserving user, resume, and legacy-only data', async () => {
    const fixture = await createLegacyDatabase();
    const { db } = fixture;
    try {
      expect((await db.execute('SELECT id FROM users')).rows).toHaveLength(1);
      await migrate(db, migrations);

      expect((await db.execute('SELECT * FROM users')).rows[0]).toMatchObject({
        id: 'user-1',
        email: 'test@example.invalid',
        password_hash: 'hash',
        target_role: 'Engineer',
      });
      expect((await db.execute(
        'SELECT id, filename, mime_type, size_bytes, storage_path, extracted_text, created_at, updated_at, delete_requested_at FROM resumes',
      )).rows[0]).toMatchObject({
        id: 'resume-1',
        filename: 'resume.pdf',
        mime_type: 'application/pdf',
        size_bytes: 123,
        storage_path: 'resume-key',
        extracted_text: 'resume text',
        created_at: '2024-01-02',
        updated_at: '2024-01-02',
        delete_requested_at: null,
      });
      expect((await db.execute('SELECT token FROM sessions WHERE id = ?', ['legacy-session'])).rows[0].token).toBe('session-value');
      expect((await db.execute('SELECT activity FROM user_activity WHERE id = ?', ['activity-1'])).rows[0].activity).toBe('login');
      expect((await db.execute('SELECT settings FROM interview_configurations WHERE id = ?', ['config-1'])).rows[0].settings).toBe('legacy-config');
      expect((await db.execute('SELECT settings FROM interview_settings WHERE id = ?', ['settings-1'])).rows[0].settings).toBe('legacy-settings');
      expect((await db.execute('SELECT session_version FROM users WHERE id = ?', ['user-1'])).rows[0].session_version).toBe(0);
      expect(await migrate(db, migrations)).toEqual([]);
    } finally {
      closeLegacyDatabase(fixture);
    }
  });

  it('refuses to adopt legacy interview data it cannot map without changing it', async () => {
    const fixture = await createLegacyDatabase(true);
    const { db } = fixture;
    try {
      await expect(migrate(db, migrations)).rejects.toThrow(/cannot be safely mapped: interview_sessions/);

      expect((await db.execute('SELECT id FROM interview_sessions')).rows).toHaveLength(1);
      expect((await db.execute('SELECT id FROM resumes')).rows).toHaveLength(1);
      expect((await db.execute("SELECT name FROM sqlite_master WHERE name = 'resumes_legacy'")).rows).toHaveLength(0);
      expect((await db.execute("SELECT name FROM sqlite_master WHERE name = 'schema_migrations'")).rows).toHaveLength(0);
    } finally {
      closeLegacyDatabase(fixture);
    }
  });
});
