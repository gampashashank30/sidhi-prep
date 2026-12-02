import { NextRequest } from 'next/server';
import { DatabaseError, getUserByEmail } from './db';
import { verifyActiveSession } from './guard';
import { SESSION_COOKIE_NAME, shouldUseSecureCookie, type SessionPayload } from './session';

// Mock Supabase client for db.ts tests
const mockMaybeSingle = jest.fn();
const mockLimit = jest.fn();
const mockEq = jest.fn(() => ({ maybeSingle: mockMaybeSingle }));
const mockSelect = jest.fn(() => ({ eq: mockEq, limit: mockLimit }));
const mockFrom = jest.fn(() => ({ select: mockSelect }));

jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({ from: mockFrom })),
}));

// Mock jose to avoid ESM import issues in Jest while exercising session helpers
jest.mock('jose', () => ({
  SignJWT: jest.fn(),
  jwtVerify: jest.fn(),
}));

const mockGetSessionFromRequest = jest.fn();
const mockGetSessionFromCookie = jest.fn();

jest.mock('./session', () => {
  const actual = jest.requireActual('./session');
  return {
    ...actual,
    getSessionFromRequest: (...args: unknown[]) => mockGetSessionFromRequest(...args),
    getSessionFromCookie: (...args: unknown[]) => mockGetSessionFromCookie(...args),
  };
});

import { proxy } from '../../proxy';
import { POST as loginPost } from '../../app/api/auth/login/route';
import { GET as healthGet, HEAD as healthHead } from '../../app/api/health/route';

describe('Auth DB error handling & proxy DB session verification', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('getUserByEmail throws DatabaseError on Supabase error instead of returning null', async () => {
    mockMaybeSingle.mockResolvedValueOnce({
      data: null,
      error: { message: 'fetch failed' },
    });

    await expect(getUserByEmail('user@example.com')).rejects.toThrow(DatabaseError);
  });

  it('getUserByEmail returns null only when query succeeds with no matching user', async () => {
    mockMaybeSingle.mockResolvedValueOnce({
      data: null,
      error: null,
    });

    await expect(getUserByEmail('missing@example.com')).resolves.toBeNull();
  });

  it('POST /api/auth/login returns 503 instead of 401 when Supabase fails', async () => {
    mockMaybeSingle.mockResolvedValueOnce({
      data: null,
      error: { message: 'Project is paused' },
    });

    const req = new NextRequest('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.10',
      },
      body: JSON.stringify({ email: 'client@example.com', password: 'password123' }),
    });

    const res = await loginPost(req);
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.error).not.toMatch(/invalid email or password/i);
  });

  it('verifyActiveSession returns db_error when DB query fails', async () => {
    mockMaybeSingle.mockResolvedValueOnce({
      data: null,
      error: { message: 'connection refused' },
    });

    const payload: SessionPayload = {
      sessionId: 'sess-1',
      userId: 'user-1',
      email: 'admin@example.com',
      role: 'admin',
    };

    const result = await verifyActiveSession(payload);
    expect(result.status).toBe('db_error');
  });

  it('proxy allows /login and clears stale cookie when JWT is valid but DB session is missing', async () => {
    mockGetSessionFromRequest.mockResolvedValueOnce({
      sessionId: 'stale-sess',
      userId: 'user-1',
      email: 'admin@example.com',
      role: 'admin',
    });
    // getSessionById -> null (revoked or new DB)
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });

    const req = new NextRequest('http://localhost:3000/login', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=fake.jwt.token` },
    });

    const res = await proxy(req);
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('set-cookie')).toContain(`${SESSION_COOKIE_NAME}=;`);
  });

  it('proxy redirects /admin to /login and clears stale cookie when DB session is missing', async () => {
    mockGetSessionFromRequest.mockResolvedValueOnce({
      sessionId: 'stale-sess',
      userId: 'user-1',
      email: 'admin@example.com',
      role: 'admin',
    });
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });

    const req = new NextRequest('http://localhost:3000/admin', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=fake.jwt.token` },
    });

    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://localhost:3000/login?redirect=%2Fadmin');
    expect(res.headers.get('set-cookie')).toContain(`${SESSION_COOKIE_NAME}=;`);
  });

  it('proxy does not redirect /login away when DB is unavailable', async () => {
    mockGetSessionFromRequest.mockResolvedValueOnce({
      sessionId: 'sess-1',
      userId: 'user-1',
      email: 'admin@example.com',
      role: 'admin',
    });
    mockMaybeSingle.mockResolvedValueOnce({
      data: null,
      error: { message: 'timeout' },
    });

    const req = new NextRequest('http://localhost:3000/login', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=fake.jwt.token` },
    });

    const res = await proxy(req);
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('proxy redirects /login to /admin when both JWT and DB session are active', async () => {
    mockGetSessionFromRequest.mockResolvedValueOnce({
      sessionId: 'active-sess',
      userId: 'admin-1',
      email: 'admin@example.com',
      role: 'admin',
    });
    // 1st call: getSessionById
    mockMaybeSingle.mockResolvedValueOnce({
      data: {
        id: 'active-sess',
        user_id: 'admin-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        created_at: new Date().toISOString(),
      },
      error: null,
    });
    // 2nd call: getUserById
    mockMaybeSingle.mockResolvedValueOnce({
      data: {
        id: 'admin-1',
        email: 'admin@example.com',
        password_hash: 'hash',
        role: 'admin',
        status: 'active',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      error: null,
    });

    const req = new NextRequest('http://localhost:3000/login', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=valid.jwt.token` },
    });

    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://localhost:3000/admin');
  });

  it('GET /api/health returns 200 when Supabase responds and 503 when Supabase errors', async () => {
    mockLimit.mockResolvedValueOnce({ data: [{ id: '1' }], error: null });
    const okRes = await healthGet();
    const okBody = await okRes.json();
    expect(okRes.status).toBe(200);
    expect(okBody.ok).toBe(true);
    expect(okRes.headers.get('cache-control')).toBe('no-store');

    mockLimit.mockResolvedValueOnce({ data: null, error: { message: 'Project paused' } });
    const errRes = await healthGet();
    const errBody = await errRes.json();
    expect(errRes.status).toBe(503);
    expect(errBody.ok).toBe(false);
  });

  it('HEAD /api/health returns 200 when Supabase responds and 503 when Supabase errors', async () => {
    mockLimit.mockResolvedValueOnce({ data: [], error: null });
    const okRes = await healthHead();
    expect(okRes.status).toBe(200);

    mockLimit.mockResolvedValueOnce({ data: null, error: { message: 'timeout' } });
    const errRes = await healthHead();
    expect(errRes.status).toBe(503);
  });

  it('shouldUseSecureCookie respects APP_URL protocol in production', () => {
    const env = process.env as Record<string, string | undefined>;
    env.NODE_ENV = 'production';

    env.APP_URL = 'http://123.45.67.89:8080';
    expect(shouldUseSecureCookie()).toBe(false);

    env.APP_URL = 'https://siddhi.example.com';
    expect(shouldUseSecureCookie()).toBe(true);

    delete env.APP_URL;
    expect(shouldUseSecureCookie()).toBe(true);

    env.NODE_ENV = 'development';
    env.APP_URL = 'https://siddhi.example.com';
    expect(shouldUseSecureCookie()).toBe(false);
  });
});
