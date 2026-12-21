import type { Metadata } from 'next';
import { PortalApp } from '@/components/portal/portal-app';
import { flowConfigured } from '@/lib/verification/portal-flows';
import { msg91WidgetConfig } from '@/lib/verification/providers/msg91';
import { createServiceSupabase, serviceRoleConfigured } from '@/lib/db/service';
import { clientForToken } from '@/lib/verification/portal-flows';
import { completedFlowsFrom } from '@/lib/portal/next-step';

/** Online verifications this person has already finished, so the portal does not ask again. */
async function completedFlows(token: string): Promise<string[]> {
  try {
    const db = createServiceSupabase();
    const clientId = await clientForToken(db, token);
    if (!clientId) return [];
    const { data } = await db.from('provider_sessions').select('provider, status').eq('client_id', clientId);
    return completedFlowsFrom((data ?? []) as Array<{ provider: string; status: string }>);
  } catch {
    return [];
  }
}

export const metadata: Metadata = { title: 'Client portal', robots: { index: false, follow: false } };

export default async function PortalPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const on = serviceRoleConfigured();
  const flows = { digilocker: on && flowConfigured('digilocker'), ekyc: on && flowConfigured('setu-ekyc'), aa: on && flowConfigured('setu-aa'), emailOtp: on ? msg91WidgetConfig(process.env) : null };
  const done = on ? await completedFlows(token) : [];
  return <PortalApp token={token} flows={flows} completedFlows={done} />;
}
