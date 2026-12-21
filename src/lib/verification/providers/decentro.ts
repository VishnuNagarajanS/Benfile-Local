/**
 * Decentro (catalogue D.1 - D.5): PAN, bank account, GSTIN, credit report and employment through one account.
 *
 * Docs read (public, docs.decentro.tech/reference):
 *   PAN    POST /kyc/public_registry/validate  document_type PAN_COMPARE  -> kycResult { idStatus, nameMatching, dobMatching }
 *   GSTIN  POST /kyc/public_registry/validate  document_type GSTIN        -> kycResult { legalName, tradeName, gstnStatus, ... }
 *   Bank   POST /v3/banking/money_transfer/validate_bank_account          -> data { account_status, beneficiary_name, name_match_percentage }
 *   Credit POST /v2/financial_services/credit_bureau/credit_report/summary -> data.cCRResponse.cIRReportDataLst[0].cIRReportData
 *   DigiLocker (client-initiated, portal): POST /v2/kyc/digilocker/initiate_session -> data.authorizationUrl;
 *          after the redirect: POST /v2/kyc/digilocker/eaadhaar and /v2/kyc/digilocker/issued_files
 *          with initial_decentro_transaction_id = the session's decentroTxnId.
 *   EPFO   POST /v2/bytes/mobile_to_epfo  { mobile }  -> data { individual, uan[], uanDetails{ <uan>: {...} } }
 *          (docs.decentro.tech/reference/mobile-to-epfo; not found = status SUCCESS + responseKey error_no_record_found)
 * Auth: headers client_id + client_secret. Staging host unless DECENTRO_ENV=production.
 * HTTP 200 does not mean success: status / account_status / the bureau error block decide.
 * Penny drop and bureau pulls cost money, so they are never retried automatically.
 */
import { asArray, asRecord, asString, HttpError, httpRequest, pick, setRateLimit } from '@/lib/integrations/http';
import { digilockerFragment, parseIssued } from './digilocker';
import type { Env } from '@/lib/integrations/catalog';
import { assertInputs, MissingInputError, type CheckKey, type CompositeFragment, type VerificationInputs, type VerificationProvider } from '../types';
import { dmyToIso, tenDigitMobile } from '../merge';

setRateLimit('decentro', 60);

export const DECENTRO_HOSTS = { staging: 'https://in.staging.decentro.tech', production: 'https://in.decentro.tech' } as const;
export const decentroHost = (env: Env) => (env.DECENTRO_ENV?.trim().toLowerCase() === 'production' ? DECENTRO_HOSTS.production : DECENTRO_HOSTS.staging);
/** Decentro issues one secret per module: KYC (PAN, GST, DigiLocker, Bytes) and Core Banking (bank account check, with the bank provider secret). */
type DecentroModule = 'kyc' | 'banking';
const headers = (env: Env, module: DecentroModule = 'kyc') => {
  const h: Record<string, string> = { client_id: env.DECENTRO_CLIENT_ID!.trim(), client_secret: env.DECENTRO_CLIENT_SECRET!.trim() };
  // DECENTRO_CORE_BANKING_MODULE_SECRET is accepted as another name for the Core Banking secret.
  const moduleSecret = (module === 'banking' ? env.DECENTRO_BANKING_MODULE_SECRET || env.DECENTRO_CORE_BANKING_MODULE_SECRET : env.DECENTRO_KYC_MODULE_SECRET)?.trim();
  if (moduleSecret) h.module_secret = moduleSecret;
  if (module === 'banking' && env.DECENTRO_PROVIDER_SECRET?.trim()) h.provider_secret = env.DECENTRO_PROVIDER_SECRET.trim();
  return h;
};

/** Decentro requires a consent purpose longer than 20 characters. */
// Decentro rejects special characters (. , @ # ...) in purpose fields
const CONSENT_PURPOSE = 'Client KYC verification with consent'; // max 50 characters

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : typeof v === 'string' ? (/^(true|y|yes)$/i.test(v) ? true : /^(false|n|no)$/i.test(v) ? false : null) : null);
/** Reference ids go to Decentro; keep them free of personal data and within length limits. */
const ref = (ctx: { reference: string }, suffix: string) => `${ctx.reference}-${suffix}-${Date.now().toString(36)}`.slice(0, 64);

/* ------------------------------ PAN ------------------------------ */

/** Same words in any order, ignoring case, dots and extra spaces ("ESWARAN NALLUSAMY" = "Nallusamy Eswaran"). */
export function sameName(a: string | null | undefined, b: string | null | undefined): boolean | null {
  const words = (v: string | null | undefined) => (v ?? '').toUpperCase().replace(/[^A-Z ]+/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
  const x = words(a), y = words(b);
  return x && y ? x === y : null;
}

/** PAN_COMPARE gives nameMatching/dobMatching; the basic PAN check gives the name on the PAN, compared here with the name we hold. */
export function parsePan(data: unknown, pan: string, now: Date, expectedName?: string | null): CompositeFragment {
  const r = asRecord(data);
  const k = asRecord(r.kycResult);
  const ok = asString(r.status)?.toUpperCase() === 'SUCCESS';
  const idStatus = asString(k.idStatus);
  const nameOnPan = asString(k.name);
  return {
    documents: {
      pan: {
        number: pan.toUpperCase(),
        status: !ok ? 'NOT_VERIFIED' : idStatus && /VALID/i.test(idStatus) && !/INVALID/i.test(idStatus) ? 'VALID' : (idStatus?.toUpperCase() ?? 'UNKNOWN'),
        id_status: idStatus,
        name_match: k.nameMatching !== undefined ? bool(k.nameMatching) : sameName(nameOnPan, expectedName),
        dob_match: bool(k.dobMatching),
        ...(nameOnPan ? { name_on_pan: nameOnPan } : {}),
        ...(asString(k.category) ? { category: asString(k.category) } : {}),
        source: 'PAN',
        reference: asString(r.decentroTxnId),
        last_updated: now.toISOString(),
      },
    },
  };
}

/* ------------------------------ GSTIN ------------------------------ */

export function parseGstin(data: unknown, gstin: string, now: Date): CompositeFragment {
  const r = asRecord(data);
  const k = asRecord(r.kycResult);
  const ok = asString(r.status)?.toUpperCase() === 'SUCCESS';
  return {
    documents: {
      gstin: {
        number: asString(k.gstin) ?? gstin.toUpperCase(),
        name: asString(k.legalName) ?? asString(k.tradeName),
        trade_name: asString(k.tradeName),
        status: ok ? (asString(k.gstnStatus)?.toUpperCase() ?? null) : 'NOT_VERIFIED',
        type: asString(k.constitutionOfBusiness),
        taxpayer_type: asString(k.taxpayerType),
        state: asString(k.stateJurisdiction),
        issued_at: dmyToIso(asString(k.registrationDate)),
        nature_of_business: asArray(k.natureOfBusiness).map(asString).filter(Boolean),
        principal_place: asString(k.principalPlaceOfBusiness),
        last_updated: now.toISOString(),
        source: 'PROVIDER',
      },
    },
  };
}

/* ------------------------------ Bank account ------------------------------ */

export function parseBankValidation(data: unknown, account: { number: string; ifsc: string }, now: Date): CompositeFragment {
  const r = asRecord(data);
  const d = asRecord(r.data);
  const status = asString(d.account_status)?.toLowerCase() ?? null;
  const valid = status === 'valid' || status === 'nre_account';
  return {
    bank_accounts: [
      {
        account_number: account.number,
        ifsc: account.ifsc.toUpperCase(),
        name_on_account: valid ? asString(d.beneficiary_name) : null,
        verified: status === 'inconclusive' || status === null ? null : valid,
        name_match_percentage: num(d.name_match_percentage),
        source: 'BANK',
        verification_code: asString(pick(r, 'response_key', 'responseKey')),
        verification_message: asString(d.validation_message) ?? asString(r.message),
        account_status: status,
        reference: asString(d.bank_reference_number) ?? asString(pick(r, 'decentro_txn_id', 'decentroTxnId')),
        last_updated: now.toISOString(),
      },
    ],
  };
}

/* ------------------------------ Credit report ------------------------------ */

const SECURED = /HOUSING|HOME|PROPERTY|AUTO|VEHICLE|GOLD|SECURED|SHARES|SECURITIES|DEPOSIT|TWO.?WHEELER|TRACTOR|COMMERCIAL VEHICLE/i;
const CARD = /CREDIT CARD|CARD/i;

export function parseCreditReport(data: unknown, now: Date): CompositeFragment {
  const r = asRecord(data);
  const first = asRecord(asArray(asRecord(asRecord(r.data).cCRResponse).cIRReportDataLst)[0]);
  const err = asRecord(first.error);
  const rep = asRecord(first.cIRReportData);
  if (!Object.keys(rep).length) {
    const desc = asString(err.errorDesc) ?? asString(r.message) ?? 'No credit report returned';
    return { credit: { score: null, bureau: 'Equifax (Decentro)', not_found: true, note: desc, retrieved_at: now.toISOString() } };
  }
  const score = num(asRecord(asArray(rep.scoreDetails)[0]).value);
  const s = asRecord(rep.retailAccountsSummary);
  const enq = asRecord(rep.enquirySummary);
  const accounts = asArray(rep.retailAccountDetails).map(asRecord).map((a) => {
    const type = asString(a.accountType) ?? 'UNKNOWN';
    return {
      accountType: type,
      secured: SECURED.test(type) ? true : CARD.test(type) ? false : null,
      lender: asString(a.institution),
      openedAt: asString(pick(a, 'dateOpened', 'openDate')),
      closedAt: asString(pick(a, 'dateClosed', 'closeDate')),
      status: asString(a.accountStatus),
      sanctioned: num(pick(a, 'sanctionAmount', 'highCredit')),
      outstanding: num(a.balance),
      overdue: num(a.pastDueAmount),
    };
  });
  const open = accounts.filter((a) => !a.closedAt && !/CLOSED/i.test(a.status ?? ''));
  const cardLimit = num(s.totalCreditLimit);
  const cardBalance = open.filter((a) => CARD.test(a.accountType)).reduce((t, a) => t + (a.outstanding ?? 0), 0);
  return {
    credit: {
      score,
      bureau: 'Equifax (Decentro)',
      score_date: now.toISOString().slice(0, 10),
      accounts,
      enquiries: asArray(rep.enquiries).map(asRecord).map((e) => ({ kind: 'ENQUIRY', date: asString(e.date), lender: asString(e.institution), amount: num(e.amount), detail: asString(pick(e, 'requestPurpose', 'purpose')) })),
      active_loans: num(s.noOfActiveAccounts),
      secured_loans: open.filter((a) => a.secured === true).length,
      unsecured_loans: open.filter((a) => a.secured === false && !CARD.test(a.accountType)).length,
      credit_cards: open.filter((a) => CARD.test(a.accountType)).length,
      total_outstanding: num(s.totalBalanceAmount),
      utilization: cardLimit ? Math.round((cardBalance / cardLimit) * 100) : null,
      enquiries_last_12m: num(enq.past12Months),
      delinquencies: num(s.noOfPastDueAccounts),
      write_offs: num(s.noOfWriteOffs),
      total_past_due: num(s.totalPastDue),
      reference: asString(r.decentroTxnId),
      retrieved_at: now.toISOString(),
    },
  };
}

/* ------------------------------ Employment (mobile to EPFO) ------------------------------ */

/** One employment record per UAN; uanDetails is keyed by the UAN itself. */
export function parseMobileToEpfo(data: unknown, now: Date): CompositeFragment {
  const r = asRecord(data);
  const d = asRecord(r.data);
  const key = asString(pick(r, 'responseKey', 'response_key'));
  const details = asRecord(d.uanDetails);
  const uans = [...new Set([...asArray(d.uan).map(asString), ...Object.keys(details)].filter((u): u is string => !!u))];
  if (key === 'error_no_record_found' || !uans.length) {
    return { employment: { uan: null, uan_lookup: 'NO_UAN_FOR_MOBILE', note: asString(r.message), retrieved_at: now.toISOString(), source: 'UAN' } };
  }
  const person = asRecord(d.individual);
  const history = uans
    .map((u) => ({ u, x: asRecord(details[u]) }))
    .filter(({ x }) => asString(x.establishmentName))
    .map(({ u, x }) => {
      const exit = asString(x.dateOfExit) || null;
      const employed = bool(x.is_employed);
      return {
        employer_name: asString(x.establishmentName),
        establishment_id: asString(x.establishmentId),
        member_id: asString(x.memberId),
        uan: u,
        joining_date: dmyToIso(asString(x.dateOfJoining) || null),
        exit_date: dmyToIso(exit),
        leave_reason: asString(x.leaveReason) || null,
        status: employed === true ? 'CURRENT' : employed === false || exit ? 'EXITED' : 'UNKNOWN',
      };
    })
    // Current employer first, then the most recent joining date.
    .sort((a, b) => (a.status === 'CURRENT' ? -1 : 0) - (b.status === 'CURRENT' ? -1 : 0) || (b.joining_date ?? '').localeCompare(a.joining_date ?? ''));
  return {
    employment: {
      uan: uans[0],
      all_uans: uans,
      member_id: history[0]?.member_id ?? null,
      employee_name_on_record: asString(person.name),
      aadhaar_verification_status: asString(person.aadhaar_verification_status),
      history,
      reference: asString(r.decentroTxnId),
      retrieved_at: now.toISOString(),
      source: 'UAN',
    },
  };
}

/* ------------------------------ DigiLocker (client-initiated) ------------------------------ */

export const decentroConfigured = (env: Env) => !!env.DECENTRO_CLIENT_ID?.trim() && !!env.DECENTRO_CLIENT_SECRET?.trim();

/** Start a DigiLocker session; the person signs in on DigiLocker and is sent back to redirectUrl. */
export async function startDecentroDigilocker(env: Env, o: { redirectUrl: string; reference: string }, fetchImpl?: typeof fetch): Promise<{ txnId: string; url: string }> {
  // Decentro's gateway answers a bare 403 to a localhost redirect, so say why instead of sending it.
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(o.redirectUrl)) {
    throw new Error('Decentro DigiLocker needs a public https callback; it refuses localhost. Set BENFILE_PUBLIC_URL to a public address (deployed site or tunnel) to test it.');
  }
  const res = await httpRequest(`${decentroHost(env)}/v2/kyc/digilocker/initiate_session`, {
    provider: 'decentro',
    headers: headers(env),
    body: { reference_id: `${o.reference}-dl-${Date.now().toString(36)}`.slice(0, 64), consent: true, consent_purpose: CONSENT_PURPOSE, redirect_url: o.redirectUrl },
    fetchImpl,
    retries: 0,
  });
  const r = asRecord(res.data);
  const txnId = asString(r.decentroTxnId);
  const url = asString(asRecord(r.data).authorizationUrl);
  if (!txnId || !url) throw new Error(`Decentro DigiLocker did not return a session${asString(r.message) ? `: ${asString(r.message)}` : ''}`);
  return { txnId, url };
}

/** e-Aadhaar JSON -> the same shape the DigiLocker XML reader produces. */
export function parseDecentroEAadhaar(data: unknown) {
  const d = asRecord(asRecord(data).data);
  const poi = asRecord(d.proofOfIdentity);
  const poa = asRecord(d.proofOfAddress);
  const last4 = asString(d.aadhaarUid)?.replace(/\D/g, '').slice(-4) ?? null;
  const line = ['house', 'street', 'landmark', 'locality', 'vtc', 'subDistrict', 'district', 'state', 'pincode'].map((k) => asString(poa[k])).filter(Boolean).join(', ');
  const dob = asString(poi.dob);
  return {
    maskedNumber: last4 && last4.length === 4 ? `XXXX-XXXX-${last4}` : null,
    name: asString(poi.name),
    dob: dob ? dmyToIso(dob) : null,
    gender: asString(poi.gender),
    address: line ? { line, city: asString(poa.vtc) ?? asString(poa.district), state: asString(poa.state), pin: asString(poa.pincode) } : null,
  };
}

/** After the redirect: exchange the DigiLocker code (when present), then fetch e-Aadhaar and issued documents. */
export async function fetchDecentroDigilocker(env: Env, txnId: string, now: Date, fetchImpl?: typeof fetch, code?: string | null): Promise<CompositeFragment> {
  const host = decentroHost(env);
  const body = (s: string) => ({ reference_id: `${txnId}-${s}-${Date.now().toString(36)}`.slice(0, 64), initial_decentro_transaction_id: txnId, consent: true, consent_purpose: CONSENT_PURPOSE });
  if (code?.trim()) {
    await httpRequest(`${host}/v2/kyc/digilocker/access_token/code`, { provider: 'decentro', headers: headers(env), body: { ...body('tok'), digilocker_code: code.trim() }, fetchImpl, retries: 0, timeoutMs: 30_000 });
  }
  let aadhaar: ReturnType<typeof parseDecentroEAadhaar> | null = null;
  try {
    const res = await httpRequest(`${host}/v2/kyc/digilocker/eaadhaar`, { provider: 'decentro', headers: headers(env), body: body('aa'), fetchImpl, retries: 0, timeoutMs: 30_000 });
    aadhaar = parseDecentroEAadhaar(res.data);
  } catch (e) {
    // 404 = no Aadhaar linked to this DigiLocker account; anything else is a real failure.
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  }
  const filesRes = await httpRequest(`${host}/v2/kyc/digilocker/issued_files`, { provider: 'decentro', headers: headers(env), body: body('files'), fetchImpl, retries: 0, timeoutMs: 30_000 });
  const issued = parseIssued({ items: asArray(asRecord(filesRes.data).data) });
  if (!aadhaar?.maskedNumber && !issued.length) throw new Error('DigiLocker returned no documents - the sign-in may not have been completed');
  const token = { accessToken: '', name: aadhaar?.name ?? null, dob: aadhaar?.dob ?? null, gender: aadhaar?.gender ?? null, eaadhaar: !!aadhaar?.maskedNumber, digilockerId: null };
  const fragment = digilockerFragment(token, issued, aadhaar, now);
  (fragment.digilocker as Record<string, unknown>).via = 'Decentro';
  return fragment;
}

/* ------------------------------ Provider ------------------------------ */

export const decentroProvider: VerificationProvider = {
  key: 'decentro',
  name: 'Decentro',
  catalogIds: ['D.1', 'D.2', 'D.3', 'D.4', 'D.5'],
  envVars: ['DECENTRO_CLIENT_ID', 'DECENTRO_CLIENT_SECRET'],
  checks: ['PAN', 'BANK_ACCOUNT', 'GST', 'CREDIT_REPORT', 'EMPLOYMENT'],
  requires(check: CheckKey): Array<keyof VerificationInputs> {
    if (check === 'PAN') return ['pan', 'fullName'];
    if (check === 'BANK_ACCOUNT') return ['bankAccount'];
    if (check === 'GST') return ['gstin'];
    if (check === 'CREDIT_REPORT') return ['fullName', 'mobile', 'pan'];
    if (check === 'EMPLOYMENT') return ['mobile'];
    return [];
  },
  async run(check, inputs, ctx) {
    assertInputs(this, check, inputs);
    const base = decentroHost(ctx.env);
    const h = headers(ctx.env);

    if (check === 'PAN') {
      const pan = inputs.pan!.toUpperCase();
      const call = (documentType: 'PAN_COMPARE' | 'PAN', tag: string) =>
        httpRequest(`${base}/kyc/public_registry/validate`, {
          provider: 'decentro',
          headers: h,
          body: { reference_id: ref(ctx, tag), document_type: documentType, id_number: pan, ...(documentType === 'PAN_COMPARE' ? { name: inputs.fullName, dob: inputs.dob ?? undefined } : {}), consent: 'Y', consent_purpose: CONSENT_PURPOSE },
          fetchImpl: ctx.fetchImpl,
          retries: 0,
        });
      try {
        return parsePan((await call('PAN_COMPARE', 'pan')).data, pan, ctx.now, inputs.fullName);
      } catch (e) {
        // PAN_COMPARE's source is sometimes down (422 error_provider_error): fall back to the basic PAN check and match the name here
        if (!(e instanceof HttpError) || e.status !== 422) throw e;
        return parsePan((await call('PAN', 'pan2')).data, pan, ctx.now, inputs.fullName);
      }
    }

    if (check === 'GST') {
      const res = await httpRequest(`${base}/kyc/public_registry/validate`, {
        provider: 'decentro',
        headers: h,
        body: { reference_id: ref(ctx, 'gst'), document_type: 'GSTIN', id_number: inputs.gstin!.toUpperCase(), consent: 'Y', consent_purpose: CONSENT_PURPOSE },
        fetchImpl: ctx.fetchImpl,
      });
      return parseGstin(res.data, inputs.gstin!, ctx.now);
    }

    if (check === 'BANK_ACCOUNT') {
      const acct = inputs.bankAccount!;
      // The URN must be a consumer created in the Decentro dashboard; any other value is rejected (error_invalid_consumer_urn).
      const consumerUrn = ctx.env.DECENTRO_CONSUMER_URN?.trim();
      if (!consumerUrn) throw new Error('Decentro bank check needs DECENTRO_CONSUMER_URN (the consumer URN from the Decentro dashboard).');
      const res = await httpRequest(`${base}/v3/banking/money_transfer/validate_bank_account`, {
        provider: 'decentro',
        headers: headers(ctx.env, 'banking'),
        body: {
          reference_id: ref(ctx, 'bav'),
          purpose_message: 'Client bank account verification',
          consumer_urn: consumerUrn,
          validation_type: ctx.env.DECENTRO_BAV_TYPE?.trim() || 'hybrid',
          perform_name_match: !!inputs.fullName,
          beneficiary_details: { account_number: acct.number, ifsc: acct.ifsc.toUpperCase(), ...(inputs.fullName ? { name: inputs.fullName } : {}) },
        },
        fetchImpl: ctx.fetchImpl,
        retries: 0, // penny drop moves money; never retry automatically
      });
      return parseBankValidation(res.data, acct, ctx.now);
    }

    if (check === 'CREDIT_REPORT') {
      const res = await httpRequest(`${base}/v2/financial_services/credit_bureau/credit_report/summary`, {
        provider: 'decentro',
        headers: h,
        body: {
          reference_id: ref(ctx, 'cr'),
          consent: true,
          consent_purpose: CONSENT_PURPOSE,
          name: inputs.fullName!.slice(0, 40),
          mobile: inputs.mobile!.replace(/\D/g, '').slice(-10),
          inquiry_purpose: ctx.env.DECENTRO_CREDIT_INQUIRY_PURPOSE?.trim() || 'Other',
          document_type: 'PAN',
          document_id: inputs.pan!.toUpperCase(),
          ...(inputs.dob ? { date_of_birth: inputs.dob } : {}),
          ...(inputs.address?.pincode ? { pincode: inputs.address.pincode, address: inputs.address.line, address_type: 'H' } : {}),
        },
        fetchImpl: ctx.fetchImpl,
        retries: 0, // every pull is billed and shows as an enquiry on the person's report
        timeoutMs: 30_000,
      });
      return parseCreditReport(res.data, ctx.now);
    }

    if (check === 'EMPLOYMENT') {
      const mobile = tenDigitMobile(inputs.mobile);
      if (!mobile) throw new MissingInputError(['mobile (10-digit Indian number)']);
      const res = await httpRequest(`${base}/v2/bytes/mobile_to_epfo`, {
        provider: 'decentro',
        headers: h,
        // purpose: 20 - 50 characters per the docs
        body: { reference_id: ref(ctx, 'epfo'), consent: true, purpose: 'Client employment verification with consent', mobile },
        fetchImpl: ctx.fetchImpl,
        retries: 0,
        timeoutMs: 30_000,
      });
      return parseMobileToEpfo(res.data, ctx.now);
    }

    throw new Error(`Decentro does not run ${check}`);
  },
};
