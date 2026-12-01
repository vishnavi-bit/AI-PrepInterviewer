// Forward-only migrations. Each migration runs once, in order, in a transaction; its checksum is recorded, and a migration
// that was applied and has since been edited is an error (write a new migration instead).
import crypto from 'crypto';
import { Db } from './client';

export interface Migration { id: string; sql: string }

const checksum = (sql: string) => crypto.createHash('sha256').update(sql).digest('hex').slice(0, 16);

const LEGACY_TABLES_TO_REPLACE = [
  'resume_analyses',
  'role_recommendations',
  'interview_answers',
  'interview_reports',
  'interview_sessions',
];

async function tableNames(db: Db): Promise<Set<string>> {
  const result = await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'");
  return new Set(result.rows.map((row) => String(row.name)));
}

async function columns(db: Db, table: string): Promise<Set<string>> {
  const result = await db.execute(`PRAGMA table_info("${table}")`);
  return new Set(result.rows.map((row) => String(row.name)));
}

async function rowCount(db: Db, table: string): Promise<number> {
  const result = await db.execute(`SELECT COUNT(*) AS count FROM "${table}"`);
  return Number(result.rows[0].count);
}

async function adoptLegacySchema(db: Db, migration: Migration): Promise<void> {
  const tables = await tableNames(db);
  const legacyUsers = await columns(db, 'users');
  const legacyResumes = tables.has('resumes') ? await columns(db, 'resumes') : new Set<string>();
  const legacySessions = tables.has('interview_sessions') ? await columns(db, 'interview_sessions') : new Set<string>();
  const isLegacySchema =
    ['id', 'email', 'name', 'password_hash', 'target_role', 'avatar_path', 'created_at', 'updated_at'].every((name) => legacyUsers.has(name))
    && ['id', 'user_id', 'original_filename', 'content_type', 'size_bytes', 'storage_key', 'extracted_text', 'uploaded_at', 'delete_requested_at'].every((name) => legacyResumes.has(name))
    && legacySessions.has('plan')
    && legacySessions.has('deadline_at');

  if (!isLegacySchema) {
    throw new Error('Existing database tables have no migration history and do not match the supported legacy schema. No data was changed.');
  }
  if (tables.has('resumes_legacy')) {
    throw new Error('A resumes_legacy table already exists. Refusing schema adoption to avoid overwriting data.');
  }

  const duplicateEmails = await db.execute(
    'SELECT COUNT(*) AS count FROM (SELECT email FROM users GROUP BY email HAVING COUNT(*) > 1)',
  );
  if (Number(duplicateEmails.rows[0].count) > 0) {
    throw new Error('Cannot adopt the legacy schema because duplicate user emails exist. No data was changed.');
  }
  const duplicateResumes = await db.execute(
    'SELECT COUNT(*) AS count FROM (SELECT user_id FROM resumes GROUP BY user_id HAVING COUNT(*) > 1)',
  );
  if (Number(duplicateResumes.rows[0].count) > 0) {
    throw new Error('Cannot adopt the legacy schema because users have multiple resumes. No data was changed.');
  }

  const populatedLegacyTables: string[] = [];
  for (const table of LEGACY_TABLES_TO_REPLACE) {
    if (tables.has(table) && await rowCount(db, table) > 0) populatedLegacyTables.push(table);
  }
  if (populatedLegacyTables.length > 0) {
    throw new Error(
      `Cannot adopt the legacy schema because these tables contain data that cannot be safely mapped: ${populatedLegacyTables.join(', ')}. No data was changed.`,
    );
  }

  const unexpectedResumeReferences: string[] = [];
  for (const table of tables) {
    const foreignKeys = await db.execute(`PRAGMA foreign_key_list("${table}")`);
    if (foreignKeys.rows.some((row) => String(row.table) === 'resumes' && !LEGACY_TABLES_TO_REPLACE.includes(table))) {
      unexpectedResumeReferences.push(table);
    }
  }
  if (unexpectedResumeReferences.length > 0) {
    throw new Error(
      `Cannot adopt the legacy schema because additional tables reference resumes: ${unexpectedResumeReferences.join(', ')}. No data was changed.`,
    );
  }

  const transaction = await db.transaction('write');
  let committed = false;
  try {
    await transaction.execute(
      'CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)',
    );
    const appliedCore = await transaction.execute({ sql: 'SELECT id FROM schema_migrations WHERE id = ?', args: [migration.id] });
    if (appliedCore.rows.length > 0) {
      await transaction.commit();
      return;
    }
    const existingHistory = await transaction.execute('SELECT id FROM schema_migrations LIMIT 1');
    if (existingHistory.rows.length > 0) {
      throw new Error('Existing migration history is incomplete for the legacy schema. No schema changes were applied.');
    }

    for (const table of LEGACY_TABLES_TO_REPLACE) {
      await transaction.execute(`DROP TABLE IF EXISTS "${table}"`);
    }
    await transaction.execute('ALTER TABLE resumes RENAME TO resumes_legacy');

    const statements = migration.sql.split(';').map((statement) => statement.trim()).filter(Boolean);
    for (const statement of statements) {
      if (/^CREATE TABLE users\s*\(/i.test(statement)) continue;
      await transaction.execute(statement);
    }

    await transaction.execute('CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(email)');
    await transaction.execute('ALTER TABLE resumes ADD COLUMN delete_requested_at TEXT');
    await transaction.execute(`
      INSERT INTO resumes (
        id, user_id, filename, mime_type, size_bytes, storage_path, extracted_text,
        created_at, updated_at, delete_requested_at
      )
      SELECT
        id, user_id, original_filename, content_type, size_bytes, storage_key, extracted_text,
        uploaded_at, uploaded_at, delete_requested_at
      FROM resumes_legacy
    `);
    await transaction.execute('DROP TABLE resumes_legacy');
    await transaction.execute({
      sql: 'INSERT INTO schema_migrations (id, checksum, applied_at) VALUES (?, ?, ?)',
      args: [migration.id, checksum(migration.sql), new Date().toISOString()],
    });
    await transaction.commit();
    committed = true;
  } catch (error) {
    if (!committed) await transaction.rollback();
    throw error;
  }
}

export async function migrate(db: Db, migrations: Migration[]): Promise<string[]> {
  const seen = new Set<string>();
  for (const m of migrations) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(m.id)) throw new Error(`bad migration id "${m.id}"`);
    if (seen.has(m.id)) throw new Error(`duplicate migration id "${m.id}"`);
    seen.add(m.id);
  }

  const coreMigration = migrations.find((migration) => migration.id === '001-core');
  const existingTables = await tableNames(db);
  if (coreMigration && existingTables.has('users')) {
    const hasHistoryTable = existingTables.has('schema_migrations');
    const history = hasHistoryTable
      ? await db.execute('SELECT id FROM schema_migrations WHERE id = ?', [coreMigration.id])
      : { rows: [] };
    if (history.rows.length === 0) await adoptLegacySchema(db, coreMigration);
  }

  await db.execute('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)');
  const done = new Map((await db.execute('SELECT id, checksum FROM schema_migrations')).rows.map((r) => [String(r.id), String(r.checksum)]));
  const applied: string[] = [];
  for (const m of migrations) {
    const sum = checksum(m.sql);
    if (done.has(m.id)) {
      if (done.get(m.id) !== sum) throw new Error(`migration "${m.id}" was changed after it was applied: add a new migration instead`);
      continue;
    }
    const statements = m.sql.split(';').map((s) => s.trim()).filter(Boolean);
    await db.batch(
      [...statements.map((sql) => ({ sql, args: [] as any[] })), { sql: 'INSERT INTO schema_migrations (id, checksum, applied_at) VALUES (?, ?, ?)', args: [m.id, sum, new Date().toISOString()] }],
      'write'
    );
    applied.push(m.id);
  }
  return applied;
}
