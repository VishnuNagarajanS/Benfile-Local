/**
 * India Property Register client - catalogue P.1 to P.3.
 *
 * Stored copies of government land records (patta / chitta / A-Register, court cases, charges,
 * notices, restricted land), RERA projects and building approvals, each with the date it was read.
 * Spec: https://indiapropertyregister.com/api/docs (OpenAPI 1.3.0).
 *
 * Billing: INR 0.40 per HTTP 200, including searches that return nothing; 4xx / 5xx are free.
 * Terms: due diligence on land is allowed; building profiles of private individuals is not, so this
 * client is used for projects and plots only - never for Client 360. Owner search is not exposed here.
 */
import { asArray, asNumber, asRecord, asString, HttpError, httpRequest, pick, setRateLimit } from './http';

const BASE_URL = 'https://indiapropertyregister.com/api/v1';
setRateLimit('property-register', 60);

/** Stored as the due-diligence `source`; also marks rows a later check may refresh. */
export const REGISTER_SOURCE = 'India Property Register';
/** One billed call (two when the village has to be found from the map) per survey number. */
export const MAX_SURVEYS_PER_CHECK = 5;

export interface PropertyRegisterOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
}

type Obj = Record<string, unknown>;

export function propertyRegisterFromEnv(env: Record<string, string | undefined> = process.env): PropertyRegisterOptions | null {
  const apiKey = env.INDIA_PROPERTY_API_KEY?.trim();
  return apiKey ? { apiKey } : null;
}

async function get(o: PropertyRegisterOptions, path: string, query: Record<string, string | number | null | undefined>): Promise<Obj> {
  try {
    const res = await httpRequest(`${BASE_URL}${path}`, { provider: 'property-register', headers: { authorization: `Bearer ${o.apiKey}` }, query, fetchImpl: o.fetchImpl, timeoutMs: 20_000, retries: 1 });
    return asRecord(res.data);
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) throw new Error('India Property Register rejected the API key. Check INDIA_PROPERTY_API_KEY on the server.');
    if (e instanceof HttpError && e.status === 402) throw new Error('The India Property Register wallet is empty. Top up at indiapropertyregister.com/account.');
    throw e;
  }
}

/** Same call, with "no such record" (404) as null. */
async function find(o: PropertyRegisterOptions, path: string, query: Record<string, string | number | null | undefined>): Promise<Obj | null> {
  try {
    return await get(o, path, query);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

/* ---------------- Plot record ---------------- */

export interface PlotQuery {
  village: string | null;
  survey: string;
  district: string | null;
  state: string | null;
  lat: number | null;
  lng: number | null;
}

/** Spelling-tolerant: Tiruvallur = Thiruvallur, Kancheepuram = Kanchipuram. */
const norm = (s: string | null) => (s ?? '').toLowerCase().replace(/[^a-z]/g, '').replace(/ee/g, 'i').replace(/oo/g, 'u').replace(/h/g, '').replace(/(.)\1+/g, '$1');
const placeName = (r: Obj, key: string) => asString(asRecord(r[key]).name);

/** The register can match a village of the same name elsewhere; a record from another state or district is not ours. */
export function samePlace(record: Obj, q: Pick<PlotQuery, 'district' | 'state'>): boolean {
  const agrees = (a: string | null, b: string | null) => !norm(a) || !norm(b) || norm(a).includes(norm(b)) || norm(b).includes(norm(a));
  // The register says when it matched the village inside the district we gave, whatever its spelling.
  const inDistrict = /^\w+_in_district$/.test(asString(asRecord(record.resolved_village).how) ?? '');
  return agrees(placeName(record, 'state'), q.state) && (inDistrict || agrees(placeName(record, 'district'), q.district));
}

/** Tamil Nadu plots are mostly held per whole survey ("10", not "10/1"), so a sub-division falls back to its survey. */
async function lookup(o: PropertyRegisterOptions, query: Record<string, string | number | null>, survey: string): Promise<Obj | null> {
  const exact = await find(o, '/plot/lookup', { ...query, plot: survey });
  const base = survey.split('/')[0].trim();
  return exact || !base || base === survey.trim() ? exact : find(o, '/plot/lookup', { ...query, plot: base });
}

/** Plot by village name; when that finds nothing, by the village the project's coordinates fall in. */
export async function fetchPlotRecord(o: PropertyRegisterOptions, q: PlotQuery): Promise<Obj | null> {
  if (q.village) {
    const byName = await lookup(o, { village: q.village, district: q.district, state: q.state }, q.survey).catch((e) => {
      // 400 = a district / state spelling the register does not know; the map lookup may still work.
      if (e instanceof HttpError && e.status === 400 && q.lat !== null && q.lng !== null) return null;
      throw e;
    });
    if (byName && samePlace(byName, q)) return byName;
  }
  if (q.lat === null || q.lng === null) return null;
  const lgd = asNumber(asRecord((await find(o, '/locate', { lat: q.lat, lon: q.lng }))?.village).lgd);
  return lgd === null ? null : lookup(o, { village: lgd }, q.survey);
}

/** The register reads court cases on first request; until then an empty list means nothing. */
export const courtCheckPending = (record: Obj): boolean => asRecord(record.court_cases_status).checking === true;

/* ---------------- Due-diligence findings ---------------- */

export interface DdFinding {
  itemKey: string;
  /** Never VERIFIED: a stored copy is a lead for a reviewer, not proof of title. */
  status: 'PENDING' | 'POTENTIAL_ISSUE';
  finding: string;
}

const rows = (r: Obj, key: string) => asArray(r[key]).map(asRecord).filter((x) => Object.keys(x).length);
const join = (parts: Array<string | null | false | undefined>, sep = ', ') => parts.filter(Boolean).join(sep);
const unique = (v: Array<string | null>) => [...new Set(v.filter((x): x is string => !!x))];

function restrictedItem(kind: string): string {
  if (/forest|eco/i.test(kind)) return 'FOREST';
  if (/crz|coastal/i.test(kind)) return 'CRZ';
  if (/water|lake|tank|river|wetland/i.test(kind)) return 'WATERBODY';
  return 'LAND_CLASSIFICATION';
}

/** Findings for one survey number. Only what the register holds is reported; an empty list never becomes "clear". */
export function plotFindings(record: Obj, survey: string): DdFinding[] {
  const out: DdFinding[] = [];
  const held = asString(record.plot_no) ?? survey;
  const wholeSurvey = held !== survey && held === survey.split('/')[0].trim();
  const at = `Survey ${held}${wholeSurvey ? ` (whole survey; ${survey} not held separately)` : ''}${placeName(record, 'village') ? `, ${placeName(record, 'village')}` : ''}`;
  const add = (itemKey: string, status: DdFinding['status'], text: string) => out.push({ itemKey, status, finding: `${at}: ${text}` });
  const land = rows(record, 'land_records');
  const holders = rows(record, 'holders').filter((h) => !asString(h.until));
  const names = unique(holders.map((h) => asString(h.name)));
  const khata = unique(land.map((l) => asString(l.khata_no)));
  const fresh = asRecord(record.freshness);
  const readOn = asString(fresh.land_records_read_on) ?? asString(fresh.holders_read_on) ?? asString(record.last_read);
  const read = readOn ? `read ${readOn}` : null;
  const areaSqm = asNumber(record.area_sqm);
  const area = unique(land.map((l) => asString(asRecord(l.area).as_printed)))[0] ?? (areaSqm !== null ? `${areaSqm} sq m` : null);
  const landClass = unique([asString(record.land_class), ...land.map((l) => asString(l.land_class))]);
  const tenure = unique([asString(record.tenure), ...land.map((l) => asString(l.tenure))]);

  if (names.length || khata.length) add('PATTA', 'PENDING', join([khata.length ? `patta ${khata.slice(0, 3).join(', ')}` : null, names.length ? `holder ${names.slice(0, 3).join('; ')}${names.length > 3 ? ` +${names.length - 3} more` : ''}` : null, read]));
  if (land.length) add('CHITTA', 'PENDING', join([`${land.length} land record(s)`, landClass[0], area, read]));
  const zones = unique(rows(record, 'planning').map((p) => join([pick(p, 'name', 'label'), asString(p.plan_status)], ' - ') || null));
  if (landClass.length || tenure.length || zones.length) add('LAND_CLASSIFICATION', 'PENDING', join([landClass.join(' / '), tenure.length ? `tenure ${tenure.join(' / ')}` : null, zones.length ? `master plan: ${zones.slice(0, 3).join('; ')}` : null]));
  if (area || asString(record.ulpin)) add('SURVEY', 'PENDING', join([area ? `area ${area}` : null, asString(record.ulpin) ? `ULPIN ${asString(record.ulpin)}` : null]));

  const cases = [...rows(record, 'court_cases'), ...rows(record, 'revenue_court_cases')];
  if (cases.length) add('LITIGATION', 'POTENTIAL_ISSUE', `${cases.length} possible court case(s): ${cases.slice(0, 2).map((c) => join([pick(c, 'cnr', 'case_no'), asString(c.court), asString(c.status)])).join('; ')}`);
  const charges = rows(record, 'charges');
  if (charges.length) add('MORTGAGE', 'POTENTIAL_ISSUE', `${charges.length} charge(s) recorded`);
  const notices = rows(record, 'notices');
  if (notices.length) add('MORTGAGE', 'POTENTIAL_ISSUE', `${notices.length} auction / public notice(s): ${notices.slice(0, 2).map((n) => join([asString(n.kind), asString(n.issuer), asString(n.on_date)])).join('; ')}`);
  for (const r of rows(record, 'restricted_land')) add(restrictedItem(asString(r.kind) ?? ''), 'POTENTIAL_ISSUE', `falls in ${join([asString(r.kind), asString(r.name)], ' - ') || 'restricted land'}`);
  const acquisition = rows(record, 'acquisition_in_village');
  if (acquisition.length) {
    const base = survey.split('/')[0].trim();
    const named = acquisition.some((a) => asArray(a.survey_numbers).map(asString).some((s) => s === survey || s === base));
    add('ACQUISITION_NOTIFICATION', named ? 'POTENTIAL_ISSUE' : 'PENDING', named ? 'this survey number is named in a land-acquisition notice' : `${acquisition.length} land-acquisition notice(s) in this village; survey not named`);
  }
  const deeds = rows(record, 'deeds');
  if (deeds.length) add('REGISTRATION', 'PENDING', `${deeds.length} registered deed(s) linked; not an encumbrance certificate`);
  const permits = rows(record, 'building_permissions');
  if (permits.length) add('APPROVAL', 'PENDING', `${permits.length} building permission(s) linked: ${permits.slice(0, 2).map((p) => join([pick(p, 'permit_no', 'request_id', 'approval_no', 'id'), asString(p.status)])).join('; ')}`);
  return out;
}

/** One row per due-diligence item: texts joined, the more serious status kept. */
export function mergeFindings(findings: DdFinding[]): DdFinding[] {
  const by = new Map<string, DdFinding>();
  for (const f of findings) {
    const cur = by.get(f.itemKey);
    by.set(f.itemKey, cur ? { itemKey: f.itemKey, status: cur.status === 'POTENTIAL_ISSUE' ? cur.status : f.status, finding: `${cur.finding} | ${f.finding}` } : f);
  }
  return [...by.values()].map((f) => ({ ...f, finding: f.finding.slice(0, 500) }));
}

/** A person's own entry is never replaced: only empty rows and rows an earlier provider lookup wrote. */
export function mayOverwrite(row: { status: string; finding: string | null; source: string | null } | undefined): boolean {
  if (!row) return true;
  if (row.status === 'VERIFIED' || row.status === 'CRITICAL_ISSUE') return false;
  return !row.finding || /^(India Property Register|LandLens)/.test(row.source ?? '');
}

/* ---------------- RERA and approvals ---------------- */

export async function fetchReraFinding(o: PropertyRegisterOptions, q: { state: string; regNo: string }): Promise<DdFinding | null> {
  const r = await find(o, '/rera/project', { state: q.state, reg_no: q.regNo });
  if (!r || !asString(r.reg_no)) return null;
  const cases = rows(r, 'court_cases').length;
  const status = asString(r.status);
  const bad = /revok|reject|cancel|laps|expir|withdraw/i.test(status ?? '');
  return { itemKey: 'RERA', status: bad || cases ? 'POTENTIAL_ISSUE' : 'PENDING', finding: join([asString(r.reg_no), asString(r.name), status, asString(r.completion_date) ? `completion ${asString(r.completion_date)}` : null, cases ? `${cases} possible court case(s) of the promoter` : null, asString(r.read_on) ? `read ${asString(r.read_on)}` : null], ' | ').slice(0, 500) };
}

export async function fetchApprovalFinding(o: PropertyRegisterOptions, q: { state: string; approvalNumber: string }): Promise<DdFinding | null> {
  const plans = rows((await find(o, '/building-plans/lookup', { no: q.approvalNumber, state: q.state })) ?? {}, 'plans');
  if (!plans.length) return null;
  const bad = plans.some((p) => /reject|refus|cancel|revok|not approved/i.test(asString(p.status) ?? ''));
  return { itemKey: 'APPROVAL', status: bad ? 'POTENTIAL_ISSUE' : 'PENDING', finding: `Approval ${q.approvalNumber}: ${plans.slice(0, 3).map((p) => join([pick(p, 'request_id', 'permit_no', 'id'), asString(p.status)])).join('; ')}`.slice(0, 500) };
}
