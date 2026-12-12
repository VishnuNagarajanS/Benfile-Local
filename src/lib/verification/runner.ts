/**
 * Runs one provider check for a client and records it as a new verification run.
 *
 * Consent first: the latest unexpired GRANTED consent must authorise the check's source.
 * Identifiers come only from sealed values (portal declarations, declared contact) and the
 * client's latest composite payload - never from a search form. Every reveal is audited by
 * the reveal_sensitive RPC; the run itself is audited by ingestVerification.
 */
import { randomUUID } from 'node:crypto';
import type { Env } from '@/lib/integrations/catalog';
import { ingestVerification, type IngestResult } from '@/lib/db/ingest';
import { audit } from '@/lib/db/audit';
import type { Db } from '@/lib/db/server';
import { buildCompositePayload, combineInputs, compositeData, inputsFromComposite, mergeComposite } from './merge';
import { providerFor } from './registry';
import { CHECK_CONSENT, CHECK_LABEL, type CheckKey, type CompositeFragment, type VerificationInputs, type VerificationProvider } from './types';

type Obj = Record<string, unknown>;

export async function activeConsentSources(db: Db, clientId: string, now = new Date()): Promise<string[]> {
  const { data } = await db.from('consents').select('sources_authorized,expires_at,status').eq('client_id', clientId).eq('status', 'GRANTED');
  const live = (data ?? []).filter((c) => !c.expires_at || new Date(c.expires_at as string) > now);
  return [...new Set(live.flatMap((c) => (c.sources_authorized as string[] | null) ?? []))];
}

export function consentAllows(sources: string[], check: CheckKey): boolean {
  return sources.includes('ALL') || sources.includes(CHECK_CONSENT[check]);
}

/** Latest composite payload for the client (audited read through get_raw_payload). */
export async function latestComposite(db: Db, clientId: string, reason: string): Promise<unknown> {
  const { data: run } = await db.from('verification_runs').select('id').eq('client_id', clientId).order('run_seq', { ascending: false }).limit(1).maybeSingle();
  if (!run) return null;
  const { data, error } = await db.rpc('get_raw_payload', { p_run_id: run.id, p_reason: reason });
  if (!error) return data ?? null;
  // Service-role callers (portal callbacks) have no staff permission; RLS does not apply to them.
  const { data: row } = await db.from('raw_provider_payloads').select('payload').eq('run_id', run.id).maybeSingle();
  return row?.payload ?? null;
}

async function reveal(db: Db, id: string | null | undefined, reason: string): Promise<string | null> {
  if (!id) return null;
  const { data, error } = await db.rpc('reveal_sensitive', { p_id: id, p_reason: reason });
  if (error) throw new Error(`Cannot open a sealed identifier: ${error.message}`);
  const row = Array.isArray(data) ? (data[0] as Obj | undefined) : (data as Obj | null);
  return (row?.value_full as string | undefined) ?? null;
}

/** Inputs from the person's own portal declarations and the RM-declared contact (newest first). */
export async function declaredInputs(db: Db, clientId: string, reason: string): Promise<Partial<VerificationInputs>> {
  const out: Partial<VerificationInputs> = {};
  const { data: decl } = await db.from('client_declarations').select('kind,label,value_display,sensitive_value_id,detail,declared_at').eq('client_id', clientId).eq('status', 'DECLARED').order('declared_at', { ascending: false });
  const first = (kind: string) => (decl ?? []).find((d) => d.kind === kind && (kind !== 'ADDRESS' || d.label !== 'PERMANENT')) ?? (decl ?? []).find((d) => d.kind === kind);
  const name = first('NAME');
  if (name) out.fullName = name.value_display as string;
  const dob = first('DOB');
  if (dob) out.dob = dob.value_display as string;
  const pan = first('PAN');
  if (pan) out.pan = await reveal(db, pan.sensitive_value_id as string | null, reason);
  const phone = first('PHONE');
  if (phone) out.mobile = await reveal(db, phone.sensitive_value_id as string | null, reason);
  const email = first('EMAIL');
  if (email) out.email = await reveal(db, email.sensitive_value_id as string | null, reason);
  const addr = first('ADDRESS');
  if (addr) {
    const d = (addr.detail ?? {}) as Obj;
    const line = [d.line1, d.line2].filter((x) => typeof x === 'string' && x).join(', ');
    out.address = { line: line || (addr.value_display as string), city: (d.city as string) ?? null, state: (d.state as string) ?? null, pincode: (d.pin as string) ?? null };
  }
  if (!out.mobile || !out.email) {
    const { data: c } = await db.from('clients').select('display_name,contact_phone_sensitive_id,contact_email_sensitive_id').eq('id', clientId).maybeSingle();
    if (c) {
      out.fullName ??= c.display_name as string;
      if (!out.mobile) out.mobile = await reveal(db, c.contact_phone_sensitive_id as string | null, reason);
      if (!out.email) out.email = await reveal(db, c.contact_email_sensitive_id as string | null, reason);
    }
  }
  return out;
}

export interface RunCheckInput {
  clientId: string;
  check: CheckKey;
  providerKey?: string | null;
  actorId: string | null;
  env?: Env;
  fetchImpl?: typeof fetch;
  now?: Date;
}

export interface RunCheckResult {
  provider: string;
  ingest: IngestResult;
}

/** Record a fragment (from a staff check or a portal callback) as a new run, merged over the latest payload. */
export async function recordFragment(db: Db, o: { clientId: string; fragment: CompositeFragment; providerName: string; label: string; actorId: string | null; now?: Date; previous?: unknown }): Promise<IngestResult> {
  const now = o.now ?? new Date();
  const previous = o.previous !== undefined ? o.previous : await latestComposite(db, o.clientId, `${o.label}: merge with latest run`);
  const merged = mergeComposite(compositeData(previous), o.fragment) as CompositeFragment;
  const reference = `bf-${randomUUID()}`;
  const raw = buildCompositePayload(merged, { verificationId: reference, providerName: o.providerName, now, reference });
  return ingestVerification(db, { raw, providerKey: 'india-kyc-composite', clientId: o.clientId, actorId: o.actorId, snapshotLabel: o.label.slice(0, 120) });
}

export async function runVerificationCheck(db: Db, input: RunCheckInput): Promise<RunCheckResult> {
  const env = input.env ?? process.env;
  const now = input.now ?? new Date();
  const provider: VerificationProvider | null = providerFor(input.check, env, input.providerKey);
  if (!provider) throw new Error(`No provider is configured for ${CHECK_LABEL[input.check]}. Add the provider's keys in Netlify.`);
  const sources = await activeConsentSources(db, input.clientId, now);
  if (!consentAllows(sources, input.check)) throw new Error(`The client's consent does not cover ${CHECK_CONSENT[input.check]}. Ask them to accept the consent stage that includes it.`);

  const reason = `${CHECK_LABEL[input.check]} via ${provider.name}`;
  const previous = await latestComposite(db, input.clientId, reason);
  const inputs = combineInputs(await declaredInputs(db, input.clientId, reason), inputsFromComposite(previous));
  const fragment = await provider.run(input.check, inputs, { env, fetchImpl: input.fetchImpl, now, reference: `bf-${randomUUID()}` });
  const ingest = await recordFragment(db, { clientId: input.clientId, fragment, providerName: provider.name, label: `${CHECK_LABEL[input.check]} - ${provider.name}`, actorId: input.actorId, now, previous });
  await audit(db, { action: 'verification.provider_check', clientId: input.clientId, entityTable: 'verification_runs', entityId: ingest.runId, details: { check: input.check, provider: provider.key } });
  return { provider: provider.name, ingest };
}
