import { databaseProvider, getDb } from '../../../../src/db/provider';

const fakeApp = () => { const m = new Map<string, unknown>(); return { set: (k: string, v: unknown) => m.set(k, v), get: (k: string) => m.get(k) }; };

describe('database provider contract', () => {
  it('puts one client on the app and getDb returns it', async () => {
    const previous = {
      databaseUrl: process.env.DATABASE_URL,
      tursoUrl: process.env.TURSO_DATABASE_URL,
      tursoToken: process.env.TURSO_AUTH_TOKEN,
      databaseToken: process.env.DATABASE_AUTH_TOKEN,
      nodeEnv: process.env.NODE_ENV,
      kService: process.env.K_SERVICE,
      functionsEmulator: process.env.FUNCTIONS_EMULATOR,
    };
    process.env.NODE_ENV = 'test';
    delete process.env.K_SERVICE;
    delete process.env.FUNCTIONS_EMULATOR;
    delete process.env.TURSO_DATABASE_URL;
    delete process.env.TURSO_AUTH_TOKEN;
    delete process.env.DATABASE_AUTH_TOKEN;
    process.env.DATABASE_URL = ':memory:';
    try {
      const app = fakeApp();
      const db = databaseProvider(app);
      expect(getDb(app)).toBe(db);
      expect((await db.execute('SELECT 1 AS one')).rows[0].one).toBe(1);
      db.close();
    } finally {
      if (previous.databaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous.databaseUrl;
      if (previous.tursoUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previous.tursoUrl;
      if (previous.tursoToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previous.tursoToken;
      if (previous.databaseToken === undefined) delete process.env.DATABASE_AUTH_TOKEN; else process.env.DATABASE_AUTH_TOKEN = previous.databaseToken;
      if (previous.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.nodeEnv;
      if (previous.kService === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = previous.kService;
      if (previous.functionsEmulator === undefined) delete process.env.FUNCTIONS_EMULATOR; else process.env.FUNCTIONS_EMULATOR = previous.functionsEmulator;
    }
  });
  it('getDb explains a missing provider', () => {
    expect(() => getDb(fakeApp())).toThrow(/provider is not registered/);
  });
});
