/**
 * Setu Data Gateway (catalogue 1.6, 2.1 bank account; 1.3 Aadhaar eKYC; 2.3 - 2.7 Account Aggregator).
 *
 * Docs read (public): docs.setu.co/data/bav/penny-drop/api-integration/sync,
 * docs.setu.co/data/ekyc, docs.setu.co/data/account-aggregator/api-integration/*.
 * Headers: x-client-id, x-client-secret, x-product-instance-id (one instance id per product).
 * Sandbox hosts are used when SETU_ENV is not "production".
 */
import { asArray, asRecord, asString, httpRequest, pick, setRateLimit } from '@/lib/integrations/http';
import type { Env } from '@/lib/integrations/catalog';
import { assertInputs, envSet, type CheckKey, type CompositeFragment, type VerificationInputs, type VerificationProvider } from '../types';
import { dmyToIso } from '../merge';

setRateLimit('setu', 60);

export const SETU_HOSTS = {
  dg: { sandbox: 'https://dg-sandbox.setu.co', production: 'https://dg.setu.co' },
  aa: { sandbox: 'https://fiu-sandbox.setu.co', production: 'https://fiu.setu.co' },
} as const;

const isProd = (env: Env) => env.SETU_ENV?.trim().toLowerCase() === 'production';
export const setuHost = (env: Env, kind: keyof typeof SETU_HOSTS) => SETU_HOSTS[kind][isProd(env) ? 'production' : 'sandbox'];

export function setuHeaders(env: Env, instanceVar: string): Record<string, string> {
  return { 'x-client-id': env.SETU_CLIENT_ID!.trim(), 'x-client-secret': env.SETU_CLIENT_SECRET!.trim(), 'x-product-instance-id': env[instanceVar]!.trim() };
}

/* ------------------------------ Bank account (penny drop) ------------------------------ */

/** Parse the synchronous penny-drop response. HTTP 200 is returned for failures too - `verification` / `code` decide. */
export function parseBav(data: unknown, account: { number: string; ifsc: string }, now: Date): CompositeFragment {
  const r = asRecord(data);
  const d = asRecord(r.data);
  const ok = asString(r.verification)?.toLowerCase() === 'success' || asString(r.code) === 'BAV00';
  return {
    bank_accounts: [
      {
        account_number: account.number,
        ifsc: account.ifsc,
        name_on_account: ok ? asString(d.name) : null,
        verified: ok,
        source: 'BANK',
        verification_code: asString(r.code),
        verification_message: asString(r.message),
        reference: asString(d.transactionReference) ?? asString(r.id),
        last_updated: asString(d.verifiedAt) ?? now.toISOString(),
      },
    ],
  };
}

export const setuBavProvider: VerificationProvider = {
  key: 'setu-bav',
  name: 'Setu Bank Account Verification',
  catalogIds: ['1.6', '2.1'],
  envVars: ['SETU_CLIENT_ID', 'SETU_CLIENT_SECRET', 'SETU_BAV_PRODUCT_INSTANCE_ID'],
  checks: ['BANK_ACCOUNT'],
  requires: () => ['bankAccount'],
  async run(check: CheckKey, inputs: VerificationInputs, ctx) {
    assertInputs(this, check, inputs);
    const acct = inputs.bankAccount!;
    const res = await httpRequest(`${setuHost(ctx.env, 'dg')}/api/verify/ban`, {
      provider: 'setu',
      headers: setuHeaders(ctx.env, 'SETU_BAV_PRODUCT_INSTANCE_ID'),
      body: { ifsc: acct.ifsc.toUpperCase(), accountNumber: acct.number },
      fetchImpl: ctx.fetchImpl,
      retries: 0, // penny drop moves money; never retry automatically
    });
    return parseBav(res.data, acct, ctx.now);
  },
};

/* ------------------------------ Aadhaar eKYC (client-initiated) ------------------------------ */

export const setuEkycConfigured = (env: Env) => envSet(env, 'SETU_CLIENT_ID', 'SETU_CLIENT_SECRET', 'SETU_EKYC_PRODUCT_INSTANCE_ID');

/** Create an eKYC request; the person is redirected to `url` and completes the Aadhaar OTP themselves. */
export async function createSetuEkyc(env: Env, redirectUrl: string, fetchImpl?: typeof fetch): Promise<{ id: string; url: string }> {
  const res = await httpRequest(`${setuHost(env, 'dg')}/api/ekyc/`, { provider: 'setu', headers: setuHeaders(env, 'SETU_EKYC_PRODUCT_INSTANCE_ID'), body: { redirection_url: redirectUrl }, fetchImpl, retries: 0 });
  const r = asRecord(res.data);
  const id = asString(r.id);
  const url = asString(r.kycURL ?? r.kycUrl ?? r.url);
  if (!id || !url) throw new Error('Setu eKYC did not return a request id / URL');
  return { id, url };
}

/** Fetch an eKYC request. Field paths of the GET response are not public; parsing is tolerant (aadhaar at root or under data). */
export async function fetchSetuEkyc(env: Env, id: string, fetchImpl?: typeof fetch): Promise<{ status: string | null; fragment: CompositeFragment | null }> {
  const res = await httpRequest(`${setuHost(env, 'dg')}/api/ekyc/${encodeURIComponent(id)}`, { provider: 'setu', headers: setuHeaders(env, 'SETU_EKYC_PRODUCT_INSTANCE_ID'), fetchImpl });
  return parseSetuEkyc(res.data);
}

export function parseSetuEkyc(data: unknown): { status: string | null; fragment: CompositeFragment | null } {
  const r = asRecord(data);
  const status = asString(r.status)?.toUpperCase() ?? null;
  const inner = asRecord(r.data);
  const a = asRecord(inner.aadhaar ?? r.aadhaar ?? asRecord(r.response).aadhaar);
  if (status !== 'SUCCESS' || !Object.keys(a).length) return { status, fragment: null };
  const addr = asRecord(a.address);
  const number = asString(a.aadhaarNumber ?? a.maskedNumber ?? a.maskedAadhaarNumber);
  const masked = number ? `XXXX-XXXX-${number.replace(/\D/g, '').slice(-4)}` : null;
  const line = [addr.house, addr.street, addr.landmark, addr.locality, addr.vtc, addr.subDistrict, addr.district, addr.state, addr.pin].map(asString).filter(Boolean).join(', ');
  return {
    status,
    fragment: {
      personal: { full_name: asString(a.name), dob: dmyToIso(asString(a.dateOfBirth ?? a.dob)), gender: asString(a.gender) },
      documents: { aadhaar: { masked_number: masked, name: asString(a.name), status: 'VERIFIED', source: 'PROVIDER', last_updated: new Date().toISOString() } },
      addresses: line ? [{ type: 'AADHAAR', full_address: line, city: asString(addr.vtc ?? addr.district), state: asString(addr.state), pin_code: asString(addr.pin), source: 'PROVIDER' }] : [],
    },
  };
}

/* ------------------------------ Account Aggregator (client-initiated) ------------------------------ */

export const setuAaConfigured = (env: Env) => envSet(env, 'SETU_CLIENT_ID', 'SETU_CLIENT_SECRET', 'SETU_AA_PRODUCT_INSTANCE_ID');

/** Setu's AA docs show two auth styles; we send the x-client headers and, when SETU_AA_BEARER_TOKEN is set, a bearer token too. */
function aaHeaders(env: Env): Record<string, string> {
  const h = setuHeaders(env, 'SETU_AA_PRODUCT_INSTANCE_ID');
  const bearer = env.SETU_AA_BEARER_TOKEN?.trim();
  return bearer ? { ...h, authorization: `Bearer ${bearer}` } : h;
}

export async function createAaConsent(env: Env, o: { vua: string; months: number; redirectUrl: string; reference: string }, fetchImpl?: typeof fetch): Promise<{ id: string; url: string }> {
  const to = new Date();
  const from = new Date(to);
  from.setMonth(from.getMonth() - Math.max(1, Math.min(24, o.months)));
  const res = await httpRequest(`${setuHost(env, 'aa')}/consents`, {
    provider: 'setu',
    headers: aaHeaders(env),
    body: { consentDuration: { unit: 'MONTH', value: '12' }, vua: o.vua, dataRange: { from: from.toISOString(), to: to.toISOString() }, context: [], redirectUrl: o.redirectUrl, additionalParams: { tags: [o.reference] } },
    fetchImpl,
    retries: 0,
  });
  const r = asRecord(res.data);
  const id = asString(r.id);
  const url = asString(r.url);
  if (!id || !url) throw new Error('Setu AA did not return a consent id / URL');
  return { id, url };
}

export async function getAaConsentStatus(env: Env, consentId: string, fetchImpl?: typeof fetch): Promise<string | null> {
  const res = await httpRequest(`${setuHost(env, 'aa')}/consents/${encodeURIComponent(consentId)}`, { provider: 'setu', headers: aaHeaders(env), fetchImpl });
  return asString(asRecord(res.data).status)?.toUpperCase() ?? null;
}

export async function createAaSession(env: Env, consentId: string, months: number, fetchImpl?: typeof fetch): Promise<string> {
  const to = new Date();
  const from = new Date(to);
  from.setMonth(from.getMonth() - Math.max(1, Math.min(24, months)));
  const res = await httpRequest(`${setuHost(env, 'aa')}/sessions`, { provider: 'setu', headers: aaHeaders(env), body: { consentId, dataRange: { from: from.toISOString(), to: to.toISOString() }, format: 'json' }, fetchImpl, retries: 0 });
  const id = asString(asRecord(res.data).id);
  if (!id) throw new Error('Setu AA did not return a session id');
  return id;
}

export interface AaAccountSummary {
  fipId: string | null;
  maskedAccNumber: string | null;
  type: string | null;
  holderName: string | null;
  ifsc: string | null;
  branch: string | null;
  currentBalance: number | null;
  status: string | null;
}

/** Parse GET /sessions/:id. Failed accounts may carry `FIstatus` instead of `status`. */
export function parseAaSession(data: unknown): { status: string | null; accounts: AaAccountSummary[] } {
  const r = asRecord(data);
  const accounts: AaAccountSummary[] = [];
  for (const fip of asArray(r.fips).map(asRecord)) {
    for (const acc of asArray(fip.accounts).map(asRecord)) {
      const account = asRecord(asRecord(acc.data).account);
      const profile = asRecord(account.profile);
      const holder = asRecord(asRecord(profile.holders).holder ?? asArray(asRecord(profile.holders).holder)[0]);
      const summary = asRecord(account.summary);
      const bal = Number(pick(summary, 'currentBalance', 'currentValue'));
      accounts.push({
        fipId: asString(fip.fipID ?? fip.fipId),
        maskedAccNumber: asString(acc.maskedAccNumber ?? account.maskedAccNumber),
        type: asString(account.type ?? summary.type),
        holderName: asString(holder.name),
        ifsc: asString(summary.ifscCode ?? summary.ifsc),
        branch: asString(summary.branch),
        currentBalance: Number.isFinite(bal) ? bal : null,
        status: asString(acc.status ?? acc.FIstatus),
      });
    }
  }
  return { status: asString(r.status)?.toUpperCase() ?? null, accounts };
}

export async function fetchAaSession(env: Env, sessionId: string, fetchImpl?: typeof fetch) {
  const res = await httpRequest(`${setuHost(env, 'aa')}/sessions/${encodeURIComponent(sessionId)}`, { provider: 'setu', headers: aaHeaders(env), fetchImpl, timeoutMs: 30_000 });
  return parseAaSession(res.data);
}

/** AA accounts as a composite fragment (masked numbers only - AA never returns the full number). */
export function aaFragment(accounts: AaAccountSummary[], now: Date): CompositeFragment {
  return {
    bank_accounts: accounts
      .filter((a) => a.maskedAccNumber)
      .map((a) => ({ account_number: a.maskedAccNumber, ifsc: a.ifsc, branch: a.branch, account_type: a.type, name_on_account: a.holderName, verified: a.status ? /READY|ACTIVE|DELIVERED|SUCCESS/i.test(a.status) : null, source: 'BANK', fip_id: a.fipId, current_balance: a.currentBalance, last_updated: now.toISOString() })),
  };
}
