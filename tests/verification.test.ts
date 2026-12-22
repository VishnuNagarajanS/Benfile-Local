import { createHash, createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRateLimits } from '@/lib/integrations/http';
import { INTEGRATION_CATALOG, integrationStatus } from '@/lib/integrations/catalog';
import { PRICING } from '@/lib/integrations/pricing';
import { fetchApproval } from '@/lib/integrations/landlens';
import { indiaKycCompositeAdapter } from '@/lib/providers/india-kyc-composite';
import { bearerToken, secretMatches } from '@/lib/db/service';
import { buildCompositePayload, combineInputs, inputsFromComposite, mergeComposite, tenDigitMobile } from '@/lib/verification/merge';
import { checkAvailability, providerFor, VERIFICATION_PROVIDERS } from '@/lib/verification/registry';
import { assertInputs, MissingInputError, type CheckContext, type VerificationInputs } from '@/lib/verification/types';
import { aaFragment, parseAaSession, parseBav, parseSetuEkyc, setuBavProvider } from '@/lib/verification/providers/setu';
import { decentroProvider, fetchDecentroDigilocker, parseBankValidation, parseCreditReport, parseMobileToEpfo, startDecentroDigilocker } from '@/lib/verification/providers/decentro';
import { callbackUrl, digilockerVia, flowConfigured, portalFlowError } from '@/lib/verification/portal-flows';
import { hypervergeProvider, parseVerifyPan } from '@/lib/verification/providers/hyperverge';
import { indiconnectProvider, parseGst, uanHistoryQuery } from '@/lib/verification/providers/indiconnect';
import { mapplsProvider, parseGeocode, resetMapplsToken } from '@/lib/verification/providers/mappls';
import { digilockerAuthorizeUrl, digilockerFragment, eAadhaarXml, parseEAadhaar, parseIssued, parseToken, pkcePair } from '@/lib/verification/providers/digilocker';
import { parseVerifyAccessToken } from '@/lib/verification/providers/msg91';
import { parseCas } from '@/lib/verification/providers/casparser';
import { flowAllowed } from '@/lib/verification/portal-flows';

const NOW = new Date('2026-12-12T00:00:00Z');

type Call = { url: string; init: RequestInit };
function fakeFetch(handler: (url: string, init: RequestInit) => { status?: number; body?: unknown; headers?: Record<string, string> }) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const r = handler(url, init ?? {});
    const body = r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return new Response(body, { status: r.status ?? 200, headers: { 'content-type': 'application/json', ...(r.headers ?? {}) } });
  });
  return { fetchImpl: fn as unknown as typeof fetch, calls };
}
const hdr = (init: RequestInit) => (init.headers ?? {}) as Record<string, string>;
const body = (init: RequestInit) => JSON.parse(String(init.body));

const EMPTY: VerificationInputs = { fullName: null, dob: null, gender: null, pan: null, mobile: null, email: null, uan: null, gstin: null, bankAccount: null, address: null };
const ctx = (env: Record<string, string>, fetchImpl: typeof fetch): CheckContext => ({ env, fetchImpl, now: NOW, reference: 'bf-test' });

beforeEach(() => {
  resetRateLimits();
  resetMapplsToken();
});

describe('composite merge', () => {
  it('merges objects, keeps earlier values the fragment does not set, and replaces array items by identity', () => {
    const base = { personal: { full_name: 'A Kumar', dob: '1990-01-01' }, bank_accounts: [{ account_number: '111', verified: false }, { account_number: '222' }] };
    const out = mergeComposite(base, { personal: { gender: 'M', dob: null }, bank_accounts: [{ account_number: '111', verified: true }] }) as Record<string, any>;
    expect(out.personal).toEqual({ full_name: 'A Kumar', dob: '1990-01-01', gender: 'M' });
    expect(out.bank_accounts).toEqual([{ account_number: '111', verified: true }, { account_number: '222' }]);
  });

  it('produces a payload the composite adapter accepts', () => {
    const raw = buildCompositePayload({ documents: { pan: { number: 'ABCDE1234F', status: 'VALID' } } }, { verificationId: 'bf-1', providerName: 'Test', now: NOW, reference: 'bf-1' });
    expect(indiaKycCompositeAdapter.detect(raw)).toBe(true);
    const { profile } = indiaKycCompositeAdapter.normalize(raw);
    expect(profile.identityDocuments.find((d) => d.docType === 'PAN')?.number).toBe('ABCDE1234F');
  });

  it('reads inputs from an earlier payload and lets declared values win', () => {
    const prev = { verification_id: 'x', data: { personal: { full_name: 'From Run' }, documents: { pan: { number: 'ABCDE1234F' } }, phones: [{ number: '+91 98765 43210' }], bank_accounts: [{ account_number: '123', ifsc: 'HDFC0000001' }], employment: { uan: '100200300400' } } };
    const i = combineInputs({ fullName: 'Declared Name' }, inputsFromComposite(prev));
    expect(i).toMatchObject({ fullName: 'Declared Name', pan: 'ABCDE1234F', uan: '100200300400', bankAccount: { number: '123', ifsc: 'HDFC0000001' } });
    expect(tenDigitMobile(i.mobile)).toBe('9876543210');
  });
});

describe('registry and inputs', () => {
  it('only offers providers whose keys are all set', () => {
    expect(providerFor('BANK_ACCOUNT', {})).toBeNull();
    expect(providerFor('BANK_ACCOUNT', { SETU_CLIENT_ID: 'a', SETU_CLIENT_SECRET: 'b', SETU_BAV_PRODUCT_INSTANCE_ID: 'c' })?.key).toBe('setu-bav');
    const credit = checkAvailability({}).find((r) => r.check === 'CREDIT_REPORT');
    expect(credit).toMatchObject({ provider: null, candidates: ['Decentro'] });
  });

  it('names the missing inputs', () => {
    expect(() => assertInputs(hypervergeProvider, 'PAN', EMPTY)).toThrow(MissingInputError);
    try {
      assertInputs(hypervergeProvider, 'PAN', { ...EMPTY, pan: 'ABCDE1234F' });
    } catch (e) {
      expect((e as MissingInputError).missing).toEqual(['fullName']);
    }
  });

  it('every LIVE_CLIENT catalogue entry is implemented somewhere', () => {
    const covered = new Set([...VERIFICATION_PROVIDERS.flatMap((p) => p.catalogIds), '1.3', '1.4', '1.8', 'D.6', '2.3', '2.4', '2.5', '8.1', '8.2', '8.3', '8.4', '8.5', '8.6', '8.7', '8.9', '9.10', '9.14', '9.15', 'P.1', 'P.2', 'P.3']);
    for (const e of INTEGRATION_CATALOG.filter((x) => x.implementation === 'LIVE_CLIENT')) expect(covered.has(e.id), e.id).toBe(true);
    for (const e of INTEGRATION_CATALOG) expect(PRICING[e.id], e.id).toBeDefined();
  });

  it('keys for a contract-only provider show as webhook ingest, not live', () => {
    const cibil = INTEGRATION_CATALOG.find((e) => e.id === '3.1')!;
    expect(integrationStatus(cibil, { CIBIL_MEMBER_CODE: 'x', CIBIL_API_KEY: 'y' })).toBe('INGEST_ONLY');
  });
});

describe('Setu', () => {
  const env = { SETU_CLIENT_ID: 'cid', SETU_CLIENT_SECRET: 'secret', SETU_BAV_PRODUCT_INSTANCE_ID: 'bav' };

  it('penny drop: sandbox host, Setu headers, no retry, success parsed', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { code: 'BAV00', verification: 'success', data: { name: 'A KUMAR', transactionReference: 'T1', verifiedAt: '2026-12-12T00:00:00Z' } } }));
    const f = await setuBavProvider.run('BANK_ACCOUNT', { ...EMPTY, bankAccount: { number: '1234567890', ifsc: 'abcd0123456' } }, ctx(env, fetchImpl));
    expect(calls[0].url).toBe('https://dg-sandbox.setu.co/api/verify/ban');
    expect(hdr(calls[0].init)).toMatchObject({ 'x-client-id': 'cid', 'x-client-secret': 'secret', 'x-product-instance-id': 'bav' });
    expect(body(calls[0].init)).toEqual({ ifsc: 'ABCD0123456', accountNumber: '1234567890' });
    expect((f.bank_accounts as any[])[0]).toMatchObject({ verified: true, name_on_account: 'A KUMAR', reference: 'T1' });
  });

  it('penny drop: HTTP 200 failure is not treated as verified; 500 is not retried', async () => {
    expect((parseBav({ code: 'BAV01', verification: 'failed', message: 'Invalid account' }, { number: '1', ifsc: 'X' }, NOW).bank_accounts as any[])[0]).toMatchObject({ verified: false, name_on_account: null });
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 500, body: { error: 'x' } }));
    await expect(setuBavProvider.run('BANK_ACCOUNT', { ...EMPTY, bankAccount: { number: '1', ifsc: 'X' } }, ctx(env, fetchImpl))).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('eKYC: only SUCCESS yields data, and only the last 4 Aadhaar digits are kept', () => {
    expect(parseSetuEkyc({ status: 'KYC_REQUESTED' }).fragment).toBeNull();
    const r = parseSetuEkyc({ status: 'SUCCESS', data: { aadhaar: { name: 'A Kumar', dateOfBirth: '01-02-1990', gender: 'M', aadhaarNumber: '123412341234', address: { house: '12', vtc: 'Chennai', state: 'Tamil Nadu', pin: '600001' } } } });
    const docs = (r.fragment!.documents as any).aadhaar;
    expect(docs.masked_number).toBe('XXXX-XXXX-1234');
    expect(JSON.stringify(r.fragment)).not.toContain('123412341234');
    expect((r.fragment!.personal as any).dob).toBe('1990-02-01');
  });

  it('AA session: accounts parsed, FIstatus accepted, masked numbers only', () => {
    const s = parseAaSession({ status: 'COMPLETED', fips: [{ fipID: 'HDFC-FIP', accounts: [{ maskedAccNumber: 'XXXX1234', FIstatus: 'READY', data: { account: { type: 'deposit', profile: { holders: { holder: { name: 'A KUMAR' } } }, summary: { currentBalance: '25000.50', ifscCode: 'HDFC0000001' } } } }] }] });
    expect(s.accounts[0]).toMatchObject({ fipId: 'HDFC-FIP', maskedAccNumber: 'XXXX1234', holderName: 'A KUMAR', currentBalance: 25000.5, status: 'READY' });
    expect((aaFragment(s.accounts, NOW).bank_accounts as any[])[0]).toMatchObject({ account_number: 'XXXX1234', verified: true });
  });
});

describe('HyperVerge', () => {
  it('PAN: legacy verifyPAN contract with DD/MM/YYYY date', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { status: 'success', statusCode: '200', result: { status: 'Active', nameMatch: true, dobMatch: 'yes' } } }));
    const f = await hypervergeProvider.run('PAN', { ...EMPTY, pan: 'abcde1234f', fullName: 'A Kumar', dob: '1990-02-01' }, ctx({ HYPERVERGE_APP_ID: 'id', HYPERVERGE_APP_KEY: 'key' }, fetchImpl));
    expect(calls[0].url).toBe('https://ind-verify.hyperverge.co/api/verifyPAN');
    expect(hdr(calls[0].init)).toMatchObject({ appid: 'id', appkey: 'key' });
    expect(body(calls[0].init)).toEqual({ pan: 'ABCDE1234F', name: 'A Kumar', dob: '01/02/1990' });
    expect((f.documents as any).pan).toMatchObject({ number: 'ABCDE1234F', status: 'ACTIVE', name_match: true, dob_match: true });
  });

  it('PAN: failure envelope is recorded as not verified', () => {
    expect((parseVerifyPan({ status: 'failure', statusCode: '422', error: 'Invalid PAN' }, 'ABCDE1234F', NOW).documents as any).pan.status).toBe('NOT_VERIFIED');
  });
});

describe('Indiconnect', () => {
  const env = { INDICONNECT_APP_ID: 'app', INDICONNECT_SERVICE_KEY: 'sk_live_x', INDICONNECT_AUTH_TOKEN: 'ak:code' };

  it('employment: UAN looked up from mobile, then history fetched', async () => {
    const { fetchImpl, calls } = fakeFetch((_u, init) =>
      String(init.body).includes('EPF UAN Lookup')
        ? { body: { data: { verify: { ok: true, result: { uans: ['100200300400'] } } } } }
        : { body: { data: { verify: { ok: true, result: { uan: '100200300400', name: 'A KUMAR', employment_history: [{ company_name: 'ACME PVT LTD', company_address: 'Chennai' }] } } } } },
    );
    const f = await indiconnectProvider.run('EMPLOYMENT', { ...EMPTY, mobile: '9876543210' }, ctx(env, fetchImpl));
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe('https://api.staging.indiconnect.in/idverifygr/verification');
    expect(hdr(calls[0].init)).toMatchObject({ 'service-key': 'sk_live_x', authorization: 'x-api-access ak:code', myAppId: 'app' });
    expect((f.employment as any)).toMatchObject({ uan: '100200300400', employee_name_on_record: 'A KUMAR', history: [{ employer_name: 'ACME PVT LTD' }] });
  });

  it('GraphQL inputs are quoted safely', () => {
    expect(uanHistoryQuery('1"){x}')).toContain('uan:"1\\"){x}"');
  });

  it('GST parsed into a GSTIN document; provider errors throw', () => {
    const f = parseGst({ data: { gstVerify: { ok: true, result: { gstin: '33ABCDE1234F1Z5', companyName: 'ACME', companyStatus: 'Active', registrationDate: '01/07/2017' } } } }, NOW);
    expect((f.documents as any).gstin).toMatchObject({ number: '33ABCDE1234F1Z5', status: 'ACTIVE', issued_at: '2017-07-01' });
    expect(() => parseGst({ data: { gstVerify: { ok: false, error: 'invalid gstin' } } }, NOW)).toThrow(/invalid gstin/);
  });
});

describe('Mappls', () => {
  it('fetches one OAuth token, reuses it, and records the validation level', async () => {
    const { fetchImpl, calls } = fakeFetch((url) => (url.includes('oauth/token') ? { body: { access_token: 'tok', expires_in: 86400 } } : { body: { validationData: { formattedAddress: '12, Street, Chennai', validationSummary: { validationLevel: 'houseNumber', isAddressComplete: true } } } }));
    const env = { MAPPLS_CLIENT_ID: 'c', MAPPLS_CLIENT_SECRET: 's' };
    const input = { ...EMPTY, address: { line: '12 Street', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' } };
    const f = await mapplsProvider.run('ADDRESS', input, ctx(env, fetchImpl));
    await mapplsProvider.run('ADDRESS', input, ctx(env, fetchImpl));
    expect(calls.filter((c) => c.url.includes('oauth/token'))).toHaveLength(1);
    expect(calls[1].url).toContain('access_token=tok');
    expect((f.addresses as any[])[0]).toMatchObject({ geo_validated: true, geo_validation_level: 'houseNumber' });
  });

  it('is live with only the static REST key and sends it without an OAuth call', async () => {
    const env = { MAPPLS_REST_KEY: 'static-key' };
    expect(providerFor('ADDRESS', env)?.key).toBe('mappls');
    expect(integrationStatus(INTEGRATION_CATALOG.find((e) => e.id === '1.9')!, env)).toBe('LIVE');
    expect(providerFor('ADDRESS', {})).toBeNull();
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { validationData: { validationSummary: { validationLevel: 'street', isAddressComplete: false } } } }));
    const input = { ...EMPTY, address: { line: '12 Street', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' } };
    const f = await mapplsProvider.run('ADDRESS', input, ctx(env, fetchImpl));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).not.toContain('oauth/token');
    expect(calls[0].url).toContain('access_token=static-key');
    expect((f.addresses as any[])[0]).toMatchObject({ geo_validated: false, geo_validation_level: 'street' });
  });

  it('falls back to Geocode when Address Validation is denied, and skips the denied call next time', async () => {
    const env = { MAPPLS_REST_KEY: 'static-key' };
    const { fetchImpl, calls } = fakeFetch((url) =>
      url.includes('addressValidation')
        ? { status: 401, body: { error: 'Api Access Denied' } }
        : { body: { copResults: { geocodeLevel: 'street', confidenceScore: 0.8, pincode: '600018', formattedAddress: 'Anna Salai, Teynampet, Chennai, Tamil Nadu, 600018' } } },
    );
    const input = { ...EMPTY, address: { line: 'Anna Salai, Teynampet', city: 'Chennai', state: 'Tamil Nadu', pincode: '600018' } };
    const f = await mapplsProvider.run('ADDRESS', input, ctx(env, fetchImpl));
    expect(calls.map((c) => c.url.includes('geocode'))).toEqual([false, true]);
    expect((f.addresses as any[])[0]).toMatchObject({ geo_validated: true, geo_validation_method: 'GEOCODE', geo_validation_level: 'street', geo_confidence: 0.8, geo_pincode_match: true });

    await mapplsProvider.run('ADDRESS', input, ctx(env, fetchImpl));
    expect(calls).toHaveLength(3);
    expect(calls[2].url).toContain('/geocode');
  });

  it('does not count a Geocode hit as validated when the PIN code differs or the match is only city-level', () => {
    const input = { line: 'x', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' };
    const pin = parseGeocode({ copResults: { geocodeLevel: 'street', pincode: '600018' } }, input, NOW).addresses as any[];
    expect(pin[0]).toMatchObject({ geo_validated: false, geo_pincode_match: false });
    const city = parseGeocode({ copResults: [{ geocodeLevel: 'city', pincode: '600001' }] }, input, NOW).addresses as any[];
    expect(city[0]).toMatchObject({ geo_validated: false, geo_pincode_match: true });
    expect((parseGeocode({}, input, NOW).addresses as any[])[0].geo_validated).toBeNull();
  });

  it('does not fall back on other errors', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 400, body: { error: 'bad address' } }));
    const input = { ...EMPTY, address: { line: '12 Street', city: 'Chennai', state: null, pincode: null } };
    await expect(mapplsProvider.run('ADDRESS', input, ctx({ MAPPLS_REST_KEY: 'k' }, fetchImpl))).rejects.toThrow(/400/);
    expect(calls).toHaveLength(1);
  });
});

describe('DigiLocker', () => {
  it('PKCE challenge is the S256 of the verifier and goes on the authorize URL', () => {
    const p = pkcePair();
    expect(p.verifier.length).toBeGreaterThanOrEqual(43);
    expect(p.challenge).toBe(createHash('sha256').update(p.verifier).digest('base64url'));
    const u = new URL(digilockerAuthorizeUrl({ DIGILOCKER_CLIENT_ID: 'cid' }, { redirectUri: 'https://x/cb', state: 'st', challenge: p.challenge }));
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('state')).toBe('st');
  });

  it('reads token profile, issued document numbers and e-Aadhaar (masked) into a fragment', () => {
    const tok = parseToken({ access_token: 'a', name: 'A Kumar', dob: '01021990', gender: 'M', eaadhaar: 'Y' });
    expect(tok.dob).toBe('1990-02-01');
    const issued = parseIssued({ items: [{ doctype: 'PANCR', uri: 'in.gov.pan-PANCR-ABCDE1234F', issuer: 'Income Tax Department', date: '01-01-2020' }] });
    expect(issued[0].docNumber).toBe('ABCDE1234F');
    const xml = '<Certificate><CertificateData><KycRes><UidData uid="xxxxxxxx1234"><Poi name="A Kumar" dob="01-02-1990" gender="M"/><Poa house="12" vtc="Chennai" state="Tamil Nadu" pc="600001"/></UidData></KycRes></CertificateData></Certificate>';
    const a = parseEAadhaar(xml);
    expect(a).toMatchObject({ maskedNumber: 'XXXX-XXXX-1234', dob: '1990-02-01', address: { pin: '600001' } });
    const f = digilockerFragment(tok, issued, a, NOW) as any;
    expect(f.documents.pan.number).toBe('ABCDE1234F');
    expect(f.documents.aadhaar.masked_number).toBe('XXXX-XXXX-1234');
  });

  it('rejects e-Aadhaar XML whose HMAC does not match', async () => {
    const xml = '<x/>';
    const good = createHmac('sha256', 'sec').update(xml).digest('base64');
    const ok = fakeFetch(() => ({ body: xml, headers: { hmac: good } }));
    await expect(eAadhaarXml({ DIGILOCKER_CLIENT_SECRET: 'sec' }, 't', ok.fetchImpl)).resolves.toBe(xml);
    const bad = fakeFetch(() => ({ body: xml, headers: { hmac: 'tampered' } }));
    await expect(eAadhaarXml({ DIGILOCKER_CLIENT_SECRET: 'sec' }, 't', bad.fetchImpl)).rejects.toThrow(/HMAC/);
  });
});

describe('portal flow consent', () => {
  const partA = { purpose_code: 'PRELIMINARY_SCREENING', status: 'GRANTED', expires_at: '2027-01-01T00:00:00Z', sources_authorized: ['IDENTITY', 'CONTACT', 'MOBILE'] };
  const partB = { purpose_code: 'KYC_ONBOARDING', status: 'GRANTED', expires_at: '2027-12-01T00:00:00Z', sources_authorized: ['IDENTITY', 'DOCUMENTS', 'BANKING', 'CONTACT'] };
  it('Aadhaar eKYC, DigiLocker and AA need Part B; e-mail OTP works under Part A', () => {
    expect(flowAllowed('setu-ekyc', [partA], NOW)).toBe(false);
    expect(flowAllowed('digilocker', [partA], NOW)).toBe(false);
    expect(flowAllowed('msg91-email', [partA], NOW)).toBe(true);
    expect(flowAllowed('setu-ekyc', [partB], NOW)).toBe(true);
    expect(flowAllowed('setu-aa', [partB], NOW)).toBe(true);
  });
  it('expired or withdrawn consent allows nothing', () => {
    expect(flowAllowed('setu-aa', [{ ...partB, expires_at: '2026-01-01T00:00:00Z' }], NOW)).toBe(false);
    expect(flowAllowed('msg91-email', [{ ...partA, status: 'WITHDRAWN' }], NOW)).toBe(false);
  });
});

describe('MSG91, CASParser, LandLens approval, webhook auth', () => {
  it('MSG91: HTTP 200 error bodies are failures', () => {
    expect(parseVerifyAccessToken({ type: 'success', message: 'a@b.com' })).toEqual({ ok: true, identifier: 'a@b.com', message: 'a@b.com' });
    expect(parseVerifyAccessToken({ type: 'error', message: 'invalid authkey' }).ok).toBe(false);
  });

  it('CASParser: MF schemes, demat holdings, NPS and insurance become holdings; identifiers masked', () => {
    const r = parseCas({
      meta: { cas_type: 'CDSL', statement_period: { to: '2026-11-30' } },
      investor: { name: 'A KUMAR', pan: 'ABCDE1234F' },
      summary: { total_value: 1500000 },
      mutual_funds: [{ folio_number: 'F1', amc: 'HDFC MF', schemes: [{ isin: 'INF1', name: 'HDFC Flexi Cap', type: 'Equity', units: 10, nav: 100, value: 1000 }] }],
      demat_accounts: [{ bo_id: '1208160000001234', dp_name: 'ZERODHA', holdings: { equities: [{ isin: 'INE1', name: 'INFOSYS', value: 50000 }] } }],
      nps: [{ pran: '110012345678', value: 200000 }],
      insurance: { life_insurance_policies: [{ policy_number: 'P99887766', plan_name: 'Term Plan', sum_assured: 10000000 }] },
    });
    expect(r.holdings.map((h) => h.category)).toEqual(['MUTUAL_FUND', 'SECURITY', 'RETIREMENT', 'INSURANCE']);
    expect(r.investorPanLast4).toBe('234F');
    expect(JSON.stringify(r.holdings)).not.toContain('1208160000001234');
    expect(JSON.stringify(r.holdings)).not.toContain('110012345678');
    expect(r.holdings[0].dedupeKey).toBe('cas:mf:F1:INF1');
  });

  it('LandLens approval: documented inputs and a not-approved status are read', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { ok: true, data: { results: [{ department: 'DTCP', approval_no: 'LP/12/2024', status: 'Rejected' }] }, request_id: 'r1' } }));
    const r = await fetchApproval({ apiKey: 'llk_test_x', fetchImpl }, { approvalNumber: 'LP/12/2024', district: 'Chengalpattu' });
    expect(body(calls[0].init)).toEqual({ approval_no: 'LP/12/2024', district: 'Chengalpattu' });
    expect(r).toMatchObject({ approved: false, matches: 1, requestId: 'r1' });
  });

  it('webhook bearer secret is compared in constant time and parsed strictly', () => {
    expect(bearerToken('Bearer abc123')).toBe('abc123');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(secretMatches('abc123', 'abc123')).toBe(true);
    expect(secretMatches('abc124', 'abc123')).toBe(false);
    expect(secretMatches('', 'abc')).toBe(false);
  });
});

describe('blank env vars from .env.example', () => {
  it('fall back to provider defaults instead of an empty URL or dataset', async () => {
    const { composeRegistry } = await import('@/lib/external/live');
    const env = { OPENSANCTIONS_API_KEY: 'k', OPENSANCTIONS_DATASET: '', DILISENSE_API_KEY: 'k', DILISENSE_BASE_URL: '  ', ECOURTS_API_TOKEN: 't', ECOURTS_BASE_URL: '', ECOURTS_SEARCH_PARAM: '' };
    const keys = composeRegistry([], env).map((c) => c.key);
    expect(keys).toEqual(expect.arrayContaining(['opensanctions', 'dilisense', 'ecourts']));
    const { cleanEnv } = await import('@/lib/external/live');
    expect(cleanEnv(env)).toEqual({ OPENSANCTIONS_API_KEY: 'k', DILISENSE_API_KEY: 'k', ECOURTS_API_TOKEN: 't' });
  });
});

describe('MSG91 verify', () => {
  it('confirms with MSG91 first, then falls back to the token claim for the e-mail', async () => {
    const { verifyWidgetToken } = await import('@/lib/verification/providers/msg91');
    const jwt = `x.${Buffer.from(JSON.stringify({ identifier: 'a@b.com' })).toString('base64url')}.sig`;
    const ok = fakeFetch(() => ({ body: { type: 'success', message: 'Verified' } }));
    const v = await verifyWidgetToken({ MSG91_AUTHKEY: 'k' }, jwt, ok.fetchImpl);
    expect(body(ok.calls[0].init)).toEqual({ authkey: 'k', 'access-token': jwt });
    expect(v).toMatchObject({ ok: true, identifier: 'a@b.com' });
    const bad = fakeFetch(() => ({ body: { type: 'error', message: 'invalid token' } }));
    expect(await verifyWidgetToken({ MSG91_AUTHKEY: 'k' }, jwt, bad.fetchImpl)).toMatchObject({ ok: false });
  });
});

describe('run status from single checks', () => {
  it('an e-mail OTP or penny drop alone is PARTIAL; name + identity document is COMPLETED', async () => {
    const { compositeStatus } = await import('@/lib/verification/merge');
    expect(compositeStatus({ emails: [{ email: 'a@b.com', verified: true }] })).toBe('PARTIAL');
    expect(compositeStatus({ personal: { full_name: 'A Kumar' } })).toBe('PARTIAL');
    expect(compositeStatus({ personal: { full_name: 'A Kumar' }, documents: { aadhaar: { masked_number: 'XXXX-XXXX-1234' } } })).toBe('COMPLETED');
    const raw = buildCompositePayload({ emails: [{ email: 'a@b.com', verified: true }] }, { verificationId: 'bf-2', providerName: 'MSG91', now: NOW, reference: 'bf-2' });
    expect(indiaKycCompositeAdapter.normalize(raw).profile.verification.status).toBe('PARTIAL');
  });
});

describe('Decentro', () => {
  const env = { DECENTRO_CLIENT_ID: 'cid', DECENTRO_CLIENT_SECRET: 'secret' };

  it('is the first choice for PAN, bank, GST and credit when configured', () => {
    for (const c of ['PAN', 'BANK_ACCOUNT', 'GST', 'CREDIT_REPORT', 'EMPLOYMENT'] as const) expect(providerFor(c, { ...env, SETU_CLIENT_ID: 'a', SETU_CLIENT_SECRET: 'b', SETU_BAV_PRODUCT_INSTANCE_ID: 'c' })?.key).toBe('decentro');
    expect(providerFor('CREDIT_REPORT', {})).toBeNull();
  });

  it('PAN: staging host, client headers, PAN_COMPARE body, match flags parsed', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { status: 'SUCCESS', kycStatus: 'SUCCESS', kycResult: { idNumber: 'ABCDE1234F', nameMatching: true, dobMatching: false, idStatus: 'EXISTING AND VALID' }, decentroTxnId: 'T1' } }));
    const f = await decentroProvider.run('PAN', { ...EMPTY, pan: 'abcde1234f', fullName: 'A Kumar', dob: '1990-01-01' }, ctx(env, fetchImpl));
    expect(calls[0].url).toBe('https://in.staging.decentro.tech/kyc/public_registry/validate');
    expect(hdr(calls[0].init)).toMatchObject({ client_id: 'cid', client_secret: 'secret' });
    expect(body(calls[0].init)).toMatchObject({ document_type: 'PAN_COMPARE', id_number: 'ABCDE1234F', name: 'A Kumar', dob: '1990-01-01', consent: 'Y' });
    expect(body(calls[0].init).consent_purpose.length).toBeGreaterThan(20);
    expect((f.documents as any).pan).toMatchObject({ number: 'ABCDE1234F', status: 'VALID', name_match: true, dob_match: false });
  });

  it('PAN: when PAN_COMPARE source is down (422), falls back to the basic PAN check and matches the name locally', async () => {
    const { fetchImpl, calls } = fakeFetch((_u, init) =>
      JSON.parse(String(init?.body)).document_type === 'PAN_COMPARE'
        ? { status: 422, body: { status: 'FAILURE', responseKey: 'error_provider_error' } }
        : { body: { status: 'SUCCESS', kycResult: { idNumber: 'ABCPE1234F', idStatus: 'VALID', category: 'INDIVIDUAL OR PERSON', name: 'KUMAR A' }, decentroTxnId: 'T2' } },
    );
    const f = await decentroProvider.run('PAN', { ...EMPTY, pan: 'ABCPE1234F', fullName: 'A. Kumar' }, ctx(env, fetchImpl));
    expect(calls.map((c) => body(c.init).document_type)).toEqual(['PAN_COMPARE', 'PAN']);
    expect(body(calls[1].init).name).toBeUndefined();
    expect((f.documents as any).pan).toMatchObject({ status: 'VALID', name_match: true, name_on_pan: 'KUMAR A', dob_match: null });
  });

  it('production host when DECENTRO_ENV=production; GSTIN parsed', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { status: 'SUCCESS', kycResult: { gstin: '33ABCDE1234F1Z5', legalName: 'ABC PRIVATE LIMITED', tradeName: 'ABC', gstnStatus: 'Active', constitutionOfBusiness: 'Private Limited Company', registrationDate: '04/09/2020', stateJurisdiction: 'Tamil Nadu' } } }));
    const f = await decentroProvider.run('GST', { ...EMPTY, gstin: '33abcde1234f1z5' }, ctx({ ...env, DECENTRO_ENV: 'production' }, fetchImpl));
    expect(calls[0].url).toBe('https://in.decentro.tech/kyc/public_registry/validate');
    expect(body(calls[0].init)).toMatchObject({ document_type: 'GSTIN', id_number: '33ABCDE1234F1Z5' });
    expect((f.documents as any).gstin).toMatchObject({ name: 'ABC PRIVATE LIMITED', status: 'ACTIVE', issued_at: '2020-09-04' });
  });

  it('bank: account_status decides (HTTP 200 + invalid is not verified), never retried', async () => {
    const ok = parseBankValidation({ api_status: 'SUCCESS', data: { account_status: 'valid', beneficiary_name: 'A KUMAR', name_match_percentage: 92, bank_reference_number: 'R1' } }, { number: '123', ifsc: 'abcd0123456' }, NOW);
    expect((ok.bank_accounts as any[])[0]).toMatchObject({ verified: true, name_on_account: 'A KUMAR', name_match_percentage: 92, reference: 'R1', ifsc: 'ABCD0123456' });
    const bad = parseBankValidation({ api_status: 'SUCCESS', data: { account_status: 'invalid' } }, { number: '123', ifsc: 'X' }, NOW);
    expect((bad.bank_accounts as any[])[0]).toMatchObject({ verified: false, name_on_account: null });
    const unsure = parseBankValidation({ api_status: 'SUCCESS', data: { account_status: 'inconclusive' } }, { number: '123', ifsc: 'X' }, NOW);
    expect((unsure.bank_accounts as any[])[0].verified).toBeNull();
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 500, body: {} }));
    const withUrn = { ...env, DECENTRO_CONSUMER_URN: 'URN123', DECENTRO_CORE_BANKING_MODULE_SECRET: 'cbsecret', DECENTRO_PROVIDER_SECRET: 'psecret' };
    await expect(decentroProvider.run('BANK_ACCOUNT', { ...EMPTY, bankAccount: { number: '1', ifsc: 'X' } }, ctx(withUrn, fetchImpl))).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://in.staging.decentro.tech/v3/banking/money_transfer/validate_bank_account');
    expect(body(calls[0].init).consumer_urn).toBe('URN123');
    expect(hdr(calls[0].init)).toMatchObject({ module_secret: 'cbsecret', provider_secret: 'psecret' });
  });

  it('bank: without a consumer URN nothing is sent and the error says what to set', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: {} }));
    await expect(decentroProvider.run('BANK_ACCOUNT', { ...EMPTY, bankAccount: { number: '1', ifsc: 'X' } }, ctx(env, fetchImpl))).rejects.toThrow(/DECENTRO_CONSUMER_URN/);
    expect(calls).toHaveLength(0);
  });

  it('credit: score, summary and accounts reach the credit domain; consumer-not-found is not a zero score', async () => {
    const report = { status: 'SUCCESS', decentroTxnId: 'T9', data: { cCRResponse: { cIRReportDataLst: [{ cIRReportData: {
      scoreDetails: [{ value: '765' }],
      retailAccountsSummary: { noOfActiveAccounts: '2', totalBalanceAmount: '250000', noOfPastDueAccounts: '0', totalCreditLimit: '100000' },
      enquirySummary: { past12Months: '3' },
      retailAccountDetails: [{ institution: 'HDFC', accountType: 'Housing Loan', balance: '200000', sanctionAmount: '500000', accountStatus: 'Current Account', pastDueAmount: '0' }, { institution: 'SBI Card', accountType: 'Credit Card', balance: '50000', accountStatus: 'Current Account' }],
      enquiries: [{ institution: 'ICICI', date: '2026-10-01' }],
    } }] } } };
    const { fetchImpl, calls } = fakeFetch(() => ({ body: report }));
    const f = await decentroProvider.run('CREDIT_REPORT', { ...EMPTY, fullName: 'A Kumar', mobile: '+91 98765 43210', pan: 'abcde1234f' }, ctx(env, fetchImpl));
    expect(calls).toHaveLength(1);
    expect(body(calls[0].init)).toMatchObject({ consent: true, name: 'A Kumar', mobile: '9876543210', document_type: 'PAN', document_id: 'ABCDE1234F', inquiry_purpose: 'Other' });
    expect(f.credit).toMatchObject({ score: 765, active_loans: 2, total_outstanding: 250000, enquiries_last_12m: 3, secured_loans: 1, credit_cards: 1, utilization: 50 });
    const raw = buildCompositePayload(f, { verificationId: 'bf-1', providerName: 'Decentro', now: NOW, reference: 'bf-1' });
    const { profile } = indiaKycCompositeAdapter.normalize(raw);
    expect(profile.credit?.score).toBe(765);
    expect(profile.credit?.accounts).toHaveLength(2);

    const none = parseCreditReport({ status: 'SUCCESS', data: { cCRResponse: { cIRReportDataLst: [{ error: { errorCode: '00', errorDesc: 'Consumer not found in bureau' } }] } } }, NOW);
    expect(none.credit).toMatchObject({ score: null, not_found: true, note: 'Consumer not found in bureau' });
  });

  it('employment: mobile to EPFO, record keyed by UAN reaches the employment domain; not found is explicit', async () => {
    const sample = { decentroTxnId: 'T5', status: 'SUCCESS', responseCode: 'S00000', responseKey: 'success_epfo_details_fetched', data: {
      individual: { gender: 'MALE', date_of_birth: '1991-01-01', name: 'JOHN DOE', mobile: '', aadhaar_verification_status: 'No data found' },
      uan: ['101000000000'],
      uanDetails: { '101000000000': { memberId: 'TNMAS0012345000000123', establishmentId: 'TNMAS0012345000', dateOfExit: '', dateOfJoining: '2019-04-01', leaveReason: '', establishmentName: 'ACME TECH PRIVATE LIMITED', is_employed: true } },
    } };
    const { fetchImpl, calls } = fakeFetch(() => ({ body: sample }));
    const f = await decentroProvider.run('EMPLOYMENT', { ...EMPTY, mobile: '+91 98765 43210' }, ctx(env, fetchImpl));
    expect(calls[0].url).toBe('https://in.staging.decentro.tech/v2/bytes/mobile_to_epfo');
    const b = body(calls[0].init);
    expect(b).toMatchObject({ consent: true, mobile: '9876543210' });
    expect(b.purpose.length).toBeGreaterThanOrEqual(20);
    expect(b.purpose.length).toBeLessThanOrEqual(50);
    expect(f.employment).toMatchObject({ uan: '101000000000', member_id: 'TNMAS0012345000000123', employee_name_on_record: 'JOHN DOE' });
    expect((f.employment as any).history[0]).toMatchObject({ employer_name: 'ACME TECH PRIVATE LIMITED', status: 'CURRENT', joining_date: '2019-04-01', exit_date: null });
    const { profile } = indiaKycCompositeAdapter.normalize(buildCompositePayload(f, { verificationId: 'bf-1', providerName: 'Decentro', now: NOW, reference: 'bf-1' }));
    expect(profile.employment.records[0]).toMatchObject({ status: 'CURRENT', joiningDate: '2019-04-01' });
    expect(profile.employment.records[0].employer.name).toBe('ACME TECH PRIVATE LIMITED');
    expect(profile.employment.epfo?.uan).toBe('101000000000');

    const left = parseMobileToEpfo({ status: 'SUCCESS', data: { uan: ['1'], uanDetails: { '1': { establishmentName: 'OLD CO', dateOfExit: '31/03/2022', is_employed: false } } } }, NOW);
    expect((left.employment as any).history[0]).toMatchObject({ status: 'EXITED', exit_date: '2022-03-31' });
    const none = parseMobileToEpfo({ status: 'SUCCESS', responseCode: 'S00000', message: 'EPFO Details not found.', responseKey: 'error_no_record_found' }, NOW);
    expect(none.employment).toMatchObject({ uan: null, uan_lookup: 'NO_UAN_FOR_MOBILE' });
    await expect(decentroProvider.run('EMPLOYMENT', { ...EMPTY, mobile: '12345' }, ctx(env, fakeFetch(() => ({ body: {} })).fetchImpl))).rejects.toThrow(/mobile/);
  });

  it('DigiLocker: Decentro is used when its keys are set, with state in the callback URL', () => {
    expect(digilockerVia({})).toBeNull();
    expect(flowConfigured('digilocker', {})).toBe(false);
    expect(digilockerVia({ DIGILOCKER_CLIENT_ID: 'a', DIGILOCKER_CLIENT_SECRET: 'b' })).toBe('apisetu');
    expect(digilockerVia({ ...env, DIGILOCKER_CLIENT_ID: 'a', DIGILOCKER_CLIENT_SECRET: 'b' })).toBe('decentro');
    expect(flowConfigured('digilocker', env)).toBe(true);
    expect(callbackUrl('https://x.app/', 'digilocker', 'S1', env)).toBe('https://x.app/api/connect/digilocker/callback?state=S1');
    expect(callbackUrl('https://x.app', 'digilocker', 'S1', { DIGILOCKER_CLIENT_ID: 'a', DIGILOCKER_CLIENT_SECRET: 'b' })).toBe('https://x.app/api/connect/digilocker/callback');
  });

  it('DigiLocker: a localhost callback is refused before calling Decentro (its gateway answers a bare 403)', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: {} }));
    await expect(startDecentroDigilocker(env, { redirectUrl: 'http://localhost:3000/api/connect/digilocker/callback?state=S', reference: 'c1' }, fetchImpl)).rejects.toThrow(/BENFILE_PUBLIC_URL/);
    expect(calls).toHaveLength(0);
  });

  it('portal never shows a raw provider error, only our own plain messages', () => {
    expect(portalFlowError('digilocker', 'decentro responded 403: <html><head><title>403 Forbidden</title>')).toBe('DigiLocker is not available right now. Please try again later, or upload your documents in the Documents section instead.');
    expect(portalFlowError('digilocker', 'Please accept Part B (full verification) first.')).toBe('Please accept Part B (full verification) first.');
    expect(portalFlowError('setu-aa', 'Enter the 10-digit mobile number registered with your bank.')).toMatch(/^Enter the/);
  });

  it('DigiLocker: session start, then e-Aadhaar (masked) + issued PAN become a verified fragment', async () => {
    const start = fakeFetch(() => ({ body: { decentroTxnId: 'TXN1', status: 'SUCCESS', data: { authorizationUrl: 'https://digilocker.example/auth' } } }));
    const r = await startDecentroDigilocker(env, { redirectUrl: 'https://x.app/cb?state=S1', reference: 'client-1' }, start.fetchImpl);
    expect(r).toEqual({ txnId: 'TXN1', url: 'https://digilocker.example/auth' });
    expect(start.calls[0].url).toBe('https://in.staging.decentro.tech/v2/kyc/digilocker/initiate_session');
    expect(body(start.calls[0].init)).toMatchObject({ consent: true, redirect_url: 'https://x.app/cb?state=S1' });

    const { fetchImpl, calls } = fakeFetch((url) =>
      url.endsWith('/eaadhaar')
        ? { body: { status: 'SUCCESS', data: { aadhaarUid: 'xxxxxxxx1234', proofOfIdentity: { name: 'A Kumar', dob: '01-01-1990', gender: 'M' }, proofOfAddress: { house: '1', street: 'MG Road', vtc: 'Chennai', state: 'Tamil Nadu', pincode: '600001' } } } }
        : { body: { status: 'SUCCESS', data: [{ name: 'PAN Verification Record', doctype: 'PANCR', uri: 'in.gov.pan-PANCR-ABCDE1234F', issuer: 'Income Tax Department', date: '01-01-2020' }] } },
    );
    const f = await fetchDecentroDigilocker(env, 'TXN1', NOW, fetchImpl, 'AUTH_CODE_1');
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['code', 'eaadhaar', 'issued_files']);
    expect(body(calls[0].init)).toMatchObject({ initial_decentro_transaction_id: 'TXN1', digilocker_code: 'AUTH_CODE_1', consent: true });
    expect(body(calls[1].init).initial_decentro_transaction_id).toBe('TXN1');
    expect((f.documents as any).aadhaar).toMatchObject({ masked_number: 'XXXX-XXXX-1234', status: 'VERIFIED' });
    expect((f.documents as any).pan).toMatchObject({ number: 'ABCDE1234F', status: 'VERIFIED' });
    expect(f.personal).toMatchObject({ full_name: 'A Kumar', dob: '1990-01-01' });
    expect((f.addresses as any[])[0]).toMatchObject({ type: 'AADHAAR', city: 'Chennai', pin_code: '600001' });
    expect(JSON.stringify(f)).not.toContain('xxxxxxxx1234');
  });

  it('DigiLocker: no Aadhaar linked (404) still records issued documents; nothing at all is a failure', async () => {
    const pan = { body: { data: [{ doctype: 'PANCR', uri: 'in.gov.pan-PANCR-ABCDE1234F' }] } };
    const f = await fetchDecentroDigilocker(env, 'T', NOW, fakeFetch((url) => (url.endsWith('/eaadhaar') ? { status: 404, body: { responseKey: 'error_no_aadhaar_linked' } } : pan)).fetchImpl);
    expect((f.documents as any).aadhaar).toBeUndefined();
    expect((f.documents as any).pan.number).toBe('ABCDE1234F');
    await expect(fetchDecentroDigilocker(env, 'T', NOW, fakeFetch((url) => (url.endsWith('/eaadhaar') ? { status: 404, body: {} } : { body: { data: [] } })).fetchImpl)).rejects.toThrow(/no documents/);
  });

  it('says which inputs are missing instead of calling the API', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: {} }));
    await expect(decentroProvider.run('CREDIT_REPORT', { ...EMPTY, fullName: 'A' }, ctx(env, fetchImpl))).rejects.toThrow(/mobile, pan/);
    expect(calls).toHaveLength(0);
  });
});
