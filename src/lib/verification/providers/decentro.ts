/**
 * Decentro (catalogue 1.10 PAN, 1.11 bank account, 3.5 credit report, 5.9 GSTIN).
 *
 * Docs read (public, docs.decentro.tech, December 2026):
 *   api-basics            hosts: staging https://in.staging.decentro.tech, production https://in.decentro.tech
 *   customer-verification-validate-api
 *                         POST /kyc/public_registry/validate  { reference_id, document_type, id_number, consent: "Y",
 *                         consent_purpose (> 20 chars), name?, dob? }  -> { status, responseCode, kycStatus, kycResult, decentroTxnId }
 *                         document_type PAN_COMPARE (name + dob match) and GSTIN.
 *   validate-bank-account-v3
 *                         POST /v3/banking/money_transfer/validate_bank_account  { reference_id (alphanumeric), purpose_message,
 *                         consumer_urn, validation_type: pennydrop|penniless|hybrid, perform_name_match, beneficiary_details }
 *                         -> { api_status, response_key, message, data: { beneficiary_name, account_status, name_match_percentage } }
 *   financial_api-generate-credit-report
 *                         POST /v2/financial_services/credit_bureau/credit_report/summary  { reference_id, consent: true,
 *                         consent_purpose, name, mobile, inquiry_purpose, document_type: PAN, document_id, date_of_birth? }
 * Headers on every call: client_id, client_secret (+ module_secret / provider_secret when the account has them). The consumer URN (DECENTRO_CONSUMER_URN) is a body field of the
 * bank-account call only.
 *
 * Not confirmed from the docs: the GSTIN kycResult field names (parsed tolerantly) and the full list of valid credit
 * inquiry purposes - the credit check stays off until DECENTRO_CREDIT_INQUIRY_PURPOSE is set to the purpose agreed
 * with Decentro.
 */
import { randomBytes } from 'node:crypto';
import { asArray, asNumber, asRecord, asString, HttpError, httpRequest, pick, setRateLimit } from '@/lib/integrations/http';
import type { Env } from '@/lib/integrations/catalog';
import { assertInputs, type CheckKey, type CompositeFragment, type VerificationInputs, type VerificationProvider } from '../types';
import { dmyToIso, tenDigitMobile } from '../merge';

// Decentro allows 10 TPS / 300 per minute; stay well below.
setRateLimit('decentro', 120);

export const DECENTRO_HOSTS = { staging: 'https://in.staging.decentro.tech', production: 'https://in.decentro.tech' } as const;

export function decentroBase(env: Env): string {
  const override = env.DECENTRO_BASE_URL?.trim();
  if (override) return override.replace(/\/$/, '');
  return env.DECENTRO_ENV?.trim().toLowerCase() === 'production' ? DECENTRO_HOSTS.production : DECENTRO_HOSTS.staging;
}

/**
 * client_id / client_secret on every call. Accounts issued per-module secrets (older Decentro onboarding) also need
 * module_secret (KYC & Onboarding, Core Banking) and, for banking, provider_secret; they are sent when set.
 */
function headers(env: Env, module: 'KYC' | 'CORE_BANKING' | null): Record<string, string> {
  const h: Record<string, string> = { client_id: env.DECENTRO_CLIENT_ID!.trim(), client_secret: env.DECENTRO_CLIENT_SECRET!.trim() };
  const moduleSecret = module ? env[`DECENTRO_${module}_MODULE_SECRET`]?.trim() : '';
  if (moduleSecret) h.module_secret = moduleSecret;
  const providerSecret = env.DECENTRO_PROVIDER_SECRET?.trim();
  if (module === 'CORE_BANKING' && providerSecret) h.provider_secret = providerSecret;
  return h;
}

/** Decentro's consent_purpose must be more than 20 and at most 50 characters. */

/** Decentro reference ids must be unique and alphanumeric (the bank call rejects - and other symbols). */
export function decentroReference(base: string): string {
  return `${base.replace(/[^A-Za-z0-9]/g, '').slice(0, 30)}${randomBytes(4).toString('hex')}`;
}

const CONSENT_PURPOSE = 'Client-consented KYC for wealth onboarding';

const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : typeof v === 'string' ? (/^(y|yes|true|match(ed)?)$/i.test(v) ? true : /^(n|no|false|mismatch|not.?matched)$/i.test(v) ? false : null) : null);

/** Decentro's KYC envelope: status SUCCESS / FAILURE. A FAILURE with a known business code is a result, not an error. */
function kycEnvelope(data: unknown): { ok: boolean; result: Record<string, unknown>; code: string | null; message: string | null; txn: string | null } {
  const r = asRecord(data);
  const err = asRecord(r.error);
  return {
    ok: asString(r.status)?.toUpperCase() === 'SUCCESS',
    result: asRecord(r.kycResult),
    code: asString(r.responseCode) ?? asString(err.responseCode),
    message: asString(r.message) ?? asString(err.message),
    txn: asString(r.decentroTxnId),
  };
}

/* ------------------------------ PAN (PAN_COMPARE) ------------------------------ */

export function parsePanCompare(data: unknown, pan: string, now: Date): CompositeFragment {
  const e = kycEnvelope(data);
  const idStatus = asString(e.result.idStatus)?.toUpperCase() ?? null;
  const valid = e.ok && !!idStatus && /VALID/.test(idStatus) && !/INVALID/.test(idStatus);
  return {
    documents: {
      pan: {
        number: pan.toUpperCase(),
        status: !e.ok ? 'NOT_VERIFIED' : valid ? 'VALID' : (idStatus ?? 'UNKNOWN'),
        id_status: idStatus,
        name_match: e.ok ? bool(e.result.nameMatching) : null,
        dob_match: e.ok ? bool(e.result.dobMatching) : null,
        verification_code: e.code,
        verification_message: e.message,
        reference: e.txn,
        source: 'PAN',
        last_updated: now.toISOString(),
      },
    },
  };
}

/* ------------------------------ GSTIN ------------------------------ */

export function parseGstin(data: unknown, gstin: string, now: Date): CompositeFragment {
  const e = kycEnvelope(data);
  const r = e.result;
  return {
    documents: {
      gstin: {
        number: asString(pick(r, 'gstin', 'idNumber')) ?? gstin.toUpperCase(),
        name: pick(r, 'legalName', 'legalNameOfBusiness', 'lgnm', 'tradeName'),
        trade_name: pick(r, 'tradeName', 'tradeNam', 'tradeNameOfBusiness'),
        status: e.ok ? (pick(r, 'gstnStatus', 'gstinStatus', 'status', 'sts')?.toUpperCase() ?? 'UNKNOWN') : 'NOT_VERIFIED',
        type: pick(r, 'constitutionOfBusiness', 'ctb'),
        taxpayer_type: pick(r, 'taxpayerType', 'dty'),
        state: pick(r, 'stateJurisdiction', 'state', 'stj'),
        issued_at: dmyToIso(pick(r, 'dateOfRegistration', 'registrationDate', 'rgdt')),
        cancelled_at: dmyToIso(pick(r, 'dateOfCancellation', 'cancellationDate', 'cxdt')),
        verification_code: e.code,
        verification_message: e.message,
        last_updated: now.toISOString(),
        source: 'PROVIDER',
      },
    },
  };
}

/* ------------------------------ Bank account (v3 penny drop) ------------------------------ */

export function parseBankValidation(data: unknown, account: { number: string; ifsc: string }, now: Date): CompositeFragment {
  const r = asRecord(data);
  const d = asRecord(r.data);
  const status = asString(d.account_status)?.toLowerCase() ?? null;
  const ok = asString(r.api_status)?.toUpperCase() === 'SUCCESS' && (status === 'valid' || status === 'nre_account');
  return {
    bank_accounts: [
      {
        account_number: account.number,
        ifsc: account.ifsc.toUpperCase(),
        name_on_account: ok ? asString(d.beneficiary_name) : null,
        verified: ok,
        account_status: status?.toUpperCase() ?? null,
        name_match_percentage: asNumber(d.name_match_percentage),
        source: 'BANK',
        verification_code: asString(r.response_key),
        verification_message: asString(d.validation_message) ?? asString(r.message),
        reference: asString(d.bank_reference_number) ?? asString(r.decentro_txn_id),
        last_updated: now.toISOString(),
      },
    ],
  };
}

/* ------------------------------ Credit report (summary) ------------------------------ */

/** Decentro's bureau summary (Equifax CCR layout). Only the score and counts are kept; the raw report is not stored. */
export function parseCreditSummary(data: unknown, now: Date): CompositeFragment {
  const r = asRecord(data);
  const ccr = asRecord(asRecord(r.data).cCRResponse);
  const report = asRecord(asArray(ccr.cIRReportDataLst)[0]);
  const err = asRecord(report.error);
  if (asString(err.errorDesc)) return { credit: { score: null, bureau: 'EQUIFAX (via Decentro)', status: 'NOT_FOUND', message: asString(err.errorDesc), retrieved_at: now.toISOString() } };
  const crd = asRecord(report.cIRReportData);
  const scores = asArray(crd.scoreDetails).map(asRecord);
  const score = scores.map((s) => asNumber(s.value)).find((n) => n !== null && n > 0) ?? null;
  const summary = asRecord(asRecord(crd.retailAccountsSummary));
  const enquiries = asRecord(crd.enquirySummary);
  return {
    credit: {
      score,
      bureau: 'EQUIFAX (via Decentro)',
      score_date: asString(pick(asRecord(report.inquiryResponseHeader), 'date', 'reportDate')) ?? now.toISOString().slice(0, 10),
      active_loans: asNumber(summary.noOfActiveAccounts),
      total_outstanding: asNumber(summary.totalBalanceAmount),
      delinquencies: asNumber(summary.noOfPastDueAccounts),
      enquiries_last_12m: asNumber(enquiries.past12Months),
      report_reference: asString(asRecord(r.data).reportOrderNumber),
      retrieved_at: now.toISOString(),
    },
  };
}

/* ------------------------------ Provider ------------------------------ */

export const decentroProvider: VerificationProvider = {
  key: 'decentro',
  name: 'Decentro',
  catalogIds: ['1.10', '1.11', '3.5', '5.9'],
  envVars: ['DECENTRO_CLIENT_ID', 'DECENTRO_CLIENT_SECRET'],
  checks: ['PAN', 'BANK_ACCOUNT', 'GST', 'CREDIT_REPORT'],
  requires: (check: CheckKey) =>
    check === 'PAN' ? ['pan', 'fullName'] : check === 'BANK_ACCOUNT' ? ['bankAccount'] : check === 'GST' ? ['gstin'] : ['pan', 'fullName', 'mobile'],
  async run(check: CheckKey, inputs: VerificationInputs, ctx) {
    assertInputs(this, check, inputs);
    const base = decentroBase(ctx.env);
    const reference_id = decentroReference(ctx.reference);
    const opts = { provider: 'decentro', fetchImpl: ctx.fetchImpl, timeoutMs: 30_000 };

    if (check === 'PAN' || check === 'GST') {
      const isPan = check === 'PAN';
      const body: Record<string, unknown> = {
        reference_id,
        document_type: isPan ? 'PAN_COMPARE' : 'GSTIN',
        id_number: (isPan ? inputs.pan! : inputs.gstin!).toUpperCase(),
        consent: 'Y',
        consent_purpose: CONSENT_PURPOSE,
      };
      if (isPan) {
        body.name = inputs.fullName;
        if (inputs.dob) body.dob = inputs.dob;
      }
      // Decentro answers business failures (invalid PAN etc.) with 4xx and a FAILURE envelope; keep those as results.
      let data: unknown;
      try {
        data = (await httpRequest(`${base}/kyc/public_registry/validate`, { ...opts, headers: headers(ctx.env, 'KYC'), body, retries: 1 })).data;
      } catch (e) {
        const b = e instanceof HttpError ? asRecord(e.body) : {};
        // Provider downtime (E00045 error_provider_error) is an outage, not a verification result.
        const outage = asString(b.responseKey) === 'error_provider_error' || asString(asRecord(b.error).responseCode) === 'E00045';
        const businessFailure = e instanceof HttpError && [400, 404, 422].includes(e.status) && asString(b.status)?.toUpperCase() === 'FAILURE' && !outage;
        if (!businessFailure) throw e;
        data = e.body;
      }
      return isPan ? parsePanCompare(data, inputs.pan!, ctx.now) : parseGstin(data, inputs.gstin!, ctx.now);
    }

    if (check === 'BANK_ACCOUNT') {
      const acct = inputs.bankAccount!;
      const consumerUrn = ctx.env.DECENTRO_CONSUMER_URN?.trim();
      if (!consumerUrn) throw new Error('Decentro bank check needs DECENTRO_CONSUMER_URN (the consumer URN from the Decentro dashboard).');
      const res = await httpRequest(`${base}/v3/banking/money_transfer/validate_bank_account`, {
        ...opts,
        headers: headers(ctx.env, 'CORE_BANKING'),
        body: {
          reference_id,
          purpose_message: 'Bank account verification for client KYC',
          consumer_urn: consumerUrn,
          validation_type: 'pennydrop',
          perform_name_match: !!inputs.fullName,
          beneficiary_details: { account_number: acct.number, ifsc: acct.ifsc.toUpperCase(), ...(inputs.fullName ? { name: inputs.fullName } : {}) },
        },
        retries: 0, // penny drop moves money; never retry automatically
      });
      return parseBankValidation(res.data, acct, ctx.now);
    }

    // CREDIT_REPORT: a paid bureau pull; staff-triggered only, never retried.
    const purpose = ctx.env.DECENTRO_CREDIT_INQUIRY_PURPOSE?.trim();
    if (!purpose) throw new Error('Decentro credit report is off: set DECENTRO_CREDIT_INQUIRY_PURPOSE to the inquiry purpose agreed with Decentro.');
    const mobile = tenDigitMobile(inputs.mobile);
    if (!mobile) throw new Error('The mobile number on file is not a valid Indian mobile number.');
    const res = await httpRequest(`${base}/v2/financial_services/credit_bureau/credit_report/summary`, {
      ...opts,
      headers: headers(ctx.env, null),
      body: {
        reference_id,
        consent: true,
        consent_purpose: CONSENT_PURPOSE,
        name: inputs.fullName!.slice(0, 40),
        mobile,
        inquiry_purpose: purpose,
        document_type: 'PAN',
        document_id: inputs.pan!.toUpperCase(),
        ...(inputs.dob ? { date_of_birth: inputs.dob } : {}),
      },
      retries: 0,
    });
    return parseCreditSummary(res.data, ctx.now);
  },
};
