/** @jest-environment node */
import {
  AiUnavailableError,
  getAi,
  OllamaAiService,
  setAiForTests,
} from '../../../../src/services/ai';

const analysis = {
  skills: ['Python'],
  technologies: ['Python', 'FastAPI'],
  education: ['B.Tech Computer Science'],
  projects: [{ name: 'Interview Assistant', description: 'Built a resume analysis app.' }],
  experience: ['Software Intern'],
  certifications: ['AWS Cloud Practitioner'],
};

function ollamaResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Ollama AI provider', () => {
  const originalEnv = {
    AI_PROVIDER: process.env.AI_PROVIDER,
    OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
    OLLAMA_MODEL: process.env.OLLAMA_MODEL,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    NODE_ENV: process.env.NODE_ENV,
    K_SERVICE: process.env.K_SERVICE,
  };

  beforeEach(() => {
    setAiForTests(undefined);
    jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(() => {
    setAiForTests(undefined);
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('requests structured resume analysis from llama3.2:3b and validates it', async () => {
    const fetchMock = jest.fn(async (_url: string | URL, _init?: RequestInit) => (
      ollamaResponse({ response: JSON.stringify(analysis), done: true })
    ));
    const service = new OllamaAiService('http://localhost:11434', 'llama3.2:3b', {
      fetch: fetchMock as typeof fetch,
    });

    await expect(service.analyzeResume('Python FastAPI resume')).resolves.toEqual(analysis);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:11434/api/generate');
    const request = JSON.parse(String(init?.body));
    expect(request).toMatchObject({
      model: 'llama3.2:3b',
      stream: false,
      format: 'json',
      keep_alive: '30m',
      options: { temperature: 0.2 },
    });
    expect(request.prompt).toContain('Python FastAPI resume');
  });

  it('rejects malformed output with the existing resume schema', async () => {
    const service = new OllamaAiService('http://localhost:11434', 'llama3.2:3b', {
      fetch: jest.fn(async () => ollamaResponse({
        response: JSON.stringify({ skills: ['Python'], technologies: 'Python' }),
        done: true,
      })) as typeof fetch,
    });

    await expect(service.analyzeResume('private resume text')).rejects.toMatchObject({
      diagnostic: { code: 'ollama_schema_mismatch', model: 'llama3.2:3b' },
    });
  });

  it('reports Ollama connection failures without exposing the resume', async () => {
    const service = new OllamaAiService('http://localhost:11434', 'llama3.2:3b', {
      fetch: jest.fn(async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });

    await expect(service.analyzeResume('private resume text')).rejects.toEqual(expect.objectContaining({
      message: 'The local AI service is unavailable. Check that Ollama is running and try again.',
      diagnostic: { code: 'ollama_connection_failure', model: 'llama3.2:3b' },
    }));
  });

  it('selects Ollama explicitly and preserves Gemini selection', () => {
    process.env.AI_PROVIDER = 'ollama';
    process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
    process.env.OLLAMA_MODEL = 'llama3.2:3b';
    process.env.NODE_ENV = 'test';
    delete process.env.K_SERVICE;
    expect(getAi()).toMatchObject({ mode: 'ollama', modelName: 'llama3.2:3b' });

    setAiForTests(undefined);
    process.env.AI_PROVIDER = 'gemini';
    process.env.GEMINI_API_KEY = 'test-key';
    process.env.GEMINI_MODEL = 'gemini-3.6-flash';
    expect(getAi()).toMatchObject({ mode: 'gemini', modelName: 'gemini-3.6-flash' });
  });

  it('rejects Ollama in production instead of calling localhost', () => {
    process.env.AI_PROVIDER = 'ollama';
    process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
    process.env.NODE_ENV = 'production';
    delete process.env.K_SERVICE;
    expect(() => getAi()).toThrow(/only supported for local development/);
  });

  it('does not silently fall back to mock when Gemini is required in production', () => {
    process.env.AI_PROVIDER = 'gemini';
    process.env.NODE_ENV = 'production';
    delete process.env.K_SERVICE;
    delete process.env.GEMINI_API_KEY;
    expect(() => getAi()).toThrow(/GEMINI_API_KEY is required/);
  });
});
