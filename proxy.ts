// proxy.ts  (formerly middleware.ts — renamed in Next.js 16)
// Route protection proxy (runs in Node.js runtime by default in Next.js 16).
// Verifies BOTH the signed JWT cookie AND the active DB session/user status
// so stale, revoked, or disabled sessions never cause redirect loops.

import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { verifyActiveSession } from '@/lib/auth/guard';

export const config = {
  matcher: [
    // Protect the main app and all API routes
    '/',
    '/admin/:path*',
    '/api/parse/:path*',
    '/api/generate-pdf/:path*',
    '/api/preview-html/:path*',
    '/api/upload-image/:path*',
    '/api/upload-ad-pdf/:path*',
    '/api/upload-interlude-pdf/:path*',
    '/api/admin/:path*',
    // Auth pages — redirect logged-in users away from login
    '/login',
    '/forgot-password',
  ],
};

function buildLoginRedirect(req: NextRequest, pathname: string): NextResponse {
  const loginUrl = new URL('/login', req.url);
  loginUrl.searchParams.set('redirect', pathname);
  return NextResponse.redirect(loginUrl);
}

function clearSessionOnResponse(res: NextResponse): NextResponse {
  res.cookies.delete(SESSION_COOKIE_NAME);
  return res;
}

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const isAuthPage = pathname === '/login' || pathname === '/forgot-password';
  const isApi = pathname.startsWith('/api/');
  const session = await getSessionFromRequest(req);

  // ── No valid JWT cookie ─────────────────────────────────────────────────────
  if (!session) {
    if (isAuthPage) return NextResponse.next();
    if (isApi) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    return buildLoginRedirect(req, pathname);
  }

  // ── Verify JWT session against database ─────────────────────────────────────
  const check = await verifyActiveSession(session);

  if (check.status === 'db_error') {
    if (isAuthPage) return NextResponse.next();
    if (isApi) return NextResponse.json({ error: check.error }, { status: 503 });
    return buildLoginRedirect(req, pathname);
  }

  if (check.status === 'unauthorized') {
    if (isAuthPage) {
      return clearSessionOnResponse(NextResponse.next());
    }
    if (isApi) {
      return clearSessionOnResponse(
        NextResponse.json({ error: check.reason }, { status: check.httpStatus })
      );
    }
    return clearSessionOnResponse(buildLoginRedirect(req, pathname));
  }

  const { role } = check.ctx.user;

  // ── Auth pages: redirect verified active users to the app ───────────────────
  if (isAuthPage) {
    const dest = role === 'admin' ? '/admin' : '/';
    return NextResponse.redirect(new URL(dest, req.url));
  }

  // ── Admin-only routes ───────────────────────────────────────────────────────
  if (pathname.startsWith('/admin') || pathname.startsWith('/api/admin')) {
    if (role !== 'admin') {
      if (isApi) {
        return NextResponse.json({ error: 'Forbidden: admin access required' }, { status: 403 });
      }
      return NextResponse.redirect(new URL('/', req.url));
    }
  }

  return NextResponse.next();
}
