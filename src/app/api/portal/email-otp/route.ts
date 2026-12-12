import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { createServiceSupabase, serviceRoleConfigured } from '@/lib/db/service';
import { rateLimit } from '@/lib/security/rate-limit';
import { completeEmailOtp } from '@/lib/verification/portal-flows';

const Body = z.object({ token: z.string().min(16).max(200), accessToken: z.string().min(10).max(4000) });

/** POST /api/portal/email-otp - confirms the MSG91 widget token and records the e-mail as verified. */
export async function POST(req: NextRequest) {
  const ip = req.headers.get('x-forwarded-for') ?? 'local';
  const rl = rateLimit(`portal-otp:${ip}`, 10, 60_000);
  if (!rl.ok) return NextResponse.json({ error: 'Too many attempts - please wait a minute.' }, { status: 429 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  if (!serviceRoleConfigured()) return NextResponse.json({ error: 'E-mail verification is not available yet.' }, { status: 503 });
  try {
    const r = await completeEmailOtp(createServiceSupabase(), parsed.data);
    return NextResponse.json({ ok: true, matchedDeclared: r.matchedDeclared });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}
