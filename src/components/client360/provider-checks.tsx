import type { Db } from '@/lib/db/server';
import { ActionForm } from '@/components/ui/action-form';
import { Panel } from '@/components/ui/panel';
import { Badge } from '@/components/ui/badges';
import { fetchAccountAggregatorData, runProviderCheck } from '@/lib/actions-verification';
import { hasPermission, type StaffRole } from '@/lib/security/permissions';
import { checkAvailability } from '@/lib/verification/registry';
import { activeConsentSources, consentAllows } from '@/lib/verification/runner';
import { CHECK_CONSENT, CHECK_LABEL } from '@/lib/verification/types';

const PROVIDER_LABEL: Record<string, string> = { digilocker: 'DigiLocker', 'setu-ekyc': 'Aadhaar eKYC (Setu)', 'setu-aa': 'Account Aggregator (Setu)', 'msg91-email': 'E-mail OTP (MSG91)' };

/** Licensed provider checks for one client: what can run, under which consent, and client-initiated sessions. */
export async function ProviderChecksPanel({ db, clientId, role }: { db: Db; clientId: string; role: StaffRole }) {
  const canRun = hasPermission(role, 'verification:ingest') && hasPermission(role, 'sensitive:reveal');
  const [sources, { data: sessions }] = await Promise.all([
    activeConsentSources(db, clientId),
    db.from('provider_sessions').select('id,provider,status,created_at,completed_at,error').eq('client_id', clientId).order('created_at', { ascending: false }).limit(10),
  ]);
  const rows = checkAvailability();
  return (
    <Panel title="Provider checks" right={<span className="text-[11px] text-ink-400">Each check adds a new verification run; nothing is overwritten</span>}>
      <table className="table">
        <thead>
          <tr>
            <th>Check</th>
            <th>Consent needed</th>
            <th>Provider</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const consentOk = consentAllows(sources, r.check);
            return (
              <tr key={r.check}>
                <td>{CHECK_LABEL[r.check]}</td>
                <td>{consentOk ? <Badge tone="good">{CHECK_CONSENT[r.check]}</Badge> : <Badge tone="muted">{CHECK_CONSENT[r.check]} not consented</Badge>}</td>
                <td className="text-xs">{r.provider ?? <span className="text-ink-400">{r.candidates.length ? `Not configured (${r.candidates.join(' / ')})` : 'Contract-only provider - ingest via webhook'}</span>}</td>
                <td>
                  {canRun && r.provider && consentOk ? (
                    <ActionForm action={runProviderCheck} resetOnSuccess={false} confirm={`Run ${CHECK_LABEL[r.check]} via ${r.provider}? This is a paid call and opens sealed identifiers (audited).`}>
                      <input type="hidden" name="clientId" value={clientId} />
                      <input type="hidden" name="check" value={r.check} />
                      <button type="submit" className="btn btn-sm">Run</button>
                    </ActionForm>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {sessions?.length ? (
        <div className="mt-3">
          <div className="panel-title mb-1">Client-initiated sessions (portal)</div>
          <table className="table">
            <tbody>
              {sessions.map((s) => (
                <tr key={s.id as string}>
                  <td>{PROVIDER_LABEL[s.provider as string] ?? (s.provider as string)}</td>
                  <td>
                    <Badge tone={s.status === 'FAILED' || s.status === 'EXPIRED' ? 'bad' : s.status === 'CREATED' ? 'muted' : 'good'}>{String(s.status).replace(/_/g, ' ').toLowerCase()}</Badge>
                    {s.error ? <span className="ml-2 text-[11px] text-amber-200">{String(s.error).slice(0, 120)}</span> : null}
                  </td>
                  <td className="text-xs text-ink-400">{new Date(s.created_at as string).toLocaleString('en-IN')}</td>
                  <td>
                    {s.provider === 'setu-aa' && (s.status === 'COMPLETED' || s.status === 'DATA_PENDING') && hasPermission(role, 'verification:ingest') ? (
                      <ActionForm action={fetchAccountAggregatorData} resetOnSuccess={false}>
                        <input type="hidden" name="sessionId" value={s.id as string} />
                        <button type="submit" className="btn btn-sm">Fetch bank data</button>
                      </ActionForm>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </Panel>
  );
}
