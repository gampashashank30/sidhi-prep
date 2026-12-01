// lib/auth/guard.ts
// Server-side authorization guard helpers.
// Shared by both proxy.ts and API route handlers for defence-in-depth.

import { getSessionFromCookie, type SessionPayload } from './session';
import { DatabaseError, getUserById, getSessionById, type DbUser } from './db';
import { NextResponse } from 'next/server';

export interface AuthContext {
  user: DbUser;
  sessionId: string;
}

export type SessionCheckResult =
  | { status: 'ok'; ctx: AuthContext }
  | { status: 'unauthorized'; reason: string; httpStatus: 401 | 403 }
  | { status: 'db_error'; error: string };

/**
 * Validate a decoded JWT session against the database (revocation, expiry, user status).
 * Distinguishes invalid/revoked sessions from database connectivity errors.
 */
export async function verifyActiveSession(session: SessionPayload): Promise<SessionCheckResult> {
  try {
    const dbSession = await getSessionById(session.sessionId);
    if (!dbSession || new Date(dbSession.expires_at) < new Date()) {
      return { status: 'unauthorized', reason: 'Session expired', httpStatus: 401 };
    }

    const user = await getUserById(session.userId);
    if (!user) {
      return { status: 'unauthorized', reason: 'User not found', httpStatus: 401 };
    }
    if (user.status === 'disabled') {
      return { status: 'unauthorized', reason: 'Account is disabled', httpStatus: 403 };
    }

    return { status: 'ok', ctx: { user, sessionId: session.sessionId } };
  } catch (err) {
    if (err instanceof DatabaseError) {
      console.error('[guard] Database unavailable during session check:', err.message);
    } else {
      console.error('[guard] Unexpected error during session check:', err);
    }
    return {
      status: 'db_error',
      error: 'Authentication service is temporarily unavailable. Please try again later.',
    };
  }
}

/**
 * Require a valid, active authenticated session.
 * Returns the user and sessionId, or a NextResponse error to return immediately.
 */
export async function requireAuth(): Promise<
  { ctx: AuthContext; error: null } | { ctx: null; error: NextResponse }
> {
  const session = await getSessionFromCookie();
  if (!session) {
    return {
      ctx: null,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    };
  }

  const check = await verifyActiveSession(session);
  if (check.status === 'db_error') {
    return {
      ctx: null,
      error: NextResponse.json({ error: check.error }, { status: 503 }),
    };
  }
  if (check.status === 'unauthorized') {
    return {
      ctx: null,
      error: NextResponse.json({ error: check.reason }, { status: check.httpStatus }),
    };
  }

  return { ctx: check.ctx, error: null };
}

/**
 * Require a valid, active admin session.
 * Normal users get 403.
 */
export async function requireAdmin(): Promise<
  { ctx: AuthContext; error: null } | { ctx: null; error: NextResponse }
> {
  const result = await requireAuth();
  if (result.error) return result;

  if (result.ctx!.user.role !== 'admin') {
    return {
      ctx: null,
      error: NextResponse.json({ error: 'Forbidden: admin access required' }, { status: 403 }),
    };
  }

  return result;
}
