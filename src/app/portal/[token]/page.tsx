import type { Metadata } from 'next';
import { PortalApp } from '@/components/portal/portal-app';
import { flowConfigured } from '@/lib/verification/portal-flows';
import { msg91WidgetConfig } from '@/lib/verification/providers/msg91';
import { serviceRoleConfigured } from '@/lib/db/service';

export const metadata: Metadata = { title: 'Client portal', robots: { index: false, follow: false } };

export default async function PortalPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const on = serviceRoleConfigured();
  const flows = { digilocker: on && flowConfigured('digilocker'), ekyc: on && flowConfigured('setu-ekyc'), aa: on && flowConfigured('setu-aa'), emailOtp: on ? msg91WidgetConfig(process.env) : null };
  return <PortalApp token={token} flows={flows} />;
}
