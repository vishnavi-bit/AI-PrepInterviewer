import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret, defineString } from 'firebase-functions/params';
import type { Express } from 'express';
import { normalizeHostingApiPath } from './http/hostingPath';
import { captureException, initializeSentry } from './monitoring/sentry';

const smtpHostParam = defineString('SMTP_HOST', { default: 'smtp.gmail.com' });
const smtpPortParam = defineString('SMTP_PORT', { default: '587' });
const mailFromParam = defineString('MAIL_FROM');
const aiProviderParam = defineString('AI_PROVIDER', { default: 'gemini' });
const geminiModelParam = defineString('GEMINI_MODEL', { default: 'gemini-3.6-flash' });
const smtpUser = defineSecret('SMTP_USER');
const smtpPass = defineSecret('SMTP_PASS');
const jwtSecret = defineSecret('JWT_SECRET');
const tursoAuthToken = defineSecret('TURSO_AUTH_TOKEN');
const tursoDatabaseUrl = defineSecret('TURSO_DATABASE_URL');
const geminiApiKey = defineSecret('GEMINI_API_KEY');
const sentryDsn = defineSecret('SENTRY_DSN');

let initialized: Promise<Express> | undefined;

function initializeApp(): Promise<Express> {
  if (!initialized) {
    initialized = (async () => {
      const [http, routeGlue, middlewareGlue, providerGlue, database, migration, migrationList, email] = await Promise.all([
        import('./http/app'),
        import('./glue/routes'),
        import('./glue/middleware'),
        import('./glue/providers'),
        import('./db/provider'),
        import('./db/migrate'),
        import('./db/migrations'),
        import('./services/email'),
      ]);
      email.configureSmtpSettings({
        host: smtpHostParam.value(),
        port: smtpPortParam.value(),
        from: mailFromParam.value(),
      });
      process.env.AI_PROVIDER = aiProviderParam.value();
      process.env.GEMINI_MODEL = geminiModelParam.value();
      email.passwordResetTokenTtlMinutes();
      email.warnIfMailUnavailable();
      const app = http.createApp({
        routes: routeGlue.routes,
        middleware: middlewareGlue.middleware,
        providers: providerGlue.providers,
      } as any);
      await migration.migrate(database.getDb(app), migrationList.migrations);
      return app;
    })();
  }
  return initialized;
}

export const api = onRequest(
  { region: 'asia-south1', maxInstances: 10, secrets: [smtpUser, smtpPass, jwtSecret, tursoAuthToken, tursoDatabaseUrl, geminiApiKey, sentryDsn] },
  async (request, response) => {
    initializeSentry(sentryDsn.value());
    try {
      const app = await initializeApp();
      request.url = normalizeHostingApiPath(request.url);
      app(request, response);
    } catch (error) {
      captureException(error, { endpoint: 'Firebase Function API bootstrap', method: request.method });
      throw error;
    }
  },
);
