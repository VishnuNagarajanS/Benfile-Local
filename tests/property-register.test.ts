import { describe, expect, it } from 'vitest';
import { landLensPaidEnabled } from '@/lib/integrations/landlens';
import { courtCheckPending, fetchApprovalFinding, fetchPlotRecord, fetchReraFinding, mayOverwrite, mergeFindings, plotFindings, propertyRegisterFromEnv, samePlace } from '@/lib/integrations/property-register';

function fake(handler: (url: URL) => { status?: number; body: unknown }) {
  const calls: Array<{ url: URL; headers: Record<string, string> }> = [];
  const fetchImpl = (async (u: string, init: RequestInit) => {
    const url = new URL(u);
    calls.push({ url, headers: init.headers as Record<string, string> });
    const r = handler(url);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { o: { apiKey: 'test-key', fetchImpl }, calls };
}
const place = (district: string, state = 'Tamil Nadu') => ({ village: { lgd: 1, name: 'Siruseri' }, district: { name: district }, state: { name: state } });
const q = { village: 'Siruseri', survey: '112/1', district: 'Chengalpattu', state: 'Tamil Nadu', lat: 12.8, lng: 80.2 };

describe('India Property Register', () => {
  it('looks a plot up by village and survey with a bearer key', async () => {
    const { o, calls } = fake(() => ({ body: { plot_no: '112/1', ...place('Chengalpattu') } }));
    expect((await fetchPlotRecord(o, q))?.plot_no).toBe('112/1');
    expect(calls).toHaveLength(1);
    expect(calls[0].url.pathname).toBe('/api/v1/plot/lookup');
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({ village: 'Siruseri', plot: '112/1', district: 'Chengalpattu', state: 'Tamil Nadu' });
    expect(calls[0].headers.authorization).toBe('Bearer test-key');
  });
  it('drops a same-named village elsewhere and uses the coordinates', async () => {
    const { o, calls } = fake((u) => (u.pathname.endsWith('/locate') ? { body: { village: { lgd: 629000 } } } : u.searchParams.get('village') === '629000' ? { body: { plot_no: '112/1', ...place('Chengalpattu') } } : { body: { plot_no: '112/1', ...place('Madurai') } }));
    expect(((await fetchPlotRecord(o, q))?.district as { name: string }).name).toBe('Chengalpattu');
    expect(calls).toHaveLength(3);
    expect(await fetchPlotRecord(o, { ...q, lat: null, lng: null })).toBeNull();
  });
  it('falls back from a sub-division to its survey, and says so', async () => {
    const { o, calls } = fake((u) => (u.searchParams.get('plot') === '112' ? { body: { plot_no: '112', area_sqm: 5886, planning: [{ name: 'Residential', plan_status: 'proposed' }], court_cases_status: { checking: true }, ...place('Chengalpattu') } } : { status: 404, body: { error: 'plot_not_found' } }));
    const r = (await fetchPlotRecord(o, q))!;
    expect(calls.map((c) => c.url.searchParams.get('plot'))).toEqual(['112/1', '112']);
    expect(plotFindings(r, '112/1')).toEqual([
      { itemKey: 'LAND_CLASSIFICATION', status: 'PENDING', finding: 'Survey 112 (whole survey; 112/1 not held separately), Siruseri: master plan: Residential - proposed' },
      { itemKey: 'SURVEY', status: 'PENDING', finding: 'Survey 112 (whole survey; 112/1 not held separately), Siruseri: area 5886 sq m' },
    ]);
    expect(courtCheckPending(r)).toBe(true);
  });
  it('accepts another spelling of the same district', () => {
    expect(samePlace(place('Thiruvallur'), { district: 'Tiruvallur', state: 'Tamil Nadu' })).toBe(true);
    expect(samePlace(place('Kancheepuram'), { district: 'Kanchipuram', state: 'Tamil Nadu' })).toBe(true);
    expect(samePlace({ ...place('Tiruchirappalli'), resolved_village: { how: 'exact_in_district' } }, { district: 'Trichy', state: 'Tamil Nadu' })).toBe(true);
    expect(samePlace({ ...place('Madurai'), resolved_village: { how: 'closest_all_india' } }, { district: 'Salem', state: 'Tamil Nadu' })).toBe(false);
  });
  it('treats 404 as not held, and explains a bad key and an empty wallet', async () => {
    expect(await fetchPlotRecord(fake(() => ({ status: 404, body: { error: 'plot_not_found' } })).o, q)).toBeNull();
    await expect(fetchPlotRecord(fake(() => ({ status: 401, body: {} })).o, q)).rejects.toThrow(/INDIA_PROPERTY_API_KEY/);
    await expect(fetchPlotRecord(fake(() => ({ status: 402, body: {} })).o, q)).rejects.toThrow(/wallet is empty/);
  });
  it('files only what the register holds and never marks anything verified or clear', () => {
    expect(plotFindings({ plot_no: '5', court_cases: [], charges: [], ...place('X') }, '5')).toEqual([]);
    const f = plotFindings({
      plot_no: '112/1', ...place('X'), land_class: 'Dry',
      holders: [{ name: 'Holder One' }, { name: 'Old Holder', until: '2020-01-01' }],
      land_records: [{ khata_no: '345', area: { as_printed: '0.40 ha' } }],
      court_cases: [{ cnr: 'TN01', status: 'PENDING' }],
      restricted_land: [{ kind: 'forest', name: 'RF' }],
      acquisition_in_village: [{ survey_numbers: ['112'] }],
      freshness: { land_records_read_on: '2026-11-01' },
    }, '112/1');
    const by = Object.fromEntries(f.map((x) => [x.itemKey, x]));
    expect(by.PATTA.finding).toContain('patta 345, holder Holder One, read 2026-11-01');
    expect(by.PATTA.finding).not.toContain('Old Holder');
    expect(by.LITIGATION.status).toBe('POTENTIAL_ISSUE');
    expect(by.FOREST.status).toBe('POTENTIAL_ISSUE');
    expect(by.ACQUISITION_NOTIFICATION.status).toBe('POTENTIAL_ISSUE');
    expect(by.EC).toBeUndefined();
  });
  it('keeps the more serious status when surveys are merged', () => {
    const m = mergeFindings([{ itemKey: 'LITIGATION', status: 'POTENTIAL_ISSUE', finding: 'a' }, { itemKey: 'LITIGATION', status: 'PENDING', finding: 'b' }]);
    expect(m).toEqual([{ itemKey: 'LITIGATION', status: 'POTENTIAL_ISSUE', finding: 'a | b' }]);
  });
  it('never replaces an entry a person made', () => {
    expect(mayOverwrite(undefined)).toBe(true);
    expect(mayOverwrite({ status: 'PENDING', finding: null, source: null })).toBe(true);
    expect(mayOverwrite({ status: 'PENDING', finding: 'x', source: 'LandLens ppa_approval' })).toBe(true);
    expect(mayOverwrite({ status: 'POTENTIAL_ISSUE', finding: 'advocate opinion', source: 'Advocate' })).toBe(false);
    expect(mayOverwrite({ status: 'VERIFIED', finding: 'x', source: 'India Property Register' })).toBe(false);
  });
  it('reads RERA and approval status', async () => {
    const rera = await fetchReraFinding(fake(() => ({ body: { reg_no: 'TN/29/1', name: 'Phase 1', status: 'Revoked' } })).o, { state: 'Tamil Nadu', regNo: 'TN/29/1' });
    expect(rera).toMatchObject({ itemKey: 'RERA', status: 'POTENTIAL_ISSUE' });
    expect(await fetchApprovalFinding(fake(() => ({ body: { count: 0, plans: [] } })).o, { state: 'Tamil Nadu', approvalNumber: 'A1' })).toBeNull();
    expect(await fetchApprovalFinding(fake(() => ({ body: { plans: [{ request_id: 'A1', status: 'approved' }] } })).o, { state: 'Tamil Nadu', approvalNumber: 'A1' })).toMatchObject({ status: 'PENDING' });
  });
  it('is off without a key, and paid LandLens lookups are opt-in', () => {
    expect(propertyRegisterFromEnv({ INDIA_PROPERTY_API_KEY: ' ' })).toBeNull();
    expect(landLensPaidEnabled({ LANDLENS_API_KEY: 'k' })).toBe(false);
    expect(landLensPaidEnabled({ LANDLENS_API_KEY: 'k', LANDLENS_PAID_LOOKUPS: 'true' })).toBe(true);
  });
});
