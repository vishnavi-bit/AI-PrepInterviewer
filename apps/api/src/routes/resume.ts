// Resume upload, view, replace and delete; then the AI analysis and the candidate's corrections.
import express, { Router } from 'express';
import { z } from 'zod';
import { badRequest, notFound, serviceUnavailable, tooManyRequests } from '../lib/errors';
import { db, newId, now, one, run, parseJson } from '../lib/db';
import { requireUser, userIdOf } from '../lib/session';
import { wrap, parseBody } from '../lib/http';
import { createSingleFlight } from '../lib/singleFlight';
import { deleteStoredFile, detectKind, extractText, MAX_RESUME_BYTES, MIME_FOR, safeFileName, storeFile } from '../services/resumeFile';
import { AiUnavailableError, getAi, type AiDiagnosticContext, type ResumeAnalysis } from '../services/ai';
import { withResumeAnalysisLock } from '../services/resumeAnalysisLock';

const ACCEPTED = ['application/pdf', 'application/x-pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream'];
const rawUpload = express.raw({ type: ACCEPTED, limit: MAX_RESUME_BYTES });
const resumeAnalysisInFlight = createSingleFlight<string, Awaited<ReturnType<typeof loadAnalysis>>>();

const listOf = (max: number, itemMax: number) => z.array(z.string().trim().max(itemMax)).max(max);
const analysisSchema = z.object({
  skills: listOf(40, 80),
  technologies: listOf(40, 80),
  education: listOf(10, 300),
  projects: z.array(z.object({ name: z.string().trim().max(120), description: z.string().trim().max(400) })).max(10),
  experience: listOf(12, 400),
  certifications: listOf(12, 200),
});

async function loadResume(database: Parameters<typeof one>[0], userId: string) {
  return one(database, 'SELECT * FROM resumes WHERE user_id = ?', [userId]);
}

export async function loadAnalysis(database: Parameters<typeof one>[0], userId: string) {
  const row = await one(database, 'SELECT * FROM resume_analyses WHERE user_id = ?', [userId]);
  if (!row) return null;
  return { analysis: parseJson<ResumeAnalysis>(row.analysis_json, emptyAnalysis()), confirmed: Number(row.confirmed) === 1, updatedAt: String(row.updated_at) };
}

export const emptyAnalysis = (): ResumeAnalysis => ({ skills: [], technologies: [], education: [], projects: [], experience: [], certifications: [] });

const resumeOut = (row: Record<string, unknown>) => ({
  filename: String(row.filename),
  mimeType: String(row.mime_type),
  sizeBytes: Number(row.size_bytes),
  uploadedAt: String(row.created_at),
  updatedAt: String(row.updated_at),
  extractedText: String(row.extracted_text),
});

function logAnalysisDiagnostic(
  req: express.Request,
  stage: string,
  outcome: 'started' | 'completed' | 'failed',
  fields: Record<string, string | number | boolean> = {},
): void {
  const { traceId, projectId } = analysisDiagnosticContext(req);
  console.log(JSON.stringify({
    severity: outcome === 'failed' ? 'ERROR' : 'INFO',
    message: 'resume_analysis_diagnostic',
    stage,
    outcome,
    ...(traceId ? { traceId } : {}),
    ...(traceId && projectId ? { 'logging.googleapis.com/trace': `projects/${projectId}/traces/${traceId}` } : {}),
    ...fields,
  }));
}

function analysisDiagnosticContext(req: express.Request): AiDiagnosticContext {
  const rawTraceId = req.get('x-cloud-trace-context')?.split('/')[0];
  const traceId = rawTraceId && /^[a-f0-9]{32}$/i.test(rawTraceId) ? rawTraceId : undefined;
  const projectId = process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT;
  return { traceId, projectId };
}

function safeDecodeHeader(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function mountResume(router: Router): void {
  router.get('/api/resume', requireUser, wrap(async (req, res) => {
    const row = await loadResume(db(req), userIdOf(req));
    if (!row) throw notFound('You have not uploaded a resume yet.');
    res.json(resumeOut(row));
  }));

  // Upload or replace. The body is the raw file; the server checks the content, not the name or the sent type.
  router.put('/api/resume', requireUser, rawUpload, wrap(async (req, res) => {
    const rawBody = (req as express.Request & { rawBody?: unknown }).rawBody;
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.isBuffer(rawBody) ? rawBody : undefined;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw badRequest('Choose a PDF or DOCX file to upload.');
    if (buffer.length > MAX_RESUME_BYTES) throw badRequest('The file is larger than 5 MB. Upload a smaller resume.');
    const kind = detectKind(buffer);
    const text = await extractText(buffer, kind);
    const userId = userIdOf(req);
    const database = db(req);
    const previous = await loadResume(database, userId);
    const storagePath = await storeFile(userId, buffer, kind);
    const filename = safeFileName(safeDecodeHeader(String(req.get('x-filename') ?? 'resume')));
    const stamp = now();
    if (previous) {
      await run(database, 'UPDATE resumes SET filename = ?, mime_type = ?, size_bytes = ?, storage_path = ?, extracted_text = ?, updated_at = ? WHERE user_id = ?', [filename, MIME_FOR[kind], buffer.length, storagePath, text, stamp, userId]);
      await deleteStoredFile(String(previous.storage_path));
      // Analysis and roles were built from the old resume, so they are reset.
      await run(database, 'DELETE FROM resume_analyses WHERE user_id = ?', [userId]);
      await run(database, 'DELETE FROM role_recommendations WHERE user_id = ?', [userId]);
      await run(database, 'DELETE FROM resume_analysis_runs WHERE user_id = ? AND quota_exhausted = 0', [userId]);
    } else {
      await run(database, 'INSERT INTO resumes (id, user_id, filename, mime_type, size_bytes, storage_path, extracted_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [newId(), userId, filename, MIME_FOR[kind], buffer.length, storagePath, text, stamp, stamp]);
    }
    res.status(previous ? 200 : 201).json(resumeOut((await loadResume(database, userId))!));
  }));

  router.delete('/api/resume', requireUser, wrap(async (req, res) => {
    const userId = userIdOf(req);
    const database = db(req);
    const row = await loadResume(database, userId);
    if (!row) throw notFound('You have not uploaded a resume yet.');
    await deleteStoredFile(String(row.storage_path));
    await run(database, 'DELETE FROM resume_analyses WHERE user_id = ?', [userId]);
    await run(database, 'DELETE FROM role_recommendations WHERE user_id = ?', [userId]);
    await run(database, 'DELETE FROM resume_analysis_runs WHERE user_id = ? AND quota_exhausted = 0', [userId]);
    await run(database, 'DELETE FROM resumes WHERE user_id = ?', [userId]);
    res.status(204).end();
  }));

  router.get('/api/resume/analysis', requireUser, wrap(async (req, res) => {
    res.json({ analysis: await loadAnalysis(db(req), userIdOf(req)) });
  }));

  router.post('/api/resume/analysis', requireUser, wrap(async (req, res) => {
    let stage = 'request_authenticated';
    logAnalysisDiagnostic(req, stage, 'completed');
    try {
      const userId = userIdOf(req);
      const database = db(req);
      const existingAnalysis = await loadAnalysis(database, userId);
      if (existingAnalysis) {
        logAnalysisDiagnostic(req, 'ai_analysis', 'completed', { cached: true });
        res.json({ analysis: existingAnalysis });
        return;
      }
      const ai = getAi();
      const analysisPromise = resumeAnalysisInFlight(userId, () => withResumeAnalysisLock(
        database,
        userId,
        async () => {
          stage = 'resume_database_lookup';
          logAnalysisDiagnostic(req, stage, 'started');
          const resume = await loadResume(database, userId);
          if (!resume) throw badRequest('Upload a resume before running the analysis.');
          const resumeText = String(resume.extracted_text);
          logAnalysisDiagnostic(req, stage, 'completed', {
            extractedTextPresent: resumeText.length > 0,
            extractedTextLength: resumeText.length,
            storedFilePresent: Boolean(resume.storage_path),
            mimeType: String(resume.mime_type),
            sizeBytes: Number(resume.size_bytes),
          });

          stage = 'ai_analysis';
          logAnalysisDiagnostic(req, stage, 'started', {
            aiMode: ai.mode,
            model: ai.modelName,
          });
          const aiStartedAt = Date.now();
          const analysis = await ai.analyzeResume(resumeText, analysisDiagnosticContext(req));
          logAnalysisDiagnostic(req, stage, 'completed', {
            durationMs: Date.now() - aiStartedAt,
            skillsCount: analysis.skills.length,
            technologiesCount: analysis.technologies.length,
            educationCount: analysis.education.length,
            projectsCount: analysis.projects.length,
            experienceCount: analysis.experience.length,
            certificationsCount: analysis.certifications.length,
          });

          const stamp = now();
          const json = JSON.stringify(analysis);
          stage = 'analysis_database_upsert';
          logAnalysisDiagnostic(req, stage, 'started');
          if (await one(database, 'SELECT id FROM resume_analyses WHERE user_id = ?', [userId])) {
            await run(database, 'UPDATE resume_analyses SET analysis_json = ?, confirmed = 0, updated_at = ? WHERE user_id = ?', [json, stamp, userId]);
            logAnalysisDiagnostic(req, stage, 'completed', { operation: 'update' });
          } else {
            await run(database, 'INSERT INTO resume_analyses (id, user_id, analysis_json, confirmed, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)', [newId(), userId, json, stamp, stamp]);
            logAnalysisDiagnostic(req, stage, 'completed', { operation: 'insert' });
          }

          stage = 'analysis_database_readback';
          logAnalysisDiagnostic(req, stage, 'started');
          const savedAnalysis = await loadAnalysis(database, userId);
          logAnalysisDiagnostic(req, stage, 'completed', { analysisPresent: savedAnalysis !== null });
          return savedAnalysis;
        },
        () => loadAnalysis(database, userId),
        { mode: ai.mode, model: ai.modelName },
      ));
      res.json({ analysis: await analysisPromise });
    } catch (error) {
      logAnalysisDiagnostic(req, stage, 'failed', {
        errorName: error instanceof Error ? error.constructor.name : typeof error,
        ...(error instanceof AiUnavailableError && error.diagnostic
          ? {
              failureCode: error.diagnostic.code,
              model: error.diagnostic.model,
              ...(error.diagnostic.httpStatus ? { providerHttpStatus: error.diagnostic.httpStatus } : {}),
            }
          : {}),
      });
      if (error instanceof AiUnavailableError) {
        if (error.diagnostic?.quotaExhausted) {
          throw tooManyRequests('The Gemini daily quota is exhausted. Please try again after the quota resets.');
        }
        if (error.diagnostic?.httpStatus === 429) {
          throw tooManyRequests('The AI service is busy. Please try again shortly.');
        }
        if (error.diagnostic?.code === 'ollama_connection_failure') {
          throw serviceUnavailable('The local AI service is unavailable. Check that Ollama is running and try again.');
        }
        throw serviceUnavailable('The AI service is temporarily unavailable. Please try again shortly.');
      }
      throw error;
    }
  }));

  // The candidate reviews and corrects the extracted information. Confirmed data is what roles and interviews use.
  router.put('/api/resume/analysis/corrections', requireUser, wrap(async (req, res) => {
    const userId = userIdOf(req);
    const database = db(req);
    const corrected = parseBody(analysisSchema, req.body);
    if (!(await one(database, 'SELECT id FROM resume_analyses WHERE user_id = ?', [userId]))) {
      throw badRequest('Run the resume analysis before confirming it.');
    }
    await run(database, 'UPDATE resume_analyses SET analysis_json = ?, confirmed = 1, updated_at = ? WHERE user_id = ?', [JSON.stringify(corrected), now(), userId]);
    await run(database, 'DELETE FROM role_recommendations WHERE user_id = ?', [userId]);
    res.json({ analysis: await loadAnalysis(database, userId) });
  }));

}
