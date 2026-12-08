import { createDb } from '../../../../src/db/client';

it('requires explicit database configuration instead of silently selecting a file', () => {
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    kService: process.env.K_SERVICE,
    functionsEmulator: process.env.FUNCTIONS_EMULATOR,
    tursoUrl: process.env.TURSO_DATABASE_URL,
    databaseUrl: process.env.DATABASE_URL,
  };
  process.env.NODE_ENV = 'test';
  delete process.env.K_SERVICE;
  delete process.env.FUNCTIONS_EMULATOR;
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    expect(() => createDb()).toThrow(/No database is configured/);
  } finally {
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.nodeEnv;
    if (previous.kService === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = previous.kService;
    if (previous.functionsEmulator === undefined) delete process.env.FUNCTIONS_EMULATOR; else process.env.FUNCTIONS_EMULATOR = previous.functionsEmulator;
    if (previous.tursoUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previous.tursoUrl;
    if (previous.databaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous.databaseUrl;
  }
});
