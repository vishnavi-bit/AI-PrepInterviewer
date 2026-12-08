import * as Sentry from '@sentry/node';

let initialized = false;

export function initializeSentry(dsn = process.env.SENTRY_DSN): void {
  const configuredDsn = dsn?.trim();
  if (initialized || !configuredDsn) return;
  const environment = process.env.SENTRY_ENVIRONMENT?.trim()
    || (process.env.K_SERVICE ? 'production' : process.env.NODE_ENV?.trim() || 'development');

  Sentry.init({
    dsn: configuredDsn,
    environment,
    includeLocalVariables: false,
    includeServerName: false,
    beforeSend(event) {
      delete event.request;
      delete event.user;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.transaction;
      if (event.contexts) {
        const trace = event.contexts.trace;
        event.contexts = trace ? { trace } : undefined;
      }
      event.message = 'Unhandled backend exception';
      delete event.logentry;
      event.exception?.values?.forEach((value) => {
        value.value = `${value.type ?? 'Error'} (message redacted)`;
      });
      return event;
    },
  });
  initialized = true;
}

export function captureException(error: unknown, context: { endpoint?: string; method?: string } = {}): void {
  Sentry.withScope((scope) => {
    if (context.endpoint) scope.setTag('endpoint', context.endpoint);
    if (context.method) scope.setTag('http.method', context.method);
    Sentry.captureException(error);
  });
}

export function flushSentry(timeout = 2000): Promise<boolean> {
  return Sentry.flush(timeout);
}
