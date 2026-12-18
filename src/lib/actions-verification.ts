'use server';
/**
 * Server actions for licensed verification providers (staff-run checks, Account Aggregator fetch,
 * CAS statement import). Same rules as the other actions: authenticate, check permission,
 * consent first, audit, revalidate.
 */
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getStaff } from '@/lib/db/server';
import { audit } from '@/lib/db/audit';
import { hasPermission, type Permission } from '@/lib/security/permissions';
import { ALL_CHECKS } from '@/lib/verification/registry';
import { activeConsentSources, recordFragment, runVerificationCheck } from '@/lib/verification/runner';
import { MissingInputError, type CheckKey } from '@/lib/verification/types';
import { aaFragment, createAaSession, fetchAaSession, setuAaConfigured } from '@/lib/verification/providers/setu';

export type ActionResult = { ok: true; message?: string } | { ok: false; error: string };

const wrap = async (fn: () => Promise<string | void>): Promise<ActionResult> => {
  try {
    const m = await fn();
    return { ok: true, message: m ?? undefined };
  } catch (e) {
    if (e instanceof MissingInputError) return { ok: false, error: `Not enough on file to run this check (${e.missing.join(', ')}). Ask the client to declare it on the portal or ingest a verification that includes it.` };
    return { ok: false, error: (e as Error).message };
  }
};

async function guard(...perms: Permission[]) {
  const { db, staff } = await getStaff();
  if (!staff) throw new Error('Not signed in');
  for (const p of perms) if (!hasPermission(staff.role, p)) throw new Error(`Your role does not have ${p}`);
  return { db, staff };
}

const uuid = z.string().uuid();

export async function runProviderCheck(form: FormData): Promise<ActionResult> {
  return wrap(async () => {
    const clientId = uuid.parse(form.get('clientId'));
    const check = z.enum(ALL_CHECKS as [CheckKey, ...CheckKey[]]).parse(form.get('check'));
    const { db, staff } = await guard('verification:ingest', 'sensitive:reveal');
    const r = await runVerificationCheck(db, { clientId, check, actorId: staff.userId });
    revalidatePath(`/clients/${clientId}`, 'layout');
    return `${r.provider}: run #${r.ingest.runSeq} recorded (${r.ingest.assessment.overall.profileStatus.toLowerCase().replace(/_/g, ' ')}).`;
  });
}

/**
 * Fetch Account Aggregator data for a consent the client approved on the portal.
 * Creates a data session and reads it once; if the FIPs have not delivered yet, try again later.
 */
export async function fetchAccountAggregatorData(form: FormData): Promise<ActionResult> {
  return wrap(async () => {
    const sessionRowId = uuid.parse(form.get('sessionId'));
    const { db, staff } = await guard('verification:ingest');
    if (!setuAaConfigured(process.env)) throw new Error('Setu Account Aggregator is not configured.');
    const { data: ps } = await db.from('provider_sessions').select('id,client_id,provider,external_ref,status,detail').eq('id', sessionRowId).single();
    if (!ps || ps.provider !== 'setu-aa') throw new Error('Account Aggregator consent not found');
    if (ps.status !== 'COMPLETED' && ps.status !== 'DATA_PENDING') throw new Error('The client has not approved this Account Aggregator consent yet.');
    const sources = await activeConsentSources(db, ps.client_id as string);
    if (!sources.includes('BANKING') && !sources.includes('ALL')) throw new Error("The client's consent does not cover BANKING.");
    const detail = (ps.detail ?? {}) as Record<string, unknown>;
    let dataSession = typeof detail.dataSessionId === 'string' ? detail.dataSessionId : null;
    if (!dataSession) {
      dataSession = await createAaSession(process.env, ps.external_ref as string, Number(detail.months) || 12);
      await db.from('provider_sessions').update({ status: 'DATA_PENDING', detail: { ...detail, dataSessionId: dataSession } }).eq('id', ps.id);
    }
    const s = await fetchAaSession(process.env, dataSession);
    if (!s.accounts.length || (s.status !== 'COMPLETED' && s.status !== 'PARTIAL')) return `Account Aggregator session is ${s.status?.toLowerCase() ?? 'pending'}; banks have not delivered data yet. Try again in a few minutes.`;
    const ingest = await recordFragment(db, { clientId: ps.client_id as string, fragment: aaFragment(s.accounts, new Date()), providerName: 'Setu Account Aggregator', label: 'Account Aggregator - Setu', actorId: staff.userId });
    await db.from('provider_sessions').update({ status: 'DATA_FETCHED', completed_at: new Date().toISOString() }).eq('id', ps.id);
    await audit(db, { action: 'verification.aa_fetch', clientId: ps.client_id as string, entityTable: 'provider_sessions', entityId: ps.id as string, details: { accounts: s.accounts.length, status: s.status } });
    revalidatePath(`/clients/${ps.client_id}`, 'layout');
    return `${s.accounts.length} account(s) recorded in run #${ingest.runSeq}.`;
  });
}

/**
 * Import a CAS (consolidated account statement) PDF into the assets register, parsed by the self-hosted
 * casparser service when configured, else (or as fallback) the paid CASParser API.
 * The PDF password defaults to the client's PAN from sealed values, so no identifier is typed.
 * Holdings are upserted by folio / demat account + ISIN (re-imports update, never duplicate).
 */
export async function importCasStatement(form: FormData): Promise<ActionResult> {
  return wrap(async () => {
    const clientId = uuid.parse(form.get('clientId'));
    const file = form.get('file');
    if (!(file instanceof File) || !file.size) throw new Error('Choose the CAS PDF first.');
    if (file.size > 10 * 1024 * 1024) throw new Error('The PDF is larger than 10 MB.');
    if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) throw new Error('Only PDF statements are supported.');
    const { db, staff } = await guard('clients:write', 'verification:ingest');
    const { casParserConfigured, parseCasPdf, casEngineLabel } = await import('@/lib/verification/providers/casparser');
    if (!casParserConfigured(process.env)) throw new Error('No CAS parser is configured (CAS_PARSER_SERVICE_URL + CAS_PARSER_SERVICE_TOKEN, or CASPARSER_API_KEY).');
    const sources = await activeConsentSources(db, clientId);
    if (!sources.includes('DOCUMENTS') && !sources.includes('ALL')) throw new Error("The client's consent does not cover DOCUMENTS.");

    let password = typeof form.get('password') === 'string' ? String(form.get('password')).trim() : '';
    if (!password && hasPermission(staff.role, 'sensitive:reveal')) {
      const { declaredInputs, latestComposite } = await import('@/lib/verification/runner');
      const { combineInputs, inputsFromComposite } = await import('@/lib/verification/merge');
      const reason = 'CAS statement password (PAN)';
      const inputs = combineInputs(await declaredInputs(db, clientId, reason), inputsFromComposite(await latestComposite(db, clientId, reason)));
      password = inputs.pan?.toUpperCase() ?? '';
    }

    const cas = await parseCasPdf(process.env, { pdfBase64: Buffer.from(await file.arrayBuffer()).toString('base64'), password: password || null });
    if (!cas.holdings.length) return 'The statement was read but contained no holdings.';
    const asOf = (cas.statementTo ?? new Date().toISOString()).slice(0, 10);
    const engine = casEngineLabel(cas.engine);
    let n = 0;
    for (const h of cas.holdings) {
      const { data, error } = await db
        .from('assets')
        .upsert(
          { client_id: clientId, category: h.category, subtype: h.subtype, title: h.title.slice(0, 200), details: { ...h.details, cas_type: cas.casType, investor_name: cas.investorName }, value_mid: h.value, valuation_basis: h.value !== null ? (h.category === 'MUTUAL_FUND' ? 'NAV' : 'STATEMENT') : 'NOT_VALUED', valuation_date: asOf, pricing_source: `CAS ${cas.casType ?? ''} via ${engine}`.replace(/\s+/g, ' '), liquidity: h.category === 'RETIREMENT' || h.category === 'INSURANCE' ? 'ILLIQUID' : 'LIQUID', evidence_class: 'AUTHORIZED_THIRD_PARTY', confidence: 'HIGH', source_key: 'CAS', dedupe_key: h.dedupeKey, created_by: staff.userId, updated_at: new Date().toISOString() },
          { onConflict: 'client_id,dedupe_key' },
        )
        .select('id')
        .single();
      if (error) throw new Error(error.message);
      if (h.value !== null) await db.from('asset_valuations').insert({ asset_id: data.id, basis: h.category === 'MUTUAL_FUND' ? 'NAV' : 'STATEMENT', value_mid: h.value, valuation_date: asOf, pricing_source: engine, methodology: 'Statement value', confidence: 'HIGH', created_by: staff.userId });
      n++;
    }
    await audit(db, { action: 'asset.cas_import', clientId, entityTable: 'assets', details: { holdings: n, casType: cas.casType, total: cas.totalValue, investorPanLast4: cas.investorPanLast4, engine: cas.engine, warnings: cas.warnings.length } });
    revalidatePath(`/clients/${clientId}`, 'layout');
    return `${n} holding(s) imported from the ${cas.casType ?? 'CAS'} statement${cas.totalValue ? ` (total INR ${Math.round(cas.totalValue).toLocaleString('en-IN')})` : ''}. Check the investor name matches the client: ${cas.investorName ?? 'not shown'}.${cas.warnings.length ? ` The parser flagged ${cas.warnings.length} item(s) that did not reconcile; check those holdings against the PDF.` : ''} Parsed by ${engine}.`;
  });
}
