// Google SSO callback URL configuration (2026-12, system-administrator recommendation) — proves
// GOOGLE_CALLBACK_URL (new, optional, full override) and the pre-existing APP_BASE_URL-derived fallback
// (unchanged) both still work, that local and production can resolve to genuinely different callback URLs,
// and that a misconfigured value fails loudly rather than silently falling back to something wrong.
require('dotenv').config();
const app = require('../cirl');
const { connectDB, closeDB } = require('../db');

function fakeReq({ host = 'localhost:3000', proto = 'http' } = {}) {
  return {
    get: (name) => (name.toLowerCase() === 'host' ? host : undefined),
    headers: { 'x-forwarded-proto': proto },
    protocol: proto
  };
}

const ENV_KEYS = ['GOOGLE_CALLBACK_URL', 'APP_BASE_URL', 'NODE_ENV'];
let saved;
beforeEach(() => { saved = {}; for (const k of ENV_KEYS) saved[k] = process.env[k]; });
afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

beforeAll(async () => { await connectDB(); });
afterAll(async () => { await closeDB(); });

describe('getCallbackUrl() — GOOGLE_CALLBACK_URL override', () => {
  test('a valid GOOGLE_CALLBACK_URL is returned verbatim (trailing slash stripped), regardless of APP_BASE_URL or the request', () => {
    process.env.GOOGLE_CALLBACK_URL = 'https://ciprms.cspc.edu.ph/auth/google/callback/';
    process.env.APP_BASE_URL = 'https://something-else.example.com';
    const result = app.getCallbackUrl(fakeReq({ host: 'totally-different-host.example' }));
    expect(result).toBe('https://ciprms.cspc.edu.ph/auth/google/callback');
  });

  test('an invalid GOOGLE_CALLBACK_URL (not an absolute http(s) URL) throws rather than silently falling back', () => {
    process.env.GOOGLE_CALLBACK_URL = 'not-a-valid-url';
    expect(() => app.getCallbackUrl(fakeReq())).toThrow(/misconfigured/i);
  });

  test('GOOGLE_CALLBACK_URL unset: falls back to APP_BASE_URL + the real callback route', () => {
    delete process.env.GOOGLE_CALLBACK_URL;
    process.env.APP_BASE_URL = 'https://ciprms.cspc.edu.ph';
    const result = app.getCallbackUrl(fakeReq());
    expect(result).toBe('https://ciprms.cspc.edu.ph/auth/google/callback');
  });

  test('local and production can resolve to different callback URLs from the same code path', () => {
    delete process.env.GOOGLE_CALLBACK_URL;

    process.env.APP_BASE_URL = 'https://ciprms.cspc.edu.ph';
    const prod = app.getCallbackUrl(fakeReq());

    delete process.env.APP_BASE_URL;
    process.env.NODE_ENV = 'test'; // anything other than 'production' takes the local-dev fallback path
    const local = app.getCallbackUrl(fakeReq({ host: 'localhost:3000' }));

    expect(prod).toBe('https://ciprms.cspc.edu.ph/auth/google/callback');
    expect(local).toBe('http://localhost:3000/auth/google/callback');
    expect(local).not.toBe(prod);
  });

  test('neither GOOGLE_CALLBACK_URL nor APP_BASE_URL set, in production: refuses to derive a callback URL from request headers (existing safety behavior, unchanged)', () => {
    delete process.env.GOOGLE_CALLBACK_URL;
    delete process.env.APP_BASE_URL;
    process.env.NODE_ENV = 'production';
    expect(() => app.getCallbackUrl(fakeReq())).toThrow();
  });

  test('neither set, NOT production: falls back to the request’s own localhost host (existing local-dev behavior, unchanged)', () => {
    delete process.env.GOOGLE_CALLBACK_URL;
    delete process.env.APP_BASE_URL;
    process.env.NODE_ENV = 'test';
    const result = app.getCallbackUrl(fakeReq({ host: '127.0.0.1:3000' }));
    expect(result).toBe('http://127.0.0.1:3000/auth/google/callback');
  });
});

describe('No unintended hardcoded production callback URL remains', () => {
  test('the production domain string never appears as a literal anywhere in cirl.js (only in .env.example’s own documentation/examples)', () => {
    const fs = require('fs');
    const src = fs.readFileSync(require.resolve('../cirl.js'), 'utf8');
    expect(src).not.toMatch(/ciprms\.cspc\.edu\.ph/);
  });
});
