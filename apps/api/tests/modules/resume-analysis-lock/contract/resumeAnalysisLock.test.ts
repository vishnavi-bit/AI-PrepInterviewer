/** @jest-environment node */
import { createClient } from '@libsql/client';
import { AiUnavailableError } from '../../../../src/services/ai';
import { withResumeAnalysisLock } from '../../../../src/services/resumeAnalysisLock';

describe('resume analysis database lock', () => {
  const db = createClient({ url: 'file::memory:' });

  beforeAll(async () => {
    await db.execute(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY
      )
    `);
    await db.execute(`
      CREATE TABLE resume_analysis_runs (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        owner_token TEXT NOT NULL,
        status TEXT NOT NULL,
        error_code TEXT,
        error_message TEXT,
        http_status INTEGER,
        retry_after_ms INTEGER,
        quota_exhausted INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        expires_at TEXT NOT NULL
      )
    `);
  });

  beforeEach(async () => {
    await db.execute('DELETE FROM resume_analysis_runs');
    await db.execute('DELETE FROM users');
    await db.execute({ sql: 'INSERT INTO users (id) VALUES (?)', args: ['user-1'] });
  });

  afterAll(() => {
    db.close();
  });

  it('shares one analysis across concurrent database clients', async () => {
    let finish!: (value: string) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const result = new Promise<string>((resolve) => { finish = resolve; });
    let saved: string | null = null;
    const ownerOperation = jest.fn(async () => {
      markStarted();
      const value = await result;
      saved = value;
      return value;
    });
    const duplicateOperation = jest.fn(async () => 'duplicate');

    const first = withResumeAnalysisLock(db, 'user-1', ownerOperation, async () => saved, { mode: 'ollama', model: 'llama3.2:3b' });
    await started;
    const second = withResumeAnalysisLock(db, 'user-1', duplicateOperation, async () => saved, { mode: 'ollama', model: 'llama3.2:3b' });
    finish('analysis');

    await expect(Promise.all([first, second])).resolves.toEqual(['analysis', 'analysis']);
    expect(ownerOperation).toHaveBeenCalledTimes(1);
    expect(duplicateOperation).not.toHaveBeenCalled();
  });

  it('returns the recorded quota failure without starting another Gemini request', async () => {
    const ownerOperation = jest.fn(async () => {
      throw new AiUnavailableError('The Gemini daily quota is exhausted.', {
        code: 'gemini_quota_exhausted',
        model: 'gemini-3.6-flash',
        httpStatus: 429,
        retryAfterMs: 1000,
        quotaExhausted: true,
      });
    });
    await expect(withResumeAnalysisLock(db, 'user-1', ownerOperation, async () => null, { mode: 'ollama', model: 'llama3.2:3b' })).rejects.toMatchObject({
      diagnostic: { quotaExhausted: true },
    });

    const duplicateOperation = jest.fn(async () => 'unexpected');
    await expect(withResumeAnalysisLock(db, 'user-1', duplicateOperation, async () => null, { mode: 'gemini', model: 'gemini-3.6-flash' })).rejects.toMatchObject({
      diagnostic: { quotaExhausted: true },
    });
    expect(ownerOperation).toHaveBeenCalledTimes(1);
    expect(duplicateOperation).not.toHaveBeenCalled();
  });

  it('clears a stale provider failure when the configured provider changes', async () => {
    await db.execute({
      sql: `
        INSERT INTO resume_analysis_runs (
          user_id, owner_token, status, error_code, error_message, http_status,
          retry_after_ms, quota_exhausted, started_at, expires_at
        ) VALUES (?, ?, 'failed', 'gemini_quota_exhausted', 'Gemini quota exhausted', 429, ?, 1, ?, ?)
      `,
      args: ['user-1', 'old-owner', 3600000, new Date().toISOString(), new Date(Date.now() + 3600000).toISOString()],
    });
    const operation = jest.fn(async () => 'ollama-result');

    await expect(withResumeAnalysisLock(
      db,
      'user-1',
      operation,
      async () => null,
      { mode: 'ollama', model: 'llama3.2:3b' },
    )).resolves.toBe('ollama-result');
    expect(operation).toHaveBeenCalledTimes(1);
  });
});
