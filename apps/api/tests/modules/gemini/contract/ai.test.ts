/** @jest-environment node */
import { AiUnavailableError, GeminiAiService } from '../../../../src/services/ai';

const quotaError = (quotaId: string, retryDelay: string) => ({
  error: {
    code: 429,
    status: 'RESOURCE_EXHAUSTED',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: [{
          quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
          quotaId,
          quotaDimensions: { model: 'gemini-3.6-flash', location: 'global', accountId: 'private-account' },
          quotaValue: 20,
        }],
      },
      {
        '@type': 'type.googleapis.com/google.rpc.RetryInfo',
        retryDelay,
      },
    ],
  },
});

const successResponse = () => new Response(JSON.stringify({
  candidates: [{
    content: {
      parts: [{
        text: JSON.stringify({
          skills: ['Python'],
          technologies: ['Python'],
          education: [],
          projects: [],
          experience: [],
          certifications: [],
        }),
      }],
    },
  }],
}), { status: 200, headers: { 'content-type': 'application/json' } });

describe('Gemini diagnostics', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('logs the model, HTTP status and allow-listed Gemini error details', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(quotaError(
      'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
      '18873s',
    )), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    }));
    const consoleError = jest.spyOn(console, 'error').mockImplementation();
    const service = new GeminiAiService('test-api-key', 'gemini-3.6-flash');

    await expect(service.analyzeResume('private resume text')).rejects.toBeInstanceOf(AiUnavailableError);

    const diagnostic = JSON.parse(consoleError.mock.calls[0][0] as string);
    expect(diagnostic).toMatchObject({
      message: 'gemini_http_failure',
      model: 'gemini-3.6-flash',
      httpStatus: 429,
      geminiErrorCode: 429,
      geminiErrorStatus: 'RESOURCE_EXHAUSTED',
      geminiErrorDetailTypes: [
        'type.googleapis.com/google.rpc.QuotaFailure',
        'type.googleapis.com/google.rpc.RetryInfo',
      ],
      geminiRetryDelay: '18873s',
      geminiQuotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
      geminiQuotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
      geminiQuotaValue: 20,
      geminiQuotaDimensions: { model: 'gemini-3.6-flash', location: 'global' },
    });
    const logged = consoleError.mock.calls[0][0] as string;
    expect(logged).not.toContain('test-api-key');
    expect(logged).not.toContain('private resume text');
    expect(logged).not.toContain('private-account');
    expect(logged).not.toContain('Free tier quota exceeded.');
  });

  it('does not retry or make repeated requests after daily quota exhaustion', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(quotaError(
      'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
      '18873s',
    )), { status: 429, headers: { 'content-type': 'application/json' } }));
    const sleep = jest.fn(async () => undefined);
    let now = 1000;
    const service = new GeminiAiService('test-api-key', 'gemini-3.6-flash', {
      sleep,
      now: () => now,
    });

    const firstError = await service.analyzeResume('private resume text').catch((error: unknown) => error);
    expect(firstError).toBeInstanceOf(AiUnavailableError);
    expect((firstError as AiUnavailableError).diagnostic).toMatchObject({
      code: 'gemini_quota_exhausted',
      httpStatus: 429,
      retryAfterMs: 18873000,
      quotaExhausted: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();

    now += 1000;
    const secondError = await service.analyzeResume('another private resume').catch((error: unknown) => error);
    expect(secondError).toBeInstanceOf(AiUnavailableError);
    expect((secondError as AiUnavailableError).diagnostic?.quotaExhausted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now += 18873000;
    fetchMock.mockResolvedValueOnce(successResponse());
    await expect(service.analyzeResume('private resume after quota reset')).resolves.toMatchObject({ skills: ['Python'] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries one short 429 using the suggested delay and recovers', async () => {
    const fetchMock = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(quotaError(
        'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
        '1s',
      )), { status: 429, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(successResponse());
    const sleep = jest.fn(async () => undefined);
    const service = new GeminiAiService('test-api-key', 'gemini-3.6-flash', { sleep });

    await expect(service.analyzeResume('private resume text')).resolves.toMatchObject({ skills: ['Python'] });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(1000);
  });
});
