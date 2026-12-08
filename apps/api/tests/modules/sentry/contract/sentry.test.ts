import * as Sentry from '@sentry/node';
import { captureException, flushSentry, initializeSentry } from '../../../../src/monitoring/sentry';

jest.mock('@sentry/node', () => ({
  init: jest.fn(),
  captureException: jest.fn(),
  withScope: jest.fn((callback: (scope: { setTag: (key: string, value: string) => void }) => void) => callback({ setTag: () => undefined })),
  flush: jest.fn().mockResolvedValue(true),
}));

describe('Sentry monitoring', () => {
  it('initializes with an environment and strips sensitive event data while retaining stack traces', () => {
    const previousEnvironment = process.env.SENTRY_ENVIRONMENT;
    process.env.SENTRY_ENVIRONMENT = 'test-monitoring';
    const init = jest.mocked(Sentry.init);
    init.mockClear();

    try {
      initializeSentry('  ');
      expect(init).not.toHaveBeenCalled();

      initializeSentry(' https://example.ingest.sentry.io/123 ');
      expect(init).toHaveBeenCalledTimes(1);
      const options = init.mock.calls[0]?.[0];
      if (!options) throw new Error('Sentry did not initialize.');
      expect(options.environment).toBe('test-monitoring');
      expect(options.includeLocalVariables).toBe(false);
      expect(options.includeServerName).toBe(false);

      const event = {
        type: undefined,
        request: { url: 'https://app.test/api/auth/me?token=private', data: { password: 'private' } },
        user: { email: 'private@example.test' },
        breadcrumbs: [{ message: 'request body contains private data' }],
        extra: { resume: 'private resume text' },
        transaction: '/api/auth/:id',
        message: 'password=private',
        logentry: { message: 'private' },
        tags: { endpoint: '/api/auth/me', 'http.method': 'GET' },
        contexts: { trace: { trace_id: 'trace-id', span_id: 'span-id' }, request: { data: 'private' } },
        exception: { values: [{ type: 'Error', value: 'password=private', stacktrace: { frames: [{ filename: 'auth.ts' }] } }] },
      } as Parameters<NonNullable<typeof options.beforeSend>>[0];
      const hint = {} as Parameters<NonNullable<typeof options.beforeSend>>[1];
      const sanitized = options.beforeSend?.(event, hint) as typeof event;

      expect(sanitized.request).toBeUndefined();
      expect(sanitized.user).toBeUndefined();
      expect(sanitized.breadcrumbs).toBeUndefined();
      expect(sanitized.extra).toBeUndefined();
      expect(sanitized.transaction).toBeUndefined();
      expect(sanitized.message).toBe('Unhandled backend exception');
      expect(sanitized.logentry).toBeUndefined();
      expect(sanitized.tags).toEqual({ endpoint: '/api/auth/me', 'http.method': 'GET' });
      expect(sanitized.contexts).toEqual({ trace: { trace_id: 'trace-id', span_id: 'span-id' } });
      expect(sanitized.exception?.values?.[0]).toMatchObject({
        type: 'Error',
        value: 'Error (message redacted)',
        stacktrace: { frames: [{ filename: 'auth.ts' }] },
      });

      initializeSentry('https://another.ingest.sentry.io/456');
      expect(init).toHaveBeenCalledTimes(1);
    } finally {
      if (previousEnvironment === undefined) delete process.env.SENTRY_ENVIRONMENT;
      else process.env.SENTRY_ENVIRONMENT = previousEnvironment;
    }
  });

  it('adds only the safe endpoint and method context to captured exceptions', async () => {
    const error = new Error('private');

    captureException(error, { endpoint: '/api/auth/me', method: 'GET' });

    expect(Sentry.withScope).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(error);
    await expect(flushSentry()).resolves.toBe(true);
  });
});
