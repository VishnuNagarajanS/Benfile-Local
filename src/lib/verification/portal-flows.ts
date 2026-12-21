/**
 * Client-initiated provider flows started from the client portal.
 *
 * The person opens their portal link, accepts consent, then presses "Verify with DigiLocker",
 * "Aadhaar eKYC", "Link bank accounts (AA)" or verifies their e-mail with a one-time code.
 * The server checks the portal token and the consent stage, stores a provider_sessions row,
 * and sends the browser to the provider. The callback finishes the session and records a new
 * verification run under the service role (actor = machine). Staff never see the person's
 * credentials, and nothing runs before consent.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Env } from '@/lib/integrations/catalog';
import type { Db } from '@/lib/db/server';
import { audit } from '@/lib/db/audit';
import { hashIdentifier } from '@/lib/security/masking';
import { CONSENT_STAGES } from '@/lib/portal/consent-stages';
import { recordFragment } from './runner';
import { digilockerAuthorizeUrl, digilockerConfigured, digilockerFragment, eAadhaarXml, exchangeCode, issuedDocuments, parseEAadhaar, pkcePair } from './providers/digilocker';
import { createAaConsent, createSetuEkyc, fetchSetuEkyc, getAaConsentStatus, setuAaConfigured, setuEkycConfigured } from './providers/setu';
import { msg91Configured, verifyWidgetToken } from './providers/msg91';
import { decentroConfigured, fetchDecentroDigilocker, startDecentroDigilocker } from './providers/decentro';
import { tenDigitMobile } from './merge';

export type PortalFlow = 'digilocker' | 'setu-ekyc' | 'setu-aa' | 'msg91-email';

/** Consent each flow needs. Aadhaar, DigiLocker and AA are Part B (full) only. */
export const FLOW_CONSENT: Record<PortalFlow, { source: string; fullOnly: boolean }> = {
  digilocker: { source: 'DOCUMENTS', fullOnly: true },
  'setu-ekyc': { source: 'IDENTITY', fullOnly: true },
  'setu-aa': { source: 'BANKING', fullOnly: true },
  'msg91-email': { source: 'CONTACT', fullOnly: false },
};

/** DigiLocker runs through Decentro when its keys are set, otherwise directly through API Setu. */
export const digilockerVia = (env: Env): 'decentro' | 'apisetu' | null => (decentroConfigured(env) ? 'decentro' : digilockerConfigured(env) ? 'apisetu' : null);

export function flowConfigured(flow: PortalFlow, env: Env = process.env): boolean {
  if (flow === 'digilocker') return digilockerVia(env) !== null;
  if (flow === 'setu-ekyc') return setuEkycConfigured(env);
  if (flow === 'setu-aa') return setuAaConfigured(env);
  return msg91Configured(env);
}

const FLOW_LABEL: Record<PortalFlow, string> = { digilocker: 'DigiLocker', 'setu-ekyc': 'Aadhaar eKYC', 'setu-aa': 'Bank account linking', 'msg91-email': 'E-mail verification' };
/** Messages written for the person on the portal; anything else (provider errors, HTML bodies) stays in the server log. */
const CLIENT_FACING = /^(Please |This |Enter the |The code could not be confirmed)/;

/** What the portal shows when a flow cannot start: our own plain messages as they are, provider failures as one calm sentence. */
export function portalFlowError(flow: PortalFlow, message: string): string {
  if (CLIENT_FACING.test(message)) return message;
  return `${FLOW_LABEL[flow]} is not available right now. Please try again later, or upload your documents in the Documents section instead.`;
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Resolve a portal token to its client (null when invalid / revoked / expired). */
export async function clientForToken(db: Db, token: string): Promise<string | null> {
  if (!token || token.length < 16 || token.length > 200) return null;
  const { data } = await db.rpc('portal_token_valid', { p_token: token });
  return typeof data === 'string' ? data : null;
}

/** Pure consent decision so it can be unit-tested. */
export function flowAllowed(flow: PortalFlow, consents: Array<{ purpose_code: string | null; status: string; expires_at: string | null; sources_authorized: string[] | null }>, now = new Date()): boolean {
  const need = FLOW_CONSENT[flow];
  return consents.some(
    (c) =>
      c.status === 'GRANTED' &&
      (!c.expires_at || new Date(c.expires_at) > now) &&
      (!need.fullOnly || c.purpose_code === CONSENT_STAGES.FULL.purposeCode) &&
      ((c.sources_authorized ?? []).includes(need.source) || (c.sources_authorized ?? []).includes('ALL')),
  );
}

async function assertConsent(db: Db, clientId: string, flow: PortalFlow) {
  const { data } = await db.from('consents').select('purpose_code,status,expires_at,sources_authorized').eq('client_id', clientId);
  if (!flowAllowed(flow, (data ?? []) as Parameters<typeof flowAllowed>[1])) {
    throw new Error(FLOW_CONSENT[flow].fullOnly ? 'Please accept Part B (full verification) first.' : 'Please accept the consent that covers this check first.');
  }
}

/** API Setu DigiLocker needs the exact registered redirect URI (state travels as an OAuth parameter); every other flow carries state in the URL. */
export function callbackUrl(origin: string, flow: PortalFlow, state: string, env: Env = process.env): string {
  const bare = flow === 'digilocker' && digilockerVia(env) === 'apisetu';
  return `${origin.replace(/\/$/, '')}/api/connect/${flow}/callback${bare ? '' : `?state=${encodeURIComponent(state)}`}`;
}

/** Start a redirect flow. Returns the provider URL to send the browser to. */
export async function startPortalFlow(db: Db, o: { token: string; flow: Exclude<PortalFlow, 'msg91-email'>; origin: string; vua?: string | null; env?: Env }): Promise<string> {
  const env = o.env ?? process.env;
  if (!flowConfigured(o.flow, env)) throw new Error('This verification is not available yet.');
  const clientId = await clientForToken(db, o.token);
  if (!clientId) throw new Error('This link is no longer valid.');
  await assertConsent(db, clientId, o.flow);

  const state = randomBytes(24).toString('base64url');
  const redirect = callbackUrl(o.origin, o.flow, state, env);
  let url: string;
  let externalRef: string | null = null;
  let verifier: string | null = null;
  const detail: Record<string, unknown> = {};

  if (o.flow === 'digilocker' && digilockerVia(env) === 'decentro') {
    const r = await startDecentroDigilocker(env, { redirectUrl: redirect, reference: clientId });
    externalRef = r.txnId;
    url = r.url;
    detail.via = 'decentro';
  } else if (o.flow === 'digilocker') {
    const p = pkcePair();
    verifier = p.verifier;
    url = digilockerAuthorizeUrl(env, { redirectUri: redirect, state, challenge: p.challenge });
    detail.redirectUri = redirect;
  } else if (o.flow === 'setu-ekyc') {
    const r = await createSetuEkyc(env, redirect);
    externalRef = r.id;
    url = r.url;
  } else {
    const mobile = tenDigitMobile(o.vua ?? null);
    if (!mobile) throw new Error('Enter the 10-digit mobile number registered with your bank.');
    const r = await createAaConsent(env, { vua: `${mobile}${env.SETU_AA_VUA_SUFFIX?.trim() || '@onemoney'}`, months: 12, redirectUrl: redirect, reference: clientId });
    externalRef = r.id;
    url = r.url;
    detail.months = 12;
  }

  const { error } = await db.from('provider_sessions').insert({ client_id: clientId, provider: o.flow, state_hash: sha256(state), code_verifier: verifier, external_ref: externalRef, detail });
  if (error) throw new Error(`Could not start verification: ${error.message}`);
  await audit(db, { action: 'portal.provider_flow_start', clientId, entityTable: 'provider_sessions', details: { provider: o.flow } });
  return url;
}

async function sessionByState(db: Db, flow: PortalFlow, state: string | null) {
  if (!state) throw new Error('Missing state');
  const { data } = await db.from('provider_sessions').select('*').eq('state_hash', sha256(state)).eq('provider', flow).maybeSingle();
  if (!data) throw new Error('Unknown or already used verification session');
  if (data.status !== 'CREATED') throw new Error('This verification session has already been completed');
  if (new Date(data.expires_at as string) < new Date()) {
    await db.from('provider_sessions').update({ status: 'EXPIRED' }).eq('id', data.id);
    throw new Error('This verification session expired - please start again from your link');
  }
  return data as { id: string; client_id: string; code_verifier: string | null; external_ref: string | null; detail: Record<string, unknown> };
}

async function finish(db: Db, id: string, status: 'COMPLETED' | 'FAILED', error?: string, extra?: Record<string, unknown>) {
  await db.from('provider_sessions').update({ status, error: error?.slice(0, 300) ?? null, completed_at: new Date().toISOString(), code_verifier: null, ...(extra ?? {}) }).eq('id', id);
}

/** Complete a redirect flow from the provider's callback. */
export async function completePortalFlow(db: Db, flow: Exclude<PortalFlow, 'msg91-email'>, params: URLSearchParams, env: Env = process.env): Promise<void> {
  const s = await sessionByState(db, flow, params.get('state'));
  try {
    const now = new Date();
    if (flow === 'digilocker' && s.detail?.via === 'decentro') {
      if (params.get('error')) throw new Error(`DigiLocker: ${params.get('error_description') ?? params.get('error')}`);
      if (!s.external_ref) throw new Error('Missing DigiLocker session id');
      const fragment = await fetchDecentroDigilocker(env, s.external_ref, now, undefined, params.get('code'));
      await recordFragment(db, { clientId: s.client_id, fragment, providerName: 'DigiLocker (Decentro)', label: 'DigiLocker - client consented', actorId: null, now });
      await finish(db, s.id, 'COMPLETED', undefined, { detail: { ...s.detail, documents: (fragment.digilocker as Record<string, unknown>).issued_doctypes } });
    } else if (flow === 'digilocker') {
      if (params.get('error')) throw new Error(`DigiLocker: ${params.get('error_description') ?? params.get('error')}`);
      const code = params.get('code');
      if (!code || !s.code_verifier) throw new Error('DigiLocker returned no authorisation code');
      const tok = await exchangeCode(env, { code, redirectUri: String(s.detail.redirectUri), verifier: s.code_verifier });
      const issued = await issuedDocuments(env, tok.accessToken);
      const xml = tok.eaadhaar ? await eAadhaarXml(env, tok.accessToken) : null;
      const fragment = digilockerFragment(tok, issued, xml ? parseEAadhaar(xml) : null, now);
      await recordFragment(db, { clientId: s.client_id, fragment, providerName: 'DigiLocker', label: 'DigiLocker - client consented', actorId: null, now });
      await finish(db, s.id, 'COMPLETED', undefined, { detail: { ...s.detail, documents: (fragment.digilocker as Record<string, unknown>).issued_doctypes } });
    } else if (flow === 'setu-ekyc') {
      if (!s.external_ref) throw new Error('Missing eKYC request id');
      const r = await fetchSetuEkyc(env, s.external_ref);
      if (!r.fragment) throw new Error(`Aadhaar eKYC ${r.status?.toLowerCase() ?? 'not completed'}`);
      await recordFragment(db, { clientId: s.client_id, fragment: r.fragment, providerName: 'Setu Aadhaar eKYC', label: 'Aadhaar eKYC - client completed OTP', actorId: null, now });
      await finish(db, s.id, 'COMPLETED');
    } else {
      if (!s.external_ref) throw new Error('Missing AA consent id');
      const status = await getAaConsentStatus(env, s.external_ref);
      if (status !== 'ACTIVE') throw new Error(`Account Aggregator consent is ${status?.toLowerCase() ?? 'not approved'}`);
      // Data is fetched later by staff (FIPs deliver asynchronously); see fetchAccountAggregatorData.
      await finish(db, s.id, 'COMPLETED');
    }
    await audit(db, { action: 'portal.provider_flow_complete', clientId: s.client_id, entityTable: 'provider_sessions', entityId: s.id, details: { provider: flow } });
  } catch (e) {
    await finish(db, s.id, 'FAILED', (e as Error).message);
    await audit(db, { action: 'portal.provider_flow_failed', clientId: s.client_id, entityTable: 'provider_sessions', entityId: s.id, details: { provider: flow, error: (e as Error).message.slice(0, 200) } });
    throw e;
  }
}

/** E-mail ownership: the widget's access token is confirmed server-side and the e-mail recorded as verified. */
export async function completeEmailOtp(db: Db, o: { token: string; accessToken: string; env?: Env }): Promise<{ matchedDeclared: boolean }> {
  const env = o.env ?? process.env;
  if (!msg91Configured(env)) throw new Error('E-mail verification is not available yet.');
  const clientId = await clientForToken(db, o.token);
  if (!clientId) throw new Error('This link is no longer valid.');
  await assertConsent(db, clientId, 'msg91-email');
  const v = await verifyWidgetToken(env, o.accessToken);
  if (!v.ok || !v.identifier || !v.identifier.includes('@')) throw new Error(`The code could not be confirmed${v.message ? `: ${v.message}` : ''}.`);
  const hash = hashIdentifier('EMAIL', v.identifier);
  const [{ data: decl }, { data: client }] = await Promise.all([
    db.from('client_declarations').select('id').eq('client_id', clientId).eq('kind', 'EMAIL').eq('value_hash', hash ?? '').eq('status', 'DECLARED').limit(1),
    db.from('clients').select('contact_email_hash').eq('id', clientId).maybeSingle(),
  ]);
  const matchedDeclared = !!decl?.length || (!!hash && client?.contact_email_hash === hash);
  const now = new Date();
  await recordFragment(db, { clientId, fragment: { emails: [{ email: v.identifier, source: 'PROVIDER', verified: true, verified_via: 'MSG91_OTP', verified_at: now.toISOString() }] }, providerName: 'MSG91 e-mail OTP', label: 'E-mail ownership - one-time code', actorId: null, now });
  await db.from('provider_sessions').insert({ client_id: clientId, provider: 'msg91-email', status: 'COMPLETED', completed_at: now.toISOString(), detail: { matchedDeclared } });
  await audit(db, { action: 'portal.email_otp_verified', clientId, details: { matchedDeclared } });
  return { matchedDeclared };
}
