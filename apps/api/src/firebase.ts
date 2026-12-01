import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { createApp } from './http/app';
import { routes } from './glue/routes';
import { middleware } from './glue/middleware';
import { providers } from './glue/providers';
import { getDb } from './db/provider';
import { migrate } from './db/migrate';
import { migrations } from './db/migrations';
import { passwordResetTokenTtlMinutes, warnIfMailUnavailable } from './services/email';

const smtpUser = defineSecret('SMTP_USER');
const smtpPass = defineSecret('SMTP_PASS');
const tursoAuthToken = defineSecret('TURSO_AUTH_TOKEN');
const judge0ApiKey = defineSecret('JUDGE0_API_KEY');
const geminiApiKey = defineSecret('GEMINI_API_KEY');

const app = createApp({ routes, middleware, providers } as any);

const initialized = (async () => {
  passwordResetTokenTtlMinutes();
  warnIfMailUnavailable();
  await migrate(getDb(app), migrations);
})();

export const api = onRequest(
  { region: 'asia-south1', maxInstances: 10, secrets: [smtpUser, smtpPass, tursoAuthToken, judge0ApiKey, geminiApiKey] },
  async (request, response) => {
    await initialized;
    app(request, response);
  },
);
