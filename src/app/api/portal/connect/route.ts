import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { createServiceSupabase, serviceRoleConfigured } from '@/lib/db/service';
import { rateLimit } from '@/lib/security/rate-limit';
import { log } from '@/lib/security/logger';
import { portalFlowError, startPortalFlow } from '@/lib/verification/portal-flows';

const Body = z.object({ token: z.string().min(16).max(200), flow: z.enum(['digilocker', 'setu-ekyc', 'setu-aa']), vua: z.string().max(20).optional().nullable() });

/** POST /api/portal/connect - the client portal starts a provider flow; returns the provider URL. */
export async function POST(req: NextRequest) {
  const ip = req.headers.get('x-forwarded-for') ?? 'local';
  const rl = rateLimit(`portal-connect:${ip}`, 10, 60_000);
  if (!rl.ok) return NextResponse.json({ error: 'Too many attempts - please wait a minute.' }, { status: 429 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  if (!serviceRoleConfigured()) return NextResponse.json({ error: 'This verification is not available yet.' }, { status: 503 });
  try {
    const origin = process.env.BENFILE_PUBLIC_URL?.trim() || req.nextUrl.origin;
    const url = await startPortalFlow(createServiceSupabase(), { token: parsed.data.token, flow: parsed.data.flow, origin, vua: parsed.data.vua });
    return NextResponse.json({ url });
  } catch (e) {
    log.warn('portal.connect_failed', { flow: parsed.data.flow, reason: (e as Error).message.slice(0, 160) });
    return NextResponse.json({ error: portalFlowError(parsed.data.flow, (e as Error).message) }, { status: 400 });
  }
}
