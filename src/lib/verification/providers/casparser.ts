/**
 * CASParser (catalogue 8.1 - 8.9) - consolidated account statement (CAMS / KFintech / NSDL / CDSL) to holdings.
 *
 * Docs read (public): casparser.in/docs (quickstart, api-reference smart-parse-cas-pdf, learn/response-schema).
 *   POST https://api.casparser.in/v4/smart/parse   header x-api-key; JSON { pdf_file: <base64>, password? }
 *   Response: meta, investor, summary, demat_accounts[].holdings.*[], mutual_funds[].schemes[], nps[], insurance.
 * The sandbox key `sandbox-with-json-responses` returns fixed sample data and costs nothing.
 */
import { createHash } from 'node:crypto';
import { asArray, asNumber, asRecord, asString, httpRequest, setRateLimit } from '@/lib/integrations/http';
import type { Env } from '@/lib/integrations/catalog';

setRateLimit('casparser', 10);

const BASE = 'https://api.casparser.in';

/** Dedupe keys are stored in the assets table, so account-level identifiers are hashed. */
const h12 = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 12);

export const casParserConfigured = (env: Env) => !!env.CASPARSER_API_KEY?.trim();

export interface CasHolding {
  dedupeKey: string;
  category: 'MUTUAL_FUND' | 'SECURITY' | 'RETIREMENT' | 'INSURANCE';
  subtype: string | null;
  title: string;
  value: number | null;
  details: Record<string, unknown>;
}

export interface CasResult {
  casType: string | null;
  statementTo: string | null;
  investorName: string | null;
  investorPanLast4: string | null;
  totalValue: number | null;
  holdings: CasHolding[];
}

export function parseCas(data: unknown): CasResult {
  const r = asRecord(data);
  const meta = asRecord(r.meta);
  const investor = asRecord(r.investor);
  const period = asRecord(meta.statement_period);
  const holdings: CasHolding[] = [];

  for (const mf of asArray(r.mutual_funds).map(asRecord)) {
    const folio = asString(mf.folio_number) ?? 'unknown';
    for (const s of asArray(mf.schemes).map(asRecord)) {
      const isin = asString(s.isin);
      const gain = asRecord(s.gain);
      holdings.push({
        dedupeKey: `cas:mf:${folio}:${isin ?? asString(s.name) ?? holdings.length}`,
        category: 'MUTUAL_FUND',
        subtype: asString(s.type),
        title: asString(s.name) ?? 'Mutual fund scheme',
        value: asNumber(s.value),
        details: { folio, amc: asString(mf.amc), registrar: asString(mf.registrar), scheme: asString(s.name), isin, units: asNumber(s.units), nav: asNumber(s.nav), cost: asNumber(s.cost), gain_abs: asNumber(gain.absolute), gain_pct: asNumber(gain.percentage) },
      });
    }
  }

  for (const d of asArray(r.demat_accounts).map(asRecord)) {
    const account = asString(d.bo_id) ?? [asString(d.dp_id), asString(d.client_id)].filter(Boolean).join('-');
    const h = asRecord(d.holdings);
    for (const [kind, sub] of [['equities', 'Equity'], ['corporate_bonds', 'Corporate bond'], ['government_securities', 'Government security'], ['aifs', 'AIF'], ['demat_mutual_funds', 'Mutual fund (demat)']] as const) {
      for (const x of asArray(h[kind]).map(asRecord)) {
        const isin = asString(x.isin);
        holdings.push({
          dedupeKey: `cas:demat:${h12(account)}:${isin ?? asString(x.name) ?? holdings.length}`,
          category: kind === 'demat_mutual_funds' ? 'MUTUAL_FUND' : 'SECURITY',
          subtype: sub,
          title: asString(x.name) ?? sub,
          value: asNumber(x.value),
          details: { demat_account_masked: account ? `XXXX${account.slice(-4)}` : null, dp_name: asString(d.dp_name), isin, units: asNumber(x.units ?? x.num_shares ?? x.quantity), price: asNumber(x.price ?? x.nav) },
        });
      }
    }
  }

  for (const n of asArray(r.nps).map(asRecord)) {
    const pran = asString(n.pran);
    holdings.push({ dedupeKey: `cas:nps:${pran ? h12(pran) : holdings.length}`, category: 'RETIREMENT', subtype: 'NPS', title: 'National Pension System', value: asNumber(n.value), details: { pran_masked: pran ? `XXXX${pran.slice(-4)}` : null, cra: asString(n.cra) } });
  }

  for (const pol of asArray(asRecord(r.insurance).life_insurance_policies).map(asRecord)) {
    const no = asString(pol.policy_number ?? pol.policy_no ?? pol.policyNumber);
    holdings.push({
      dedupeKey: `cas:ins:${no ? h12(no) : holdings.length}`,
      category: 'INSURANCE',
      subtype: asString(pol.policy_type ?? pol.plan_type ?? pol.type) ?? 'Life insurance',
      title: asString(pol.plan_name ?? pol.policy_name ?? pol.name) ?? 'Life insurance policy',
      value: asNumber(pol.surrender_value ?? pol.fund_value),
      details: { policy_masked: no ? `XXXX${no.slice(-4)}` : null, insurer: asString(pol.insurer ?? pol.provider ?? pol.company), sum_assured: asNumber(pol.sum_assured), premium: asNumber(pol.premium ?? pol.premium_amount), status: asString(pol.status) },
    });
  }

  const pan = asString(investor.pan);
  return {
    casType: asString(meta.cas_type),
    statementTo: asString(period.to) ?? asString(meta.generated_at),
    investorName: asString(investor.name),
    investorPanLast4: pan ? pan.slice(-4) : null,
    totalValue: asNumber(asRecord(r.summary).total_value),
    holdings,
  };
}

export async function parseCasPdf(env: Env, o: { pdfBase64: string; password?: string | null }, fetchImpl?: typeof fetch): Promise<CasResult> {
  const res = await httpRequest(`${(env.CASPARSER_BASE_URL?.trim() || BASE).replace(/\/$/, '')}/v4/smart/parse`, {
    provider: 'casparser',
    headers: { 'x-api-key': env.CASPARSER_API_KEY!.trim() },
    body: { pdf_file: o.pdfBase64, ...(o.password ? { password: o.password } : {}) },
    fetchImpl,
    timeoutMs: 60_000,
    retries: 0,
  });
  return parseCas(res.data);
}
