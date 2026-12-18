import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRateLimits } from '@/lib/integrations/http';
import { INTEGRATION_CATALOG, integrationStatus } from '@/lib/integrations/catalog';
import { CasPasswordError, casParserConfigured, casSelfHostedConfigured, parseCas, parseCasPdf } from '@/lib/verification/providers/casparser';

/** Written by services/cas-parser (pytest checks it matches the service's real output). */
const SAMPLE = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'cas-selfhosted-sample.json'), 'utf8')) as { cams: unknown; nsdl: unknown };

const SELF = { CAS_PARSER_SERVICE_URL: 'https://cas.internal/', CAS_PARSER_SERVICE_TOKEN: 'svc-token' };
const PAID = { CASPARSER_API_KEY: 'paid-key' };
const PDF = { pdfBase64: Buffer.from('%PDF-1.4').toString('base64'), password: 'ABCDE1234F' };

type Reply = { status?: number; body?: unknown } | Error;
function fakeFetch(handler: (url: string) => Reply) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const r = handler(url);
    if (r instanceof Error) throw r;
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  });
  return { fetchImpl: fn as unknown as typeof fetch, calls };
}
const hdr = (init: RequestInit) => (init.headers ?? {}) as Record<string, string>;

beforeEach(() => resetRateLimits());

describe('self-hosted casparser output -> app holdings', () => {
  it('CAMS statement: MF scheme with ISO date, gain and folio dedupe key', () => {
    const r = parseCas(SAMPLE.cams, 'SELF_HOSTED');
    expect(r).toMatchObject({ engine: 'SELF_HOSTED', casType: 'CAMS', statementTo: '2026-11-30', investorName: 'Test Investor', investorPanLast4: '234F', totalValue: 15050 });
    expect(r.warnings).toEqual(['scheme X: balance mismatch']);
    expect(r.holdings).toHaveLength(1);
    expect(r.holdings[0]).toMatchObject({ dedupeKey: 'cas:mf:1234567/89:INF000A01AB1', category: 'MUTUAL_FUND', subtype: 'EQUITY', value: 15050 });
    expect(r.holdings[0].details).toMatchObject({ amc: 'Example Mutual Fund', registrar: 'CAMS', units: 150.5, nav: 100, cost: 12000, gain_abs: 3050, gain_pct: 25.42 });
  });

  it('NSDL statement: equity, bond, demat MF and NPS; account and PRAN masked', () => {
    const r = parseCas(SAMPLE.nsdl, 'SELF_HOSTED');
    expect(r.holdings.map((h) => [h.category, h.subtype])).toEqual([
      ['SECURITY', 'Equity'],
      ['SECURITY', 'Bond'],
      ['MUTUAL_FUND', 'Mutual fund (demat)'],
      ['RETIREMENT', 'NPS'],
    ]);
    expect(r.holdings[0].details).toMatchObject({ units: 10, price: 2500, demat_account_masked: 'XXXX5678', dp_name: 'Example Securities Ltd' });
    expect(r.holdings[1].details).toMatchObject({ units: 2, price: 1000 });
    expect(r.totalValue).toBe(132000);
    const all = JSON.stringify(r.holdings);
    expect(all).not.toContain('IN300000-12345678');
    expect(all).not.toContain('ABCDE1234F');
  });

  it('paid-API responses still parse the same way (default engine, no warnings)', () => {
    const r = parseCas({ meta: { cas_type: 'CDSL' }, demat_accounts: [{ bo_id: '1208160000001234', holdings: { equities: [{ isin: 'INE1', name: 'X', value: 1 }] } }] });
    expect(r.engine).toBe('CASPARSER_API');
    expect(r.warnings).toEqual([]);
    expect(r.holdings[0].dedupeKey).toMatch(/^cas:demat:[0-9a-f]{12}:INE1$/);
  });
});

describe('configuration', () => {
  it('self-hosted needs both URL and token; either engine enables the import', () => {
    expect(casSelfHostedConfigured(SELF)).toBe(true);
    expect(casSelfHostedConfigured({ CAS_PARSER_SERVICE_URL: 'https://x' })).toBe(false);
    expect(casSelfHostedConfigured({ ...SELF, CAS_PARSER_SERVICE_TOKEN: '  ' })).toBe(false);
    expect(casParserConfigured(SELF)).toBe(true);
    expect(casParserConfigured(PAID)).toBe(true);
    expect(casParserConfigured({})).toBe(false);
  });

  it('catalogue shows CAS entries live with the self-hosted vars, except AIF (not covered)', () => {
    const live = INTEGRATION_CATALOG.filter((e) => e.id.startsWith('8.') && integrationStatus(e, SELF) === 'LIVE').map((e) => e.id);
    expect(live).toEqual(['8.1', '8.2', '8.3', '8.4', '8.5', '8.7', '8.9']);
  });
});

describe('parseCasPdf routing', () => {
  it('uses the self-hosted service first, with its token and the PDF + password', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: SAMPLE.cams }));
    const r = await parseCasPdf({ ...SELF, ...PAID }, PDF, fetchImpl);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://cas.internal/v4/smart/parse');
    expect(hdr(calls[0].init)['x-api-key']).toBe('svc-token');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ pdf_file: PDF.pdfBase64, password: 'ABCDE1234F' });
    expect(r.engine).toBe('SELF_HOSTED');
  });

  it('falls back to the paid API when the service is down or cannot read the statement', async () => {
    for (const failure of [new Error('ECONNREFUSED'), { status: 503, body: { detail: 'down' } }, { status: 422, body: { detail: { code: 'UNSUPPORTED', message: 'MF Central' } } }] as Reply[]) {
      resetRateLimits();
      const { fetchImpl, calls } = fakeFetch((url) => (url.startsWith('https://cas.internal') ? failure : { body: SAMPLE.cams }));
      const r = await parseCasPdf({ ...SELF, ...PAID }, PDF, fetchImpl);
      expect(calls.map((c) => new URL(c.url).host)).toEqual(['cas.internal', 'api.casparser.in']);
      expect(hdr(calls[1].init)['x-api-key']).toBe('paid-key');
      expect(r.engine).toBe('CASPARSER_API');
    }
  });

  it('a wrong password is reported and never retried on the paid API', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 422, body: { detail: { code: 'WRONG_PASSWORD', message: 'wrong' } } }));
    await expect(parseCasPdf({ ...SELF, ...PAID }, PDF, fetchImpl)).rejects.toBeInstanceOf(CasPasswordError);
    expect(calls).toHaveLength(1);
  });

  it('without a paid key, the service message is shown as is', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 422, body: { detail: { code: 'UNSUPPORTED', message: 'Could not read this statement: not a CAS' } } }));
    await expect(parseCasPdf(SELF, PDF, fetchImpl)).rejects.toThrow('Could not read this statement: not a CAS');
  });

  it('paid key alone keeps the old behaviour', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: SAMPLE.nsdl }));
    const r = await parseCasPdf(PAID, PDF, fetchImpl);
    expect(calls[0].url).toBe('https://api.casparser.in/v4/smart/parse');
    expect(r.engine).toBe('CASPARSER_API');
  });

  it('nothing configured is a clear error, with no network call', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: {} }));
    await expect(parseCasPdf({}, PDF, fetchImpl)).rejects.toThrow(/No CAS parser is configured/);
    expect(calls).toHaveLength(0);
  });
});
