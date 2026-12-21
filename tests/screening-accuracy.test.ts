/**
 * Regressions found by a live accuracy run against public figures (2026-12-19).
 * All data here is made up; fetch is faked.
 */
import { describe, expect, it } from 'vitest';
import { compareDob, normalizeDob } from '@/lib/engines/normalize';
import { resolveEntity, type SubjectIdentity } from '@/lib/engines/entity-resolution';
import { classifyMedia } from '@/lib/engines/media';
import { dilisenseConnector } from '@/lib/external/live/dilisense';
import { cleanPartyName, roleFor, type CourtCase } from '@/lib/external/live/ecourts';

const subject: SubjectIdentity = { fullName: 'Arjun Ravi Menon', employers: [], occupation: null, cities: [], emails: [], phones: [], dob: '1970-03-05' };
const ctx = { purpose: 'test', consentSources: ['ALL'], maxResults: 10, now: new Date('2026-12-19T00:00:00Z') };

describe('date of birth comparison', () => {
  it('reads provider formats as the same date', () => {
    expect(normalizeDob('05/03/1970')).toBe('1970-03-05');
    expect(normalizeDob('5-3-1970')).toBe('1970-03-05');
    expect(normalizeDob('1970-03-05T00:00:00Z')).toBe('1970-03-05');
    expect(normalizeDob('00/00/1970')).toBe('1970');
    expect(normalizeDob('1970')).toBe('1970');
    expect(normalizeDob('unknown')).toBeNull();
    expect(compareDob('1970-03-05', '05/03/1970')).toBe('FULL');
    expect(compareDob('1970-03-05', '1970')).toBe('PARTIAL');
    expect(compareDob('1970-03-05', '1971')).toBe('DIFFERS');
    expect(compareDob('1970-03-05', '06/03/1970')).toBe('DIFFERS');
  });

  it('a dd/mm/yyyy record with the same date is a match, not "differs"', () => {
    const m = resolveEntity(subject, { name: 'Arjun Ravi Menon', dob: '05/03/1970' });
    expect(m.reasons).toContain('Date of birth match');
    expect(m.score).toBe(45);
  });

  it('a year-only record of the same year is a partial match without penalty', () => {
    const m = resolveEntity(subject, { name: 'Arjun Ravi Menon', dob: '1970' });
    expect(m.reasons.some((r) => r.startsWith('Date of birth partial match'))).toBe(true);
    expect(m.score).toBe(35);
  });
});

describe('Dilisense screen scoring', () => {
  it('scores the hit that carries the client DOB, in Dilisense date format', async () => {
    const body = {
      total_hits: 2,
      found_records: [
        { source_type: 'PEP', name: 'Arjun Menon', pep_type: 'POLITICIAN', date_of_birth: ['12/08/1955'] },
        { source_type: 'PEP', name: 'Arjun Ravi Menon', pep_type: 'POLITICIAN', date_of_birth: ['05/03/1970'] },
      ],
    };
    const fetchImpl = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
    const [, pep] = await dilisenseConnector({ apiKey: 'k', fetchImpl }).searchSanctions!(subject, ctx);
    expect(pep.candidate).toMatchObject({ name: 'Arjun Ravi Menon', dob: '05/03/1970' });
    const m = resolveEntity(subject, pep.candidate);
    expect(m.reasons).toContain('Date of birth match');
    expect(m.reasons).not.toContain('Date of birth differs');
  });
});

describe('eCourts party role', () => {
  const kase = (petitioners: string[], respondents: string[]): CourtCase => ({ cnr: null, caseNumber: '1/2025', title: 't', petitioner: petitioners[0] ?? null, respondent: respondents[0] ?? null, petitioners, respondents, court: null, caseType: null, status: null, filingDate: null, nextHearing: null, lastOrderDate: null, url: null, district: null });

  it('prefers the exact party over a relative listed first', () => {
    expect(roleFor('Arjun Menon', kase(['Lakshmi Arjun Menon'], ['Shri. Arjun Menon']))).toEqual({ role: 'RESPONDENT', matchedName: 'Shri. Arjun Menon' });
  });

  it('drops "and Anr" / "& Ors." from party names', () => {
    expect(cleanPartyName('Arjun Menon and Anr')).toBe('Arjun Menon');
    expect(cleanPartyName('Arjun Menon & Ors.')).toBe('Arjun Menon');
    expect(roleFor('Arjun Menon', kase(['State'], ['Arjun Menon and Anr']))).toEqual({ role: 'RESPONDENT', matchedName: 'Arjun Menon and Anr' });
  });
});

describe('adverse media wording', () => {
  it('flags fugitive / ED actions / money laundering as serious', () => {
    expect(classifyMedia('Jewellery owned by fugitive businessman to be auctioned', 6)).toMatchObject({ category: 'POTENTIAL_ADVERSE', severity: 'MEDIUM' });
    expect(classifyMedia('ED searches three premises of a diamond trader', 6)).toMatchObject({ category: 'POTENTIAL_ADVERSE', severity: 'MEDIUM' });
    expect(classifyMedia('Money laundering case continues, agency tells court', 4).severity).toBe('MEDIUM');
  });

  it('does not read the English word "ed" as the Enforcement Directorate', () => {
    expect(classifyMedia('Interview with Ed, founder of a design studio', 6).category).not.toBe('POTENTIAL_ADVERSE');
  });
});
