import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import sample from '../fixtures/india-composite-sample.json';
import { indiaKycCompositeAdapter } from '@/lib/providers/india-kyc-composite';
import { buildSubject, registerConnector, resetConnectorRegistry, runExternalSearch, screenSeverity } from '@/lib/external/orchestrator';
import { compareTimeline } from '@/lib/external/timeline';

const NOW = new Date('2026-09-06T00:00:00Z');
const profile = indiaKycCompositeAdapter.normalize(sample).profile;

describe('external intelligence orchestrator', () => {
  // The illustrative sandbox connectors are opt-in; these tests exercise the pipeline with them.
  beforeAll(() => {
    process.env.EXTERNAL_SANDBOX = 'true';
    resetConnectorRegistry();
  });
  afterAll(() => {
    delete process.env.EXTERNAL_SANDBOX;
    resetConnectorRegistry();
  });

  it('refuses connectors the consent does not authorise', async () => {
    const r = await runExternalSearch(buildSubject(profile), { purpose: 'KYC', consentSources: ['CORPORATE'], now: NOW });
    expect(r.connectorsRun).toEqual(['mca-sandbox', 'gst-sandbox']);
    expect(r.connectorsSkipped.some((s) => s.key === 'social-sandbox')).toBe(true);
  });

  it('runs all sandbox connectors, resolves entities and ranks by trust tier', async () => {
    const r = await runExternalSearch(buildSubject(profile), { purpose: 'KYC', consentSources: ['ALL'], now: NOW });
    expect(r.findings.length).toBeGreaterThan(8);
    expect(r.findings[0].tier).toBe(1);
    for (const f of r.findings) {
      expect(f.mode).toBe('SANDBOX');
      expect(f.match.reasons.length + f.match.gaps.length).toBeGreaterThan(0);
    }
    const employerRecord = r.findings.find((f) => f.resultType === 'CORPORATE_RECORD')!;
    expect(employerRecord.match.status).toBe('CONFIRMED');
    const linkedin = r.findings.find((f) => f.recordId.startsWith('pro:linkedin'))!;
    expect(linkedin.match.status).toBe('HIGH_CONFIDENCE');
    const insta = r.findings.find((f) => f.recordId.startsWith('social:instagram'))!;
    expect(['LOW_CONFIDENCE', 'POSSIBLE_MATCH']).toContain(insta.match.status);
    expect(insta.humanReviewRequired).toBe(true);
    const adverse = r.findings.find((f) => f.category === 'POTENTIAL_ADVERSE')!;
    expect(adverse.categoryLabel).toMatch(/Human review required/);
    expect(adverse.match.status).not.toBe('CONFIRMED');
    const court = r.findings.find((f) => f.resultType === 'LEGAL_RECORD')!;
    expect(court.entityRole).toBe('RESPONDENT');
    expect(court.humanReviewRequired).toBe(true);
    expect(r.summary.total).toBe(r.findings.length);
  });
});

describe('weak-match filtering', () => {
  const subject = { ...buildSubject(profile), fullName: 'Rohan Kumar Mehta' };
  const finding = (recordId: string, resultType: any, candidate: Record<string, unknown>, data: Record<string, unknown> = {}) => ({ recordId, resultType, title: recordId, excerpt: null, url: null, publishedAt: null, sourceName: 'test', candidate, data });
  beforeAll(() => {
    registerConnector({
      key: 'weak-test',
      name: 'Weak test',
      sourceKey: 'WEB',
      sourceClass: 'PUBLIC_WEB',
      tier: 6,
      mode: 'LIVE',
      capabilities: ['searchPerson'],
      requiresConsentFor: [],
      async searchPerson() {
        return [
          finding('same-name', 'WEB_MENTION', { name: 'Rohan Kumar Mehta' }),
          finding('other-person', 'WEB_MENTION', { name: 'Priya Sharma' }),
          finding('nothing-shown', 'WEB_MENTION', { name: null }),
          finding('sanctions-screen', 'SANCTIONS_SCREEN', { name: 'Someone Else' }, { hits: 0 }),
          finding('pep-screen', 'PEP_SCREEN', { name: 'S. Nagarajan' }, { hits: 1 }),
        ];
      },
    });
  });
  it('leaves out records that are not this person but keeps screening outcomes', async () => {
    const r = await runExternalSearch(subject, { purpose: 'KYC', consentSources: ['ALL'], connectorKeys: ['weak-test'], now: NOW });
    expect(r.findings.map((f) => f.recordId).sort()).toEqual(['pep-screen', 'same-name', 'sanctions-screen']);
    const pep = r.findings.find((f) => f.recordId === 'pep-screen')!;
    expect(pep.match.status).toBe('NOT_A_MATCH');
    expect(pep.severity).toBe('LOW');
    expect(pep.humanReviewRequired).toBe(true);
    expect(r.droppedRecords.sort()).toEqual(['weak-test:nothing-shown', 'weak-test:other-person']);
    expect(r.summary.droppedNotAMatch).toBe(2);
    expect(r.findings.find((f) => f.recordId === 'same-name')!.match.status).toBe('LOW_CONFIDENCE');
    expect(r.sourceCounts['weak-test']).toEqual({ returned: 5, kept: 3 });
  });
  it('reports sources whose sandbox is off', async () => {
    const r = await runExternalSearch(subject, { purpose: 'KYC', consentSources: ['ALL'], now: NOW });
    expect(r.connectorsSkipped.find((s) => s.key === 'media-sandbox')?.reason).toMatch(/sandbox data is off/);
  });
});

describe('screen severity', () => {
  it('raises a screen hit only as far as its match to the client', () => {
    expect(screenSeverity(0, 'CONFIRMED')).toBe('INFO');
    expect(screenSeverity(1, 'NOT_A_MATCH')).toBe('LOW');
    expect(screenSeverity(2, 'LOW_CONFIDENCE')).toBe('MEDIUM');
    expect(screenSeverity(1, 'POSSIBLE_MATCH')).toBe('HIGH');
    expect(screenSeverity(1, 'CONFIRMED')).toBe('HIGH');
  });
});

describe('career timeline comparison', () => {
  it('finds the sandbox LinkedIn timeline consistent with EPFO', () => {
    const c = compareTimeline(
      [
        { from: '2015-07', to: '2018-04', organisation: 'XYZ Solutions LLP' },
        { from: '2018-05', to: null, organisation: 'ABC Technologies Pvt Ltd' },
      ],
      profile,
    );
    expect(c.status).toBe('CONSISTENT');
  });
  it('flags an unknown employer as inconsistency requiring review, not deception', () => {
    const c = compareTimeline([{ from: '2019-01', to: '2020-01', organisation: 'Ghost Corp' }], profile);
    expect(c.status).toBe('INCONSISTENCY_REQUIRING_REVIEW');
    expect(c.explanation).toMatch(/not evidence of misrepresentation/);
  });
});
