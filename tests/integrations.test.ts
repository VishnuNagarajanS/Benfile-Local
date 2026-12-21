import { beforeEach, describe, expect, it, vi } from 'vitest';
import sample from '../fixtures/india-composite-sample.json';
import { indiaKycCompositeAdapter } from '@/lib/providers/india-kyc-composite';
import { buildSubject } from '@/lib/external/orchestrator';
import { HttpError, httpRequest, resetRateLimits, setRateLimit } from '@/lib/integrations/http';
import { INTEGRATION_CATALOG, catalogEnvVars, integrationStatus, isConfigured, summarizeCatalog } from '@/lib/integrations/catalog';
import { composeRegistry, configuredFactories, disabledSandboxes, LIVE_CONNECTOR_FACTORIES, supersededSandboxKeys } from '@/lib/external/live';
import { SANDBOX_CONNECTORS } from '@/lib/external/sandbox-connectors';
import { braveNewsConnector, braveWebConnector, buildQuery, collapseSameStory } from '@/lib/external/live/brave';
import { candidateFromText } from '@/lib/external/live/text-candidate';
import { normalizeText, subjectTextMatcher } from '@/lib/external/live/text-match';
import { resolveEntity } from '@/lib/engines/entity-resolution';
import { complyAdvantageConnector, parseHits } from '@/lib/external/live/complyadvantage';
import { eCourtsConnector, parseCases } from '@/lib/external/live/ecourts';
import { attestrConnector, isoDate, parseAutocomplete } from '@/lib/external/live/attestr';
import { extractPerSqft, fetchGuidelineValue, nearestGuideline } from '@/lib/integrations/landlens';
import { projectCode } from '@/lib/actions-wealth';
import { openSanctionsConnector, parseMatches } from '@/lib/external/live/opensanctions';
import { dilisenseConnector, dilisenseDob, parseMediaExposures, parseRecords } from '@/lib/external/live/dilisense';
import { PRICING, pricingFor } from '@/lib/integrations/pricing';

const NOW = new Date('2026-10-12T00:00:00Z');
const profile = indiaKycCompositeAdapter.normalize(sample).profile;
const subject = buildSubject(profile);
const ctx = { purpose: 'KYC', consentSources: ['ALL'], maxResults: 10, now: NOW };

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

beforeEach(() => resetRateLimits());

describe('http client', () => {
  it('retries 5xx with backoff and succeeds', async () => {
    let n = 0;
    const { fetchImpl, calls } = fakeFetch(() => (++n < 3 ? { status: 503, body: { error: 'busy' } } : { body: { ok: true } }));
    const r = await httpRequest<{ ok: boolean }>('https://example.test/x', { provider: 'test', fetchImpl, retries: 2 });
    expect(r.data.ok).toBe(true);
    expect(r.attempts).toBe(3);
    expect(calls).toHaveLength(3);
  });
  it('does not retry 4xx and scrubs the secret from the error', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 401, body: 'bad key SECRET-TOKEN-123 rejected' }));
    await expect(httpRequest('https://example.test/x', { provider: 'test', fetchImpl, headers: { authorization: 'SECRET-TOKEN-123' } })).rejects.toThrow(/401.*\[redacted\]/);
    expect(calls).toHaveLength(1);
  });
  it('throws HttpError with status', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 404, body: { message: 'nope' } }));
    const err = await httpRequest('https://example.test/x', { provider: 'test', fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(404);
  });
  it('serialises query parameters and JSON bodies', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: {} }));
    await httpRequest('https://example.test/s', { provider: 'test', fetchImpl, query: { q: 'a b', count: 5, skip: null }, body: { x: 1 } });
    expect(calls[0].url).toBe('https://example.test/s?q=a+b&count=5');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).toBe('{"x":1}');
  });
  it('enforces the per-provider rate limit', async () => {
    setRateLimit('tiny', 1);
    const { fetchImpl } = fakeFetch(() => ({ body: {} }));
    await httpRequest('https://example.test/1', { provider: 'tiny', fetchImpl });
    await expect(httpRequest('https://example.test/2', { provider: 'tiny', fetchImpl, timeoutMs: 10 })).rejects.toThrow(/Rate limit/);
  });
});

describe('integration catalogue', () => {
  it('covers every section of the API document with unique ids', () => {
    const ids = INTEGRATION_CATALOG.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const cat of ['1.', '2.', '3.', '4.', '5.', '6.', '7.', '8.', '9.', '10.']) expect(ids.some((i) => i.startsWith(cat))).toBe(true);
    expect(INTEGRATION_CATALOG.length).toBeGreaterThanOrEqual(70);
  });
  it('derives status from env var presence only', () => {
    const ca = INTEGRATION_CATALOG.find((e) => e.id === '6.1')!;
    expect(integrationStatus(ca, {})).toBe('SANDBOX_FALLBACK');
    expect(integrationStatus(ca, { DILISENSE_API_KEY: 'x' })).toBe('LIVE');
    expect(isConfigured(ca, { DILISENSE_API_KEY: '  ' })).toBe(false);
    const patta = INTEGRATION_CATALOG.find((e) => e.id === '9.1')!;
    expect(integrationStatus(patta, {})).toBe('MANUAL');
    const s = summarizeCatalog({ BRAVE_SEARCH_API_KEY: 'k' });
    expect(s.live).toBe(2);
    expect(s.missingEnvVars).not.toContain('BRAVE_SEARCH_API_KEY');
    expect(s.missingEnvVars).toContain('COMPLYADVANTAGE_API_KEY');
  });
  it('every live connector in the catalogue has a factory with the same env vars', () => {
    for (const e of INTEGRATION_CATALOG.filter((x) => x.implementation === 'LIVE_CONNECTOR' && x.connectorKey !== 'landlens')) {
      const f = LIVE_CONNECTOR_FACTORIES.find((x) => x.key === e.connectorKey);
      expect(f, e.id).toBeDefined();
      expect(f!.envVars).toEqual(e.envVars);
      if (e.supersedesSandbox) expect(f!.supersedes).toContain(e.supersedesSandbox);
    }
    expect(catalogEnvVars()).toContain('LANDLENS_API_KEY');
  });
  it('has a pricing assessment for every catalogue entry', () => {
    for (const e of INTEGRATION_CATALOG) expect(PRICING[e.id], e.id).toBeDefined();
    expect(pricingFor('9.14').tier).toBe('FREE');
    expect(pricingFor('3.1').tier).toBe('CONTRACT');
    expect(pricingFor('9.1').tier).toBe('UNPUBLISHED');
    expect(pricingFor('6.3').selfServe).toBe(true);
    expect(pricingFor('nope').tier).toBe('UNPUBLISHED');
  });
});

describe('OpenSanctions connector', () => {
  const payload = {
    responses: {
      q1: {
        status: 200,
        total: { value: 2, relation: 'eq' },
        results: [
          { id: 'Q-SANC', caption: 'RAHUL SHARMA', schema: 'Person', datasets: ['us_ofac_sdn'], score: 0.92, match: true, properties: { topics: ['sanction'], birthDate: ['1985-02-02'], nationality: ['in'] } },
          { id: 'Q-PEP', caption: 'Rahul Sharma', schema: 'Person', datasets: ['in_pep'], score: 0.71, match: false, properties: { topics: ['role.pep'], country: ['in'] } },
        ],
      },
    },
  };
  it('parses match results', () => {
    const r = parseMatches(payload);
    expect(r).toHaveLength(2);
    expect(r[0].topics).toEqual(['sanction']);
    expect(r[0].birthDates).toEqual(['1985-02-02']);
    expect(parseMatches({})).toEqual([]);
  });
  it('splits topics into sanctions and PEP findings and sends a query-by-example body', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: payload }));
    const f = await openSanctionsConnector({ apiKey: 'os', fetchImpl }).searchSanctions!(subject, ctx);
    const sanctions = f.find((x) => x.resultType === 'SANCTIONS_SCREEN')!;
    const pep = f.find((x) => x.resultType === 'PEP_SCREEN')!;
    expect(sanctions.data.hits).toBe(1);
    expect(sanctions.url).toBe('https://www.opensanctions.org/entities/Q-SANC/');
    expect(sanctions.officialRecordMatch).toBe(false);
    expect(pep.data.hits).toBe(1);
    expect(calls[0].url).toMatch(/\/match\/default\?threshold=0\.7/);
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('ApiKey os');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.queries.q1.schema).toBe('Person');
    expect(body.queries.q1.properties.name).toEqual([subject.fullName]);
  });
  it('is clean on no results', async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: { responses: { q1: { results: [] } } } }));
    const f = await openSanctionsConnector({ apiKey: 'os', fetchImpl }).searchSanctions!(subject, ctx);
    expect(f.every((x) => x.data.hits === 0 && x.officialRecordMatch)).toBe(true);
  });
});

describe('Dilisense connector', () => {
  const payload = { total_hits: 2, found_records: [{ source_type: 'SANCTION', source_id: 'OFAC', name: 'RAHUL SHARMA', alias_names: ['R. Sharma'], date_of_birth: ['02/02/1985'], sanction_details: ['SDN list'] }, { source_type: 'PEP', pep_type: 'MEMBER OF PARLIAMENT', name: 'Rahul Sharma', citizenship: ['India'] }] };
  it('parses records tolerantly', () => {
    const r = parseRecords(payload);
    expect(r.totalHits).toBe(2);
    expect(r.records[0].sourceType).toBe('SANCTION');
    expect(r.records[1].pepType).toBe('MEMBER OF PARLIAMENT');
    expect(parseRecords({ results: [{ name: 'x' }] }).records[0].sourceType).toBe('OTHER');
  });
  it('calls checkIndividual with the x-api-key header, dd/mm/yyyy dob, and groups by source type', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: payload }));
    const f = await dilisenseConnector({ apiKey: 'dk', fetchImpl }).searchSanctions!({ ...subject, dob: '1976-12-27' }, ctx);
    expect(calls[0].url).toContain('/v1/checkIndividual?names=');
    expect(calls[0].url).toContain('dob=27%2F12%2F1976');
    expect(calls[0].url).toContain('fuzzy_search=1');
    expect((calls[0].init.headers as Record<string, string>)['x-api-key']).toBe('dk');
    expect(f.find((x) => x.resultType === 'SANCTIONS_SCREEN')!.data.hits).toBe(1);
    expect(f.find((x) => x.resultType === 'PEP_SCREEN')!.data.hits).toBe(1);
    expect(dilisenseDob('1976')).toBe('00/00/1976');
    expect(dilisenseDob(null)).toBeUndefined();
  });
  it('parses adverse-media exposures grouped by category and skips media unless enabled', async () => {
    const media = { timestamp: '2026-10-12T13:00:00Z', total_hits: 2, news_exposures: { financial_crime: { category: 'financial_crime', hits: 2, articles: [{ timestamp: '2026-01-01T00:00:00Z', language: 'en', headline: 'Probe names executive', source_link: 'https://m.example.com/a', body: '<p>An executive was named.</p><p>More.</p>' }] }, political: { category: 'political', hits: 0, articles: [] } } };
    const p = parseMediaExposures(media);
    expect(p.totalHits).toBe(2);
    expect(p.byCategory.financial_crime).toBe(2);
    expect(p.articles[0].snippet).toBe('An executive was named. More.');
    const { fetchImpl, calls } = fakeFetch(() => ({ body: media }));
    expect(await dilisenseConnector({ apiKey: 'dk', fetchImpl }).searchMedia!(subject, ctx)).toEqual([]);
    expect(calls).toHaveLength(0);
    const f = await dilisenseConnector({ apiKey: 'dk', fetchImpl, mediaEndpoint: '/media/checkIndividual' }).searchMedia!(subject, ctx);
    expect(f).toHaveLength(1);
    expect(f[0].resultType).toBe('NEWS');
    expect(f[0].data.adverseMediaCategory).toBe('financial_crime');
    expect(calls[0].url).toContain('/v1/media/checkIndividual?names=');
    expect(calls[0].url).toContain('fetch_articles=true');
    const clean = fakeFetch(() => ({ body: { total_hits: 0, news_exposures: {} } }));
    const c = await dilisenseConnector({ apiKey: 'dk', fetchImpl: clean.fetchImpl, mediaEndpoint: '/media/checkIndividual' }).searchMedia!(subject, ctx);
    expect(c).toHaveLength(1);
    expect(c[0].title).toMatch(/no exposure/);
  });
});

describe('live registry composition', () => {
  it('runs no made-up sandbox data unless EXTERNAL_SANDBOX=true', () => {
    expect(configuredFactories({})).toEqual([]);
    expect(composeRegistry(SANDBOX_CONNECTORS, {})).toEqual([]);
    expect(disabledSandboxes(SANDBOX_CONNECTORS, {}).map((c) => c.key)).toEqual(SANDBOX_CONNECTORS.map((c) => c.key));
    expect(supersededSandboxKeys({}, SANDBOX_CONNECTORS)).toEqual(SANDBOX_CONNECTORS.map((c) => c.key));
  });
  it('keeps every sandbox when EXTERNAL_SANDBOX=true and nothing is configured', () => {
    const env = { EXTERNAL_SANDBOX: 'true' };
    expect(composeRegistry(SANDBOX_CONNECTORS, env).map((c) => c.key)).toEqual(SANDBOX_CONNECTORS.map((c) => c.key));
    expect(disabledSandboxes(SANDBOX_CONNECTORS, env)).toEqual([]);
    expect(supersededSandboxKeys(env, SANDBOX_CONNECTORS)).toEqual([]);
  });
  it('without the sandbox, lists only live connectors and reports uncovered sources', () => {
    const env = { BRAVE_SEARCH_API_KEY: 'b' };
    expect(composeRegistry(SANDBOX_CONNECTORS, env).map((c) => c.key)).toEqual(['brave-web', 'brave-news']);
    const off = disabledSandboxes(SANDBOX_CONNECTORS, env).map((c) => c.key);
    expect(off).toContain('mca-sandbox');
    expect(off).not.toContain('web-sandbox');
  });
  it('replaces superseded sandboxes with live connectors', () => {
    const keys = composeRegistry(SANDBOX_CONNECTORS, { EXTERNAL_SANDBOX: 'true', COMPLYADVANTAGE_API_KEY: 'k', BRAVE_SEARCH_API_KEY: 'b', OPENSANCTIONS_API_KEY: 'o' }).map((c) => c.key);
    expect(keys).toContain('complyadvantage');
    expect(keys).toContain('opensanctions');
    expect(keys).not.toContain('dilisense');
    expect(keys).toContain('brave-web');
    expect(keys).toContain('brave-news');
    expect(keys).not.toContain('sanctions-sandbox');
    expect(keys).not.toContain('web-sandbox');
    expect(keys).not.toContain('media-sandbox');
    expect(keys).toContain('mca-sandbox');
    expect(keys).toContain('courts-sandbox');
  });
});

describe('Brave connectors', () => {
  it('builds a quoted query with one corroborator and never includes identifiers', () => {
    const q = buildQuery(subject)!;
    expect(q.startsWith(`("${subject.fullName}" OR "Rohan Mehta")`)).toBe(true);
    expect(q).not.toMatch(/@|\d{10}/);
    expect(buildQuery({ ...subject, fullName: null })).toBeNull();
  });
  it('accepts the name without its middle name, but not a trailing initial as a surname', () => {
    expect(buildQuery({ ...subject, fullName: 'Nandan Mohanrao Nilekani', employers: ['Infosys Limited'] })).toBe('("Nandan Mohanrao Nilekani" OR "Nandan Nilekani") "Infosys Limited"');
    expect(buildQuery({ ...subject, fullName: 'Ratan Tata', employers: ['Tata Sons'] })).toBe('"Ratan Tata" "Tata Sons"');
    expect(buildQuery({ ...subject, fullName: 'Vishnu Nagarajan S', employers: [] , cities: [], occupation: null })).toBe('"Vishnu Nagarajan S"');
  });
  it('maps web results to WEB_MENTION findings', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { web: { results: [{ title: `${subject.fullName} - profile page`, url: 'https://example.org/p', description: 'About the person', page_age: '2026-01-05T00:00:00Z', profile: { name: 'Example' } }, { title: 'no url' }] } } }));
    const f = await braveWebConnector({ apiKey: 'k', fetchImpl }).searchPerson!(subject, ctx);
    expect(f).toHaveLength(1);
    expect(f[0].resultType).toBe('WEB_MENTION');
    expect(f[0].sourceName).toBe('Example');
    expect(f[0].publishedAt).toMatch(/^2026-01-05/);
    expect(calls[0].url).toContain('api.search.brave.com/res/v1/web/search?q=');
    expect((calls[0].init.headers as Record<string, string>)['x-subscription-token']).toBe('k');
  });
  it('maps news results to NEWS findings', async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: { results: [{ title: 'Company raises funds', url: 'https://news.example.com/a', description: `Funding round led by ${subject.fullName}`, age: '2026-03-01', meta_url: { hostname: 'news.example.com' } }] } }));
    const f = await braveNewsConnector({ apiKey: 'k', fetchImpl }).searchMedia!(subject, ctx);
    expect(f[0].resultType).toBe('NEWS');
    expect(f[0].sourceName).toBe('news.example.com');
    expect(f[0].category).toBe('MEDIA');
  });
  it('scores each result from its own text and drops results that never name the person', async () => {
    const tata = { ...subject, fullName: 'Ratan Tata', employers: ['Tata Group'], cities: ['Mumbai'], occupation: 'Industrialist', dob: null };
    const results = [
      { title: 'Ratan Tata led the Tata Group from Bombay House in Mumbai', url: 'https://a.example/1', description: 'Industrialist Ratan Naval Tata ...' },
      { title: 'Ratan N Tata remembered', url: 'https://a.example/2', description: 'A profile.' },
      { title: 'Sir Ratan Tata Trust changes trustees', url: 'https://a.example/3', description: 'The Sir Ratan Tata Trust holds a stake in Tata Sons.' },
      { title: 'Tata Sons board meets', url: 'https://a.example/4', description: 'No individual named.' },
      { title: "Jimmy Tata, Ratan Tata's younger brother, backs the listing", url: 'https://a.example/5', description: 'Jimmy Naval Tata is the younger brother of the late Ratan Tata.' },
    ];
    const { fetchImpl } = fakeFetch(() => ({ body: { results } }));
    const f = await braveNewsConnector({ apiKey: 'k', fetchImpl }).searchMedia!(tata, ctx);
    expect(f.map((x) => x.url)).toEqual(['https://a.example/1', 'https://a.example/2']);
    const [full, nameOnly] = f.map((x) => resolveEntity(tata, x.candidate).score);
    expect(full).toBeGreaterThan(nameOnly);
    expect(f[0].data.textMatched).toEqual(['name (in headline)', 'employer: Tata Group', 'city: Mumbai', 'occupation: Industrialist']);
    expect(f[1].data.textMatched).toEqual(['name (in headline)']);
  });
  it('scores an article about the person above one that only mentions them', () => {
    const tata = { ...subject, fullName: 'Ratan Tata', employers: ['Tata Group'], cities: [], occupation: null, dob: null };
    const m = subjectTextMatcher(tata);
    const about = resolveEntity(tata, m.match('Ratan Tata built the Tata Group', null).candidate);
    const passing = resolveEntity(tata, m.match('Tata Group shares rise', 'Founded long before Ratan Tata').candidate);
    expect(about.score).toBeGreaterThan(passing.score);
    expect(about.reasons).toContain('Named in the headline');
  });
  it('collapses the same story from several outlets into one finding', () => {
    const mk = (title: string, src: string) => ({ recordId: src, resultType: 'NEWS', title, excerpt: null, url: `https://${src}/x`, publishedAt: null, sourceName: src, candidate: {}, data: {}, category: 'MEDIA' }) as never;
    const out = collapseSameStory([
      mk('NEET 2027 likely in hybrid mode, Nilekani-led panel suggests - Times of India', 'toi'),
      mk('NEET 2027 in hybrid mode; Nilekani-led panel suggestions | NDTV', 'ndtv'),
      mk('Nilekani says AI job-loss fears are hogwash', 'mint'),
    ]) as { sourceName: string; data: Record<string, unknown> }[];
    expect(out.map((f) => f.sourceName)).toEqual(['toi', 'mint']);
    expect(out[0].data.alsoReportedBy).toEqual([{ source: 'ndtv', url: 'https://ndtv/x' }]);
  });
  it('never counts the surname inside the name as the employer, and knows former city names', () => {
    const m = subjectTextMatcher({ ...subject, fullName: 'Ratan Tata', employers: ['Tata Group'], cities: ['Mumbai'], occupation: null, dob: null });
    expect(m.match('Ratan Tata visits', 'No company named').candidate.employer).toBeUndefined();
    expect(m.match('Ratan Tata visits Bombay', null).candidate.city).toBe('Mumbai');
    expect(normalizeText('Tom &amp; <b>Jerry</b>&#39;s')).toBe('TOM JERRY S');
  });
});

describe('text candidate', () => {
  const s = { ...subject, fullName: 'Rohan Kumar Mehta', employers: ['ABC Technologies Pvt Ltd'], cities: ['Bengaluru'] };
  it('takes the full name, a partial name, or none, and only shown employer / city', () => {
    expect(candidateFromText(s, 'Mr. Rohan Kumar Mehta joins board')).toMatchObject({ name: 'Rohan Kumar Mehta', employer: null, city: null });
    expect(candidateFromText(s, 'Rohan Mehta of ABC Technologies, Bengaluru')).toMatchObject({ name: 'ROHAN MEHTA', employer: 'ABC Technologies Pvt Ltd', city: 'Bengaluru' });
    expect(candidateFromText(s, 'Kumar Sanu concert in Chennai').name).toBeNull();
    expect(candidateFromText(s, 'Rohanath Mehtani').name).toBeNull();
  });
});

describe('ComplyAdvantage connector', () => {
  const payload = {
    content: {
      data: {
        ref: '1234-abcd',
        total_hits: 2,
        match_status: 'potential_match',
        risk_level: 'medium',
        share_url: 'https://app.complyadvantage.com/public/search/x',
        hits: [
          { doc: { id: 'S1', name: 'RAHUL SHARMA', types: ['sanction'], sources: ['ofac-sdn-list'], fields: [{ name: 'Date of Birth', value: '1985-02-02' }] }, match_types: ['name_exact'], score: 1.2 },
          { doc: { id: 'M1', name: 'Rahul Sharma', types: ['adverse-media', 'adverse-media-v2-fraud-linked'], sources: [], media: [{ title: 'Fraud probe names executive', url: 'https://paper.example.com/story', snippet: 'An executive was named', date: '2025-11-01' }] }, match_types: ['name_fuzzy'], score: 0.8 },
        ],
      },
    },
  };
  it('parses hits defensively', () => {
    const p = parseHits(payload);
    expect(p.hits).toHaveLength(2);
    expect(p.hits[0].dob).toBe('1985-02-02');
    expect(p.hits[1].media[0].url).toContain('paper.example.com');
    expect(parseHits({}).hits).toEqual([]);
  });
  it('produces sanctions, PEP and adverse-media findings with hit counts', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: payload }));
    const f = await complyAdvantageConnector({ apiKey: 'k', fetchImpl }).searchSanctions!(subject, ctx);
    const sanctions = f.find((x) => x.resultType === 'SANCTIONS_SCREEN')!;
    const pep = f.find((x) => x.resultType === 'PEP_SCREEN')!;
    const news = f.filter((x) => x.resultType === 'NEWS');
    expect(sanctions.data.hits).toBe(1);
    expect(sanctions.officialRecordMatch).toBe(false);
    expect(sanctions.title).toMatch(/1 potential match$/);
    expect(pep.data.hits).toBe(0);
    expect(pep.officialRecordMatch).toBe(true);
    expect(news).toHaveLength(1);
    expect(news[0].url).toContain('paper.example.com');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.search_term).toBe(subject.fullName);
    expect(body.filters.types).toContain('pep');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Token k');
  });
  it('reports a clean screen on zero hits', async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: { content: { data: { hits: [], total_hits: 0 } } } }));
    const f = await complyAdvantageConnector({ apiKey: 'k', fetchImpl }).searchSanctions!(subject, ctx);
    expect(f).toHaveLength(2);
    expect(f.every((x) => x.data.hits === 0 && x.officialRecordMatch)).toBe(true);
  });
});

describe('eCourtsIndia connector', () => {
  it('parses several response shapes and assigns party roles', async () => {
    const name = subject.fullName!;
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { data: { results: [{ cnr: 'TNCH010012342023', case_number: 'CC/1234/2023', petitioner: 'Sunrise Traders', respondent: name, court_name: 'Metropolitan Magistrate, Chennai', case_status: 'Pending', filing_date: '2023-04-18', district: 'Chennai' }, { title: 'State vs Someone Else', petitioner: 'State', respondent: 'Someone Else' }] } } }));
    const f = await eCourtsConnector({ apiToken: 't', fetchImpl }).searchLegalRecords!(subject, ctx);
    expect(f).toHaveLength(2);
    expect(f[0].entityRole).toBe('RESPONDENT');
    expect(f[0].recordId).toBe('case:TNCH010012342023');
    expect(f[0].candidate.city).toBe('Chennai');
    expect(f[1].entityRole).toBe('UNKNOWN');
    expect(calls[0].url).toContain('/api/partner/search?query=');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer t');
    expect(parseCases([{ cnr: 'X' }])[0].cnr).toBe('X');
  });
  it('honours a custom search parameter name', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: [] }));
    await eCourtsConnector({ apiToken: 't', fetchImpl, searchParam: 'litigant' }).searchLegalRecords!(subject, ctx);
    expect(calls[0].url).toContain('?litigant=');
  });
  it('with a middle name, also searches first + last name and merges cases without duplicates', async () => {
    const { fetchImpl, calls } = fakeFetch((url) => ({ body: url.includes('Mohanrao') ? [{ cnr: 'A1', title: 'X vs Nandan Mohanrao Nilekani', petitioner: 'X', respondent: 'Nandan Mohanrao Nilekani' }] : [{ cnr: 'A1', title: 'dup' }, { cnr: 'B2', title: 'Y vs Nandan Nilekani', petitioner: 'Y', respondent: 'Nandan Nilekani' }] }));
    const f = await eCourtsConnector({ apiToken: 't', fetchImpl }).searchLegalRecords!({ ...subject, fullName: 'Nandan Mohanrao Nilekani' }, ctx);
    expect(calls.map((c) => decodeURIComponent(new URL(c.url).searchParams.get('query')!))).toEqual(['Nandan Mohanrao Nilekani', 'Nandan Nilekani']);
    expect(f.map((x) => x.recordId)).toEqual(['case:A1', 'case:B2']);
    expect(f[1].entityRole).toBe('RESPONDENT');
    const two = fakeFetch(() => ({ body: [] }));
    await eCourtsConnector({ apiToken: 't', fetchImpl: two.fetchImpl }).searchLegalRecords!({ ...subject, fullName: 'Ratan Tata' }, ctx);
    expect(two.calls).toHaveLength(1);
  });
});

describe('Attestr MCA connector', () => {
  const employer = subject.employers[0];
  const auto = [{ indexId: 'U72200KA2009PTC054321', businessName: employer, status: 'Active', type: 'Private Limited Company', incorporatedDate: '02-11-2009', active: true, addresses: [{ type: 'Registered Address', city: 'Bengaluru', state: 'Karnataka', fullAddress: '1 MG Road' }] }];
  const master = { valid: true, reg: 'U72200KA2009PTC054321', businessName: employer, authorizedCapital: 50000000, paidCapital: 12500000, directorsAndSignatories: [{ din: '01234567', firstName: subject.fullName!.split(' ')[0], lastName: subject.fullName!.split(' ').slice(-1)[0], designation: 'Director', appointmentDate: '15-06-2018', disqualified: false }, { din: '09999999', firstName: 'Totally', lastName: 'Different', designation: 'Director', appointmentDate: '01-01-2010' }] };
  it('converts DD-MM-YYYY and parses autocomplete rows', () => {
    expect(isoDate('02-11-2009')).toBe('2009-11-02');
    expect(parseAutocomplete(auto)[0].city).toBe('Bengaluru');
  });
  it('resolves employers to CORPORATE_RECORD findings', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: auto }));
    const f = await attestrConnector({ authToken: 'abc', fetchImpl }).searchCompanies!(subject, ctx);
    expect(f.length).toBeGreaterThan(0);
    expect(f[0].resultType).toBe('CORPORATE_RECORD');
    expect(f[0].data.cin).toBe('U72200KA2009PTC054321');
    expect(f[0].officialRecordMatch).toBe(true);
    expect(calls[0].url).toContain('/autocomplete');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Basic abc');
  });
  it('drops companies whose name does not match and confirms none when the exact name is shared', async () => {
    const rows = [auto[0], { ...auto[0], indexId: 'U11111MH2015PTC000001' }, { ...auto[0], indexId: 'U22222DL2001PTC000002', businessName: 'Zeta Foods Limited' }];
    const { fetchImpl } = fakeFetch(() => ({ body: rows }));
    const f = await attestrConnector({ authToken: 'abc', fetchImpl }).searchCompanies!(subject, ctx);
    expect(f.map((x) => x.data.cin)).toEqual(['U72200KA2009PTC054321', 'U11111MH2015PTC000001']);
    expect(f.every((x) => !x.officialRecordMatch)).toBe(true);
  });
  it('emits a DIRECTORSHIP only for directors whose name matches the subject', async () => {
    const { fetchImpl, calls } = fakeFetch((url) => ({ body: url.endsWith('/master') ? master : auto }));
    const f = await attestrConnector({ authToken: 'abc', fetchImpl }).searchDirectorships!(subject, ctx);
    expect(f).toHaveLength(1);
    expect(f[0].resultType).toBe('DIRECTORSHIP');
    expect(f[0].candidate.din).toBe('01234567');
    expect(f[0].data.appointmentDate).toBe('2018-06-15');
    expect(f[0].officialRecordMatch).toBe(false);
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['autocomplete', 'master']);
    expect(f[0].data).not.toHaveProperty('pan');
    expect(f[0].candidate).not.toHaveProperty('pan');
  });
  it('skips director lookup when disabled', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: auto }));
    const f = await attestrConnector({ authToken: 'abc', fetchImpl, fetchDirectors: false }).searchDirectorships!(subject, ctx);
    expect(f).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('LandLens client', () => {
  it('normalises rates to INR per sq ft from several field spellings', () => {
    expect(extractPerSqft({ guideline_value_per_sqft: 1850 }).perSqft).toBe(1850);
    expect(extractPerSqft({ rate_per_sqm: 10763.9 }).perSqft).toBeCloseTo(1000, 0);
    expect(extractPerSqft({ parcel: { guideline_rate_per_cent: 435600 } }).perSqft).toBe(1000);
    expect(extractPerSqft({ value: 2400, unit: 'per sqft' }).perSqft).toBe(2400);
    expect(extractPerSqft({ village: 'X' }).perSqft).toBeNull();
  });
  it('calls the guideline_value tool with a bearer key and reads the envelope', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { ok: true, status: 200, data: { guideline_value_per_sqft: 1850, igr_classification: 'Residential', village: 'Siruseri', sro: 'Tambaram' }, credits_charged: 0, balance_after: 100, request_id: 'req_1' } }));
    const r = await fetchGuidelineValue({ apiKey: 'llk_test', fetchImpl }, { lat: 12.8, lng: 80.2, surveyNumber: '226', subDivision: '11C', villageName: 'Siruseri', districtName: null });
    expect(r.perSqft).toBe(1850);
    expect(r.classification).toBe('Residential');
    expect(r.requestId).toBe('req_1');
    expect(calls[0].url).toBe('https://verified.realestate/api/v1/tools/guideline_value');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer llk_test');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toEqual({ lat: 12.8, lng: 80.2, survey_number: '226', sub_division: '11C', village_name: 'Siruseri' });
  });
  it('reads the nearest street from a street-register response, with village, SRO and revision date', async () => {
    const street = (name: string, distance: number, rate: number) => ({ street_name: name, locality: 'Periamet', category_name: 'Residential Class II Type - I', sro_name: 'Periamet', village_name: 'Vepery', distance_m: distance, effective_date: '2024-07-01', rate_per_sqft: rate, rate_per_sq_metre: Math.round(rate * 10.7639), rate_per_acre: rate * 43560 });
    const data = { found: true, match_type: 'nearest_street_rate', guideline: [street('Karpura Mudali Street', 21, 6000.15), street('Sydenhams Road', 2, 13000.4)], revision_date: '2024-07-01' };
    expect(nearestGuideline(data)?.street_name).toBe('Sydenhams Road');
    const { fetchImpl } = fakeFetch(() => ({ body: { ok: true, data, request_id: 'req_2' } }));
    const r = await fetchGuidelineValue({ apiKey: 'k', fetchImpl }, { lat: 13.08, lng: 80.27 });
    expect(r).toMatchObject({ perSqft: 13000.4, street: 'Sydenhams Road', village: 'Vepery', sro: 'Periamet', effectiveFrom: '2024-07-01', classification: 'Residential Class II Type - I', matchType: 'nearest_street_rate', distanceM: 2 });
  });
  it('gives no rate and passes the reason on when LandLens has none', async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: { ok: true, data: { found: false, message: 'Guideline value not available for this property' } } }));
    const r = await fetchGuidelineValue({ apiKey: 'k', fetchImpl }, { lat: 11.01, lng: 76.95 });
    expect(r.perSqft).toBeNull();
    expect(r.message).toMatch(/not available/);
    expect(nearestGuideline({})).toBeNull();
  });
});

describe('project code', () => {
  it('builds an upper-case code from the name with a suffix', async () => {
    expect(await projectCode('Green Meadows, Phase 1', 'ab12')).toBe('GREEN-MEADOWS-PHASE-1-AB12');
    expect(await projectCode('!!!', 'zz99')).toBe('PROJECT-ZZ99');
  });
});

describe('eCourtsIndia partner response shape', () => {
  const body = { data: { results: [
    { cnr: 'TSNA070000012022', caseType: 'OS', caseStatus: 'PENDING', registrationNumber: 'OS/1/2022', courtName: 'Junior Civil Judge Court, Bhongir', petitioners: ['Ravi Kumar'], respondents: ['Nagarajan S', 'Another Party'], filingDate: '2022-01-01' },
    { cnr: 'TSNA070000022022', caseType: 'CC', courtName: 'Senior Civil Judge Court', petitioners: ['Lakshmi Devi'], respondents: ['State'] },
  ] } };
  it('reads party arrays, names the actual party, and never scores the searched name against itself', async () => {
    const cases = parseCases(body);
    expect(cases[0]).toMatchObject({ caseNumber: 'OS/1/2022', petitioners: ['Ravi Kumar'], respondents: ['Nagarajan S', 'Another Party'], title: 'Ravi Kumar vs Nagarajan S' });
    const fetchImpl = (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const findings = await eCourtsConnector({ apiToken: 't', fetchImpl }).searchLegalRecords!({ ...subject, fullName: 'Vishnu Nagarajan S' }, ctx);
    const unrelated = findings.find((f) => f.recordId === 'case:TSNA070000022022')!;
    expect(unrelated.excerpt).toContain('no listed party clearly matches');
    expect(unrelated.excerpt).not.toContain('A party named Vishnu Nagarajan S');
    expect(unrelated.candidate.name).toBe('Lakshmi Devi');
  });
});
