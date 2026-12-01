import type { CodingLanguage, CodingRunResult, CodingTestCase } from './ai';

const LANGUAGE_IDS: Record<CodingLanguage, number> = {
  C: 50,
  'C++': 54,
  Java: 62,
  Python: 71,
  'Web Development (HTML, CSS, JavaScript)': 63,
};

const DEFAULT_JUDGE0_URL = 'https://ce.judge0.com';
const MAX_SOURCE_CHARS = 30_000;
const MAX_TEST_CASES = 8;
const SUBMISSION_TIMEOUT_MS = 15_000;

interface JudgeSubmission {
  status?: { id?: number; description?: string };
  stdout?: string | null;
  stderr?: string | null;
  compile_output?: string | null;
  message?: string | null;
  time?: string | null;
  memory?: number | null;
}

export class CodeRunnerError extends Error {}

function judge0BaseUrl(): URL {
  const raw = process.env.JUDGE0_URL?.trim() || DEFAULT_JUDGE0_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CodeRunnerError('JUDGE0_URL must be a valid HTTPS URL.');
  }
  const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && localHost && url.protocol === 'http:')) {
    throw new CodeRunnerError('JUDGE0_URL must use HTTPS outside local development.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new CodeRunnerError('JUDGE0_URL must not contain credentials, a query, or a fragment.');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
}

function endpoint(path: string): URL {
  const url = judge0BaseUrl();
  const basePath = url.pathname.replace(/\/+$/, '');
  url.pathname = `${basePath}${path}`;
  return url;
}

function runnerHeaders(): Headers {
  const headers = new Headers({ 'content-type': 'application/json' });
  const key = process.env.JUDGE0_API_KEY?.trim();
  const rapidApiHost = process.env.JUDGE0_RAPIDAPI_HOST?.trim();
  if (key) {
    headers.set(rapidApiHost ? 'x-rapidapi-key' : 'x-auth-token', key);
  }
  if (rapidApiHost) headers.set('x-rapidapi-host', rapidApiHost);
  return headers;
}

async function request(url: URL, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUBMISSION_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, headers: runnerHeaders(), signal: controller.signal });
    if (!response.ok) {
      console.error('Judge0 request failed.', { status: response.status });
      throw new CodeRunnerError('The coding runner is unavailable right now. Please try again shortly.');
    }
    return response;
  } catch (error) {
    if (error instanceof CodeRunnerError) throw error;
    console.error('Judge0 request could not be completed.', { name: error instanceof Error ? error.name : 'UnknownError' });
    throw new CodeRunnerError('The coding runner did not respond. Please try again shortly.');
  } finally {
    clearTimeout(timer);
  }
}

function encode(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

function decode(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  return Buffer.from(value, 'base64').toString('utf8');
}

function feedbackFor(submission: JudgeSubmission): string | null {
  const statusId = submission.status?.id;
  if (statusId === 3) return null;
  if (statusId === 4) {
    const output = decode(submission.stdout).trim().slice(0, 1200);
    return output ? `The output did not match this test case. Your output: ${output}` : 'The output did not match this test case.';
  }
  if (statusId === 5) return 'The solution exceeded the time limit.';
  if (statusId === 6) {
    return `Compilation failed: ${decode(submission.compile_output).slice(0, 1200) || 'Check the syntax for the selected language.'}`;
  }
  const detail = decode(submission.stderr || submission.message).trim().slice(0, 1200);
  return detail || submission.status?.description || 'The program did not complete successfully.';
}

async function submitAndWait(submission: object): Promise<JudgeSubmission> {
  const url = endpoint('/submissions');
  url.searchParams.set('base64_encoded', 'true');
  url.searchParams.set('wait', 'true');
  const response = await request(url, {
    method: 'POST',
    body: JSON.stringify(submission),
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new CodeRunnerError('The coding runner returned an invalid submission response.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new CodeRunnerError('The coding runner returned an invalid submission response.');
  }
  const result = body as JudgeSubmission;
  const statusId = result.status?.id;
  if (typeof statusId !== 'number' || statusId === 1 || statusId === 2) {
    throw new CodeRunnerError('The coding runner did not finish evaluating this test case.');
  }
  return result;
}

export async function runCodeAgainstTests(
  sourceCode: string,
  language: CodingLanguage,
  testCases: CodingTestCase[],
): Promise<CodingRunResult> {
  if (sourceCode.length === 0 || sourceCode.length > MAX_SOURCE_CHARS) {
    throw new CodeRunnerError(`Source code must be between 1 and ${MAX_SOURCE_CHARS} characters.`);
  }
  if (testCases.length < 1 || testCases.length > MAX_TEST_CASES) {
    throw new CodeRunnerError(`A coding challenge must have between 1 and ${MAX_TEST_CASES} test cases.`);
  }

  const submissions = testCases.map((test) => ({
    source_code: encode(sourceCode),
    language_id: LANGUAGE_IDS[language],
    stdin: encode(test.input),
    expected_output: encode(test.expectedOutput),
    cpu_time_limit: 2,
    wall_time_limit: 5,
    memory_limit: 128_000,
    max_file_size: 1_024,
    enable_network: false,
  }));
  const completed: JudgeSubmission[] = [];
  for (let offset = 0; offset < submissions.length; offset += 3) {
    const batch = await Promise.all(submissions.slice(offset, offset + 3).map(submitAndWait));
    completed.push(...batch);
  }

  const cases = completed.map((submission, index) => ({
    caseNumber: index + 1,
    passed: submission.status?.id === 3,
    status: submission.status?.description ?? 'Unknown',
    timeSeconds: submission.time ?? null,
    memoryKb: typeof submission.memory === 'number' ? submission.memory : null,
    feedback: feedbackFor(submission),
  }));
  const passed = cases.filter((test) => test.passed).length;
  return { passed, total: cases.length, score: Math.round((passed / cases.length) * 100), cases };
}
