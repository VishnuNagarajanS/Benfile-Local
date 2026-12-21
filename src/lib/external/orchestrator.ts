/**
 * External Intelligence Orchestrator.
 *
 * Client Search Requested -> consent / lawful purpose -> normalise identity ->
 * connectors (government, corporate, professional, web, social, media) ->
 * entity resolution -> de-duplication -> evidence ranking -> stored PENDING for
 * human review -> Client 360 updated only after review.
 */
import type { CanonicalProfile } from '@/lib/canonical/types';
import { requiresHumanReview, resolveEntity, type MatchResult, type MatchStatus, type SubjectIdentity } from '@/lib/engines/entity-resolution';
import { classifyMedia } from '@/lib/engines/media';
import { composeRegistry, disabledSandboxes } from './live';
import { SANDBOX_CONNECTORS } from './sandbox-connectors';
import type { ConnectorCapability, ConnectorContext, ExternalConnector, RawFinding } from './types';

export interface ResolvedFinding extends RawFinding {
  connectorKey: string;
  connectorName: string;
  sourceKey: string;
  sourceClass: ExternalConnector['sourceClass'];
  tier: ExternalConnector['tier'];
  mode: ExternalConnector['mode'];
  match: MatchResult;
  severity: 'INFO' | 'LOW' | 'MEDIUM' | 'HIGH';
  categoryLabel: string;
  humanReviewRequired: boolean;
  retrievedAt: string;
}

export interface OrchestrationResult {
  subject: SubjectIdentity;
  connectorsRun: string[];
  connectorsSkipped: Array<{ key: string; reason: string }>;
  findings: ResolvedFinding[];
  /** `connectorKey:recordId` of records scored NOT_A_MATCH and left out. */
  droppedRecords: string[];
  /** Per connector that ran: records the provider returned and how many were kept (so "found nothing" is visible). */
  sourceCounts: Record<string, { returned: number; kept: number }>;
  summary: Record<string, number>;
}

/**
 * Registry = configured LIVE connectors (src/lib/external/live) + the sandbox
 * connectors they do not supersede. Built lazily so tests and builds without
 * provider credentials keep the deterministic sandbox behaviour.
 */
let registry: ExternalConnector[] | null = null;
const extra: ExternalConnector[] = [];
function getRegistry(): ExternalConnector[] {
  if (!registry) registry = [...composeRegistry(SANDBOX_CONNECTORS), ...extra];
  return registry;
}
export function listConnectors(): ExternalConnector[] {
  return getRegistry();
}
export function registerConnector(c: ExternalConnector) {
  if (!extra.some((x) => x.key === c.key)) extra.push(c);
  registry = null;
}
/** Test hook - rebuild the registry from the current environment. */
export function resetConnectorRegistry() {
  registry = null;
}

/** Builds the matching subject from the canonical profile (masked profile is fine; hashes are passed separately). */
export function buildSubject(p: CanonicalProfile, extra: { emailHashes?: string[]; phoneHashes?: string[]; pan?: string | null } = {}): SubjectIdentity {
  const employers = [...p.employment.records].sort((a, b) => (a.status === 'CURRENT' ? -1 : 1) - (b.status === 'CURRENT' ? -1 : 1)).map((r) => r.employer.name);
  return {
    fullName: p.person.fullName.value,
    employers: [...new Set(employers)],
    occupation: p.person.occupation.value,
    cities: [...new Set(p.addresses.map((a) => a.city).filter((c): c is string => !!c))],
    emails: [],
    phones: [],
    emailHashes: extra.emailHashes ?? [],
    phoneHashes: extra.phoneHashes ?? [],
    dob: p.person.dateOfBirth.value,
    pan: extra.pan ?? null,
    din: null,
    uan: null,
    websites: [],
  };
}

/** Screening outcomes ("no hits" included) are evidence that a check ran, so they are kept whatever the match. */
const ALWAYS_KEPT = new Set<RawFinding['resultType']>(['SANCTIONS_SCREEN', 'PEP_SCREEN']);

const CAP_ORDER: ConnectorCapability[] = ['verifyIdentity', 'searchCompanies', 'searchDirectorships', 'searchSanctions', 'searchLegalRecords', 'searchEmployment', 'searchProfessionalProfiles', 'searchPerson', 'searchAssets', 'searchPublicSocialProfiles', 'searchMedia'];

export async function runExternalSearch(
  subject: SubjectIdentity,
  opts: { purpose: string; consentSources: string[]; connectorKeys?: string[]; now?: Date; maxResults?: number },
): Promise<OrchestrationResult> {
  const now = opts.now ?? new Date();
  const ctx: ConnectorContext = { purpose: opts.purpose, consentSources: opts.consentSources, maxResults: opts.maxResults ?? 25, now };
  const all = getRegistry();
  const wanted = opts.connectorKeys?.length ? all.filter((c) => opts.connectorKeys!.includes(c.key)) : all;
  const connectorsRun: string[] = [];
  const connectorsSkipped: OrchestrationResult['connectorsSkipped'] = [];
  for (const c of disabledSandboxes(SANDBOX_CONNECTORS)) {
    if (!opts.connectorKeys?.length || opts.connectorKeys.includes(c.key)) connectorsSkipped.push({ key: c.key, reason: 'No live provider connected for this source (sandbox data is off)' });
  }
  const raw: Array<{ c: ExternalConnector; f: RawFinding }> = [];

  for (const c of wanted) {
    const missing = c.requiresConsentFor.filter((s) => !opts.consentSources.includes(s) && !opts.consentSources.includes('ALL'));
    if (missing.length) {
      connectorsSkipped.push({ key: c.key, reason: `Consent does not authorise: ${missing.join(', ')}` });
      continue;
    }
    connectorsRun.push(c.key);
    for (const cap of CAP_ORDER) {
      const fn = c[cap];
      if (typeof fn !== 'function') continue;
      try {
        const items = await (fn as (s: SubjectIdentity, ctx: ConnectorContext) => Promise<RawFinding[]>).call(c, subject, ctx);
        for (const f of items.slice(0, ctx.maxResults)) raw.push({ c, f });
      } catch (e) {
        connectorsSkipped.push({ key: c.key, reason: `${cap} failed: ${(e as Error).message}` });
      }
    }
  }

  // De-duplicate by connector + recordId, then by URL.
  const seen = new Set<string>();
  const findings: ResolvedFinding[] = [];
  const droppedRecords: string[] = [];
  const sourceCounts: OrchestrationResult['sourceCounts'] = {};
  for (const key of connectorsRun) sourceCounts[key] = { returned: 0, kept: 0 };
  for (const { c } of raw) sourceCounts[c.key] = { returned: (sourceCounts[c.key]?.returned ?? 0) + 1, kept: 0 };
  for (const { c, f } of raw) {
    const k = `${c.key}:${f.recordId}`;
    const uk = f.url ? `url:${f.url}` : k;
    if (seen.has(k) || seen.has(uk)) continue;
    seen.add(k);
    seen.add(uk);
    const match = resolveEntity(subject, { ...f.candidate, officialRecordMatch: f.officialRecordMatch });
    // A record that is not about this person is noise: it is counted, not stored. Screening outcomes are always kept.
    if (match.status === 'NOT_A_MATCH' && !ALWAYS_KEPT.has(f.resultType)) {
      droppedRecords.push(k);
      continue;
    }
    const text = `${f.title} ${f.excerpt ?? ''}`;
    const media = f.resultType === 'NEWS' || f.resultType === 'WEB_MENTION' ? classifyMedia(text, c.tier) : null;
    const legal = f.resultType === 'LEGAL_RECORD';
    const screen = f.resultType === 'SANCTIONS_SCREEN' || f.resultType === 'PEP_SCREEN';
    const severity: ResolvedFinding['severity'] = media ? media.severity : legal ? 'MEDIUM' : screen ? screenSeverity((f.data.hits as number) ?? 0, match.status) : 'INFO';
    findings.push({
      ...f,
      connectorKey: c.key,
      connectorName: c.name,
      sourceKey: c.sourceKey,
      sourceClass: c.sourceClass,
      tier: c.tier,
      mode: c.mode,
      match,
      severity,
      category: media ? media.category : (f.category ?? f.resultType),
      categoryLabel: media ? media.label : legal ? 'Legal record - role and identity require review' : (f.category ?? f.resultType),
      humanReviewRequired: media?.humanReviewRequired || legal || requiresHumanReview(match.status),
      retrievedAt: now.toISOString(),
    });
  }

  // Evidence ranking: trust tier first, then match score, then severity.
  const sevRank = { HIGH: 3, MEDIUM: 2, LOW: 1, INFO: 0 };
  findings.sort((a, b) => a.tier - b.tier || b.match.score - a.match.score || sevRank[b.severity] - sevRank[a.severity]);

  const summary: Record<string, number> = {};
  for (const f of findings) summary[f.resultType] = (summary[f.resultType] ?? 0) + 1;
  summary.total = findings.length;
  summary.reviewRequired = findings.filter((f) => f.humanReviewRequired).length;
  summary.adverse = findings.filter((f) => f.category === 'POTENTIAL_ADVERSE').length;
  summary.lowConfidence = findings.filter((f) => f.match.status === 'LOW_CONFIDENCE').length;
  summary.droppedNotAMatch = droppedRecords.length;
  for (const f of findings) if (sourceCounts[f.connectorKey]) sourceCounts[f.connectorKey].kept++;
  return { subject, connectorsRun, connectorsSkipped, findings, droppedRecords, sourceCounts, summary };
}

/**
 * A screen hit is only as serious as its match to the client: a listed person who scores as someone
 * else is noted (LOW) for the reviewer to clear, not raised as a HIGH risk.
 */
export function screenSeverity(hits: number, status: MatchStatus): ResolvedFinding['severity'] {
  if (!hits) return 'INFO';
  if (status === 'NOT_A_MATCH') return 'LOW';
  if (status === 'LOW_CONFIDENCE') return 'MEDIUM';
  return 'HIGH';
}
