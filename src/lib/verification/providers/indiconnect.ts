/**
 * Indiconnect BizStack (catalogue 4.2 UAN lookup by mobile + employment history by UAN, 5.8 GST verification).
 *
 * Docs read (public): developer.indiconnect.in - EPF UAN Lookup (/45398383e0), UAN History V3 (/46472263e0),
 * GST Verification (/45398420e0).
 * One GraphQL endpoint; staging https://api.staging.indiconnect.in/idverifygr/verification.
 * The production URL is issued at onboarding - set INDICONNECT_BASE_URL.
 * Headers: service-key, Authorization: "x-api-access <accessKey>:<code>" (INDICONNECT_AUTH_TOKEN holds
 * "<accessKey>:<code>"), myAppId, providercode (INDICONNECT_PROVIDER_CODE, if your account has one).
 */
import { asArray, asRecord, asString, httpRequest, setRateLimit } from '@/lib/integrations/http';
import type { Env } from '@/lib/integrations/catalog';
import { assertInputs, MissingInputError, type CheckKey, type CompositeFragment, type VerificationInputs, type VerificationProvider } from '../types';
import { dmyToIso, tenDigitMobile } from '../merge';

setRateLimit('indiconnect', 60);

const STAGING_URL = 'https://api.staging.indiconnect.in/idverifygr/verification';
const gq = (s: string) => JSON.stringify(s); // safe GraphQL string literal

function headers(env: Env): Record<string, string> {
  const auth = env.INDICONNECT_AUTH_TOKEN!.trim();
  const h: Record<string, string> = {
    'service-key': env.INDICONNECT_SERVICE_KEY!.trim(),
    authorization: /^x-api-access\s/i.test(auth) ? auth : `x-api-access ${auth}`,
    myAppId: env.INDICONNECT_APP_ID!.trim(),
  };
  if (env.INDICONNECT_PROVIDER_CODE?.trim()) h.providercode = env.INDICONNECT_PROVIDER_CODE.trim();
  return h;
}

export function uanHistoryQuery(uan: string): string {
  return `mutation{ verify(input:{documentType:"uan-history-v3-bt", uan:${gq(uan)}}){ ok message status result{ txn_id status uan name guardian_name employment_history{ company_name company_address } } error } }`;
}

export function uanLookupQuery(mobile: string): string {
  return `mutation{ verify(input:{documentType:"EPF UAN Lookup", mobileNumber:${gq(mobile)}}){ ok message status result{ request_id status_code uans } error } }`;
}

export function parseUanLookup(data: unknown): string[] {
  return asArray(envelope(data, 'verify').uans).map(asString).filter((u): u is string => !!u && /^\d{12}$/.test(u));
}

export function gstQuery(gstin: string): string {
  return `mutation{ gstVerify(input:{documentType:"gst verification", gstin:${gstin ? gq(gstin) : '""'}}){ ok message status result{ gstin registrationDate companyName tradeName companyType companyStatus taxpayerType constitutionOfBusiness stateOfCompany natureOfBusiness cancellationDate lastUpdatedDate status reason } error } }`;
}

function envelope(data: unknown, field: string): Record<string, unknown> {
  const v = asRecord(asRecord(asRecord(data).data)[field]);
  if (v.ok === false || asString(v.error)) throw new Error(`Indiconnect: ${asString(v.error) ?? asString(v.message) ?? 'request failed'}`);
  return asRecord(v.result);
}

export function parseUanHistory(data: unknown, uan: string, now: Date): CompositeFragment {
  const r = envelope(data, 'verify');
  const history = asArray(r.employment_history).map(asRecord).map((h) => ({ employer_name: asString(h.company_name), establishment_address: asString(h.company_address), status: 'UNKNOWN' }));
  return {
    employment: {
      uan: asString(r.uan) ?? uan,
      employee_name_on_record: asString(r.name),
      guardian_name: asString(r.guardian_name),
      history,
      retrieved_at: now.toISOString(),
      source: 'UAN',
    },
  };
}

export function parseGst(data: unknown, now: Date): CompositeFragment {
  const r = envelope(data, 'gstVerify');
  const gstin = asString(r.gstin);
  return {
    documents: {
      gstin: {
        number: gstin,
        name: asString(r.companyName) ?? asString(r.tradeName),
        trade_name: asString(r.tradeName),
        status: asString(r.companyStatus ?? r.status)?.toUpperCase() ?? null,
        type: asString(r.constitutionOfBusiness ?? r.companyType),
        taxpayer_type: asString(r.taxpayerType),
        state: asString(r.stateOfCompany),
        issued_at: dmyToIso(asString(r.registrationDate)),
        cancelled_at: dmyToIso(asString(r.cancellationDate)),
        last_updated: dmyToIso(asString(r.lastUpdatedDate)) ?? now.toISOString(),
        source: 'PROVIDER',
      },
    },
  };
}

export const indiconnectProvider: VerificationProvider = {
  key: 'indiconnect',
  name: 'Indiconnect BizStack',
  catalogIds: ['4.2', '5.8'],
  envVars: ['INDICONNECT_APP_ID', 'INDICONNECT_SERVICE_KEY', 'INDICONNECT_AUTH_TOKEN'],
  checks: ['EMPLOYMENT', 'GST'],
  requires: (check: CheckKey) => (check === 'GST' ? ['gstin'] : []),
  async run(check: CheckKey, inputs: VerificationInputs, ctx) {
    assertInputs(this, check, inputs);
    const url = ctx.env.INDICONNECT_BASE_URL?.trim() || STAGING_URL;
    const call = (query: string) => httpRequest(url, { provider: 'indiconnect', headers: headers(ctx.env), body: { query, variables: {} }, fetchImpl: ctx.fetchImpl, timeoutMs: 30_000 });
    if (check === 'GST') return parseGst((await call(gstQuery(inputs.gstin!.toUpperCase()))).data, ctx.now);
    // Employment: use the UAN on file, otherwise look it up from the mobile number (catalogue 4.2).
    let uan = inputs.uan?.replace(/\D/g, '') || null;
    if (!uan) {
      const mobile = tenDigitMobile(inputs.mobile);
      if (!mobile) throw new MissingInputError(['uan or mobile']);
      const uans = parseUanLookup((await call(uanLookupQuery(mobile))).data);
      if (!uans.length) return { employment: { uan: null, uan_lookup: 'NO_UAN_FOR_MOBILE', retrieved_at: ctx.now.toISOString(), source: 'UAN' } };
      uan = uans[0];
    }
    return parseUanHistory((await call(uanHistoryQuery(uan))).data, uan, ctx.now);
  },
};
