// SQLite / libSQL (Turso) client. One call creates the client; `asExecutor` adapts it to the `execute(sql, args)` shape the
// tenant-scoped data access of the multi-tenant module expects.
import fs from 'fs';
import path from 'path';
import { createClient, Client } from '@libsql/client';

export type Db = Client;
export interface DbOptions { url?: string; authToken?: string }

function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production'
    || Boolean(process.env.K_SERVICE)
    || process.env.FUNCTIONS_EMULATOR === 'true';
}

function isRemoteDatabaseUrl(url: string): boolean {
  return /^(libsql:|https?:|wss?:)/.test(url);
}

export function createDb(options: DbOptions = {}): Db {
  const production = isProductionRuntime();
  const tursoUrl = process.env.TURSO_DATABASE_URL?.trim();
  let url: string;

  if (production) {
    if (!tursoUrl) {
      throw new Error('TURSO_DATABASE_URL is required in Firebase/production; local SQLite is disabled in this runtime.');
    }
    url = tursoUrl;
  } else {
    url = options.url?.trim() || tursoUrl || process.env.DATABASE_URL?.trim() || '';
    if (!url) {
      throw new Error('No database is configured. Set TURSO_DATABASE_URL or explicitly select local SQLite with DATABASE_URL=file:....');
    }
    if (!tursoUrl && !options.url && !url.startsWith('file:') && url !== ':memory:') {
      throw new Error('DATABASE_URL is reserved for explicit local SQLite use; configure remote databases with TURSO_DATABASE_URL.');
    }
  }

  if (tursoUrl && url === tursoUrl && !isRemoteDatabaseUrl(url)) {
    throw new Error('TURSO_DATABASE_URL must be a remote libSQL/Turso URL.');
  }
  if (production && !isRemoteDatabaseUrl(url)) {
    throw new Error('Firebase/production requires a remote Turso database; local SQLite is disabled.');
  }
  if (!/^(file:|libsql:|https?:|wss?:|:memory:)/.test(url)) throw new Error(`unsupported database URL "${url.slice(0, 40)}": use file:..., libsql://... or :memory:`);
  if (url.startsWith('file:') && !url.startsWith('file::memory:')) {
    const file = url.slice('file:'.length).split('?')[0];
    if (file) fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const tursoAuthToken = process.env.TURSO_AUTH_TOKEN?.trim();
  if (production && !tursoAuthToken) {
    throw new Error('TURSO_AUTH_TOKEN is required in Firebase/production; bind it from Firebase Secret Manager.');
  }
  const authToken = production
    ? tursoAuthToken
    : options.authToken ?? (tursoAuthToken || process.env.DATABASE_AUTH_TOKEN?.trim());
  if (isRemoteDatabaseUrl(url) && !authToken) {
    throw new Error('A database auth token is required for a remote database; configure TURSO_AUTH_TOKEN.');
  }
  return createClient({ url, authToken });
}

export interface Executor { execute(sql: string, args: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowsAffected: number }> }
export function asExecutor(db: Db): Executor {
  return {
    async execute(sql, args) {
      const r = await db.execute({ sql, args: args as any });
      return { rows: r.rows.map((row) => ({ ...row })) as Record<string, unknown>[], rowsAffected: r.rowsAffected };
    }
  };
}
