/**
 * Candidate attributes read from a search result's own text (title + snippet).
 *
 * A web or news hit has no structured person record, so only what the text actually shows is
 * offered to entity resolution. The searched name is never assumed: a page that does not name the
 * client scores no name match, and with nothing else corroborated it is dropped as not this person.
 */
import type { CandidateAttributes, SubjectIdentity } from '@/lib/engines/entity-resolution';
import { normalizeName } from '@/lib/engines/normalize';

const COMPANY_SUFFIXES = new Set(['PVT', 'PRIVATE', 'LTD', 'LIMITED', 'LLP', 'INC', 'CO', 'COMPANY', 'CORP', 'CORPORATION', 'INDIA']);

export function candidateFromText(s: SubjectIdentity, text: string): CandidateAttributes {
  const words = ` ${normalizeName(text)} `;
  const has = (v: string) => {
    const n = normalizeName(v);
    return !!n && words.includes(` ${n} `);
  };

  const tokens = normalizeName(s.fullName).split(' ').filter(Boolean);
  const present = tokens.filter((t) => has(t));
  // Every part of the name appears -> the name; most parts -> those parts (a partial match); otherwise none.
  const name = !tokens.length ? null : present.length === tokens.length ? s.fullName : present.length >= 2 && present.length * 2 > tokens.length ? present.join(' ') : null;

  // "ABC Technologies Pvt Ltd" counts when the text says "ABC Technologies".
  const core = (e: string) => normalizeName(e).split(' ').filter((t) => !COMPANY_SUFFIXES.has(t)).join(' ');
  const employer = s.employers.find((e) => has(e) || (core(e).length >= 4 && has(core(e)))) ?? null;
  const city = s.cities.find((c) => has(c)) ?? null;
  return { name, employer, city };
}
