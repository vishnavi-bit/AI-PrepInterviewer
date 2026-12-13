import type { Db } from '../db/client';
import { newId, now, one, run } from '../lib/db';
import { AiUnavailableError } from './ai';

const LOCK_TTL_MS = 45000;
const FAILURE_TTL_MS = 60000;
const WAIT_INTERVAL_MS = 250;
const WAIT_TIMEOUT_MS = 45000;

interface AnalysisRunRow {
  owner_token: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  http_status: number | null;
  retry_after_ms: number | null;
  quota_exhausted: number | null;
  expires_at: string;
}

function expiresAt(milliseconds: number): string {
  return new Date(Date.now() + milliseconds).toISOString();
}

function unavailableFromRun(row: AnalysisRunRow): AiUnavailableError {
  const retryAfterMs = row.retry_after_ms === null ? undefined : Number(row.retry_after_ms);
  return new AiUnavailableError(row.error_message || 'The AI service is temporarily unavailable. Please try again shortly.', {
    code: row.error_code || 'gemini_http_failure',
    model: 'gemini-3.6-flash',
    httpStatus: row.http_status === null ? undefined : Number(row.http_status),
    retryAfterMs,
    quotaExhausted: Number(row.quota_exhausted) === 1,
  });
}

async function waitForResult<T>(
  database: Db,
  userId: string,
  loadResult: () => Promise<T | null>,
): Promise<T | null> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await loadResult();
    if (result) return result;

    const runRow = await one(database, 'SELECT * FROM resume_analysis_runs WHERE user_id = ?', [userId]) as AnalysisRunRow | undefined;
    if (runRow?.status === 'failed') throw unavailableFromRun(runRow);
    if (!runRow) return null;
    await new Promise((resolve) => setTimeout(resolve, WAIT_INTERVAL_MS));
  }
  return null;
}

export async function withResumeAnalysisLock<T>(
  database: Db,
  userId: string,
  operation: () => Promise<T>,
  loadResult: () => Promise<T | null>,
  provider: { mode: string; model: string },
): Promise<T> {
  await run(database, 'DELETE FROM resume_analysis_runs WHERE expires_at <= ?', [now()]);

  const existing = await one(database, 'SELECT * FROM resume_analysis_runs WHERE user_id = ?', [userId]) as AnalysisRunRow | undefined;
  if (existing?.status === 'failed') {
    const providerMismatch = existing.error_code?.startsWith('gemini_') && provider.mode !== 'gemini'
      || existing.error_code?.startsWith('ollama_') && provider.mode !== 'ollama';
    if (providerMismatch) {
      await run(database, 'DELETE FROM resume_analysis_runs WHERE user_id = ?', [userId]);
    } else {
      throw unavailableFromRun(existing);
    }
  }

  const ownerToken = newId();
  const claimed = await run(database, `
    INSERT OR IGNORE INTO resume_analysis_runs (
      user_id, owner_token, status, started_at, expires_at
    ) VALUES (?, ?, 'running', ?, ?)
  `, [userId, ownerToken, now(), expiresAt(LOCK_TTL_MS)]);

  if (claimed === 0) {
    const result = await waitForResult(database, userId, loadResult);
    if (result) return result;
    return withResumeAnalysisLock(database, userId, operation, loadResult, provider);
  }

  try {
    const result = await operation();
    await run(database, 'UPDATE resume_analysis_runs SET status = ?, completed_at = ? WHERE user_id = ? AND owner_token = ?', [
      'succeeded',
      now(),
      userId,
      ownerToken,
    ]);
    await run(database, 'DELETE FROM resume_analysis_runs WHERE user_id = ? AND owner_token = ?', [userId, ownerToken]);
    return result;
  } catch (error) {
    const diagnostic = error instanceof AiUnavailableError ? error.diagnostic : undefined;
    const retryAfterMs = diagnostic?.retryAfterMs ?? FAILURE_TTL_MS;
    await run(database, `
      UPDATE resume_analysis_runs
      SET status = 'failed', error_code = ?, error_message = ?, http_status = ?, retry_after_ms = ?,
          quota_exhausted = ?, expires_at = ?
      WHERE user_id = ? AND owner_token = ?
    `, [
      diagnostic?.code ?? 'gemini_http_failure',
      error instanceof AiUnavailableError ? error.message : 'The AI service is temporarily unavailable. Please try again shortly.',
      diagnostic?.httpStatus ?? null,
      retryAfterMs,
      diagnostic?.quotaExhausted ? 1 : 0,
      expiresAt(retryAfterMs),
      userId,
      ownerToken,
    ]);
    throw error;
  }
}
