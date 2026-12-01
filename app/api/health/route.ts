import { NextResponse } from 'next/server';
import { pingDatabase } from '@/lib/auth/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function checkHealth(): Promise<{ ok: boolean; status: 200 | 503 }> {
  try {
    await pingDatabase();
    return { ok: true, status: 200 };
  } catch {
    return { ok: false, status: 503 };
  }
}

export async function GET() {
  const { ok, status } = await checkHealth();
  return NextResponse.json(
    { ok, db: ok ? 'connected' : 'unavailable', timestamp: new Date().toISOString() },
    { status, headers: { 'Cache-Control': 'no-store' } }
  );
}

export async function HEAD() {
  const { status } = await checkHealth();
  return new NextResponse(null, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
