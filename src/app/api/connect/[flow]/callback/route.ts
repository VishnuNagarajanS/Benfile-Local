import { NextResponse, type NextRequest } from 'next/server';
import { createServiceSupabase, serviceRoleConfigured } from '@/lib/db/service';
import { log } from '@/lib/security/logger';
import { completePortalFlow } from '@/lib/verification/portal-flows';

const FLOWS = ['digilocker', 'setu-ekyc', 'setu-aa'] as const;

/** GET /api/connect/{flow}/callback - provider redirect back after the person finishes on the provider's site. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ flow: string }> }) {
  const { flow } = await params;
  const done = (result: 'ok' | 'failed') => NextResponse.redirect(new URL(`/portal/connected?flow=${encodeURIComponent(flow)}&result=${result}`, process.env.BENFILE_PUBLIC_URL?.trim() || req.nextUrl.origin));
  if (!(FLOWS as readonly string[]).includes(flow) || !serviceRoleConfigured()) return done('failed');
  try {
    await completePortalFlow(createServiceSupabase(), flow as (typeof FLOWS)[number], req.nextUrl.searchParams);
    return done('ok');
  } catch (e) {
    log.warn('portal.callback_failed', { flow, reason: (e as Error).message.slice(0, 120) });
    return done('failed');
  }
}
