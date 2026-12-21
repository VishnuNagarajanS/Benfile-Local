/**
 * Matches a search result's own text (title + snippet) against the subject.
 *
 * Search engines return pages for a query; they do not say the page is about
 * this person. So the candidate attributes for a web / news result must come
 * from what the result actually says, not from what we searched for. A result
 * whose text never names the subject as a person (e.g. only "Sir Ratan Tata
 * Trust") carries nothing a reviewer can judge and is dropped.
 *
 * Build the matcher once per search; every regex is compiled up front.
 */
import type { CandidateAttributes, SubjectIdentity } from '@/lib/engines/entity-resolution';
import { cityVariants, normalizeName } from '@/lib/engines/normalize';

/** A name followed by one of these is an organisation / place named after someone, not the person. */
const ORG_SUFFIX = new Set([
  'TRUST', 'TRUSTS', 'FOUNDATION', 'GROUP', 'SONS', 'LTD', 'LIMITED', 'PVT', 'PRIVATE', 'LLP', 'INC', 'CORP', 'CORPORATION',
  'HOSPITAL', 'INSTITUTE', 'MEMORIAL', 'AWARD', 'AWARDS', 'PRIZE', 'ROAD', 'MARG', 'STREET', 'NAGAR', 'COLLEGE', 'SCHOOL',
  'UNIVERSITY', 'CENTRE', 'CENTER', 'CHAIR', 'SCHOLARSHIP', 'FUND', 'STADIUM', 'HALL', 'LIBRARY', 'AUDITORIUM',
]);
/** "X's younger brother" / "brother of the late X": the article is about the relative, not X. */
const KIN = 'BROTHER|BROTHERS|SISTER|SISTERS|SON|SONS|DAUGHTER|DAUGHTERS|WIFE|HUSBAND|NEPHEW|NIECE|FATHER|MOTHER|COUSIN|GRANDSON|GRANDDAUGHTER|WIDOW|SIBLING|SIBLINGS|IN LAW';
const KIN_AFTER = new RegExp(`^S (?:[A-Z]+ ){0,2}(?:HALF )?(?:${KIN})(?: |$)`);
const KIN_BEFORE = new RegExp(`(?:^| )(?:${KIN}) OF (?:THE )?(?:LATE )?$`);
/** Words that only describe the company form; dropped to get the employer's core name. */
const COMPANY_FORM = new Set(['GROUP', 'LTD', 'LIMITED', 'PVT', 'PRIVATE', 'LLP', 'INC', 'CORP', 'CORPORATION', 'CO', 'COMPANY', 'INDIA', 'THE']);

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", nbsp: ' ', lt: '<', gt: '>', '#39': "'" };

/** Upper-case, tags and entities removed, every non-alphanumeric run collapsed to one space. */
export function normalizeText(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#\d+|[a-z]+);/gi, (m, e: string) => ENTITIES[e.toLowerCase()] ?? (e.startsWith('#') ? String.fromCharCode(Number(e.slice(1))) : m))
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const phrase = (p: string) => new RegExp(`(?:^| )${esc(p)}(?= |$)`);

export interface TextMatch {
  /** The subject is named as a person in the text. */
  nameAsPerson: boolean;
  /** Candidate attributes for entity resolution - only what the text supports. */
  candidate: CandidateAttributes;
  /** Human-readable list of what the text matched, kept on the finding record. */
  matched: string[];
}

export interface SubjectTextMatcher {
  match(title: string | null, excerpt: string | null): TextMatch;
}

export function subjectTextMatcher(s: SubjectIdentity): SubjectTextMatcher {
  const tokens = normalizeName(s.fullName).split(' ').filter(Boolean);
  // "Ratan Naval Tata" in the subject also accepts "Ratan N Tata" and "Ratan Tata"; a two-part
  // subject name accepts one unknown middle name or initial ("Ratan Tata" ~ "Ratan Naval Tata").
  const nameRe = tokens.length === 0
    ? null
    : tokens.length === 1
      ? new RegExp(`(?:^| )(${esc(tokens[0])})(?= |$)`, 'g')
      : new RegExp(
          `(?:^| )(${esc(tokens[0])}${
            tokens.length === 2
              ? '(?: [A-Z][A-Z0-9]*)?'
              : tokens.slice(1, -1).map((t) => `(?: (?:${esc(t)}|${esc(t[0])}))?`).join('')
          } ${esc(tokens[tokens.length - 1])})(?= |$)`,
          'g',
        );

  const nameTokenSet = new Set(tokens);
  const employerRes = s.employers
    .map((e) => {
      const full = normalizeName(e).replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
      const core = full.split(' ').filter((t) => !COMPANY_FORM.has(t)).join(' ');
      // A core that is only the person's own surname ("Tata") proves nothing - every mention of the name has it.
      const coreUsable = core && core !== full && !core.split(' ').every((t) => nameTokenSet.has(t));
      const res = [full, ...(coreUsable ? [core] : [])].filter(Boolean).map(phrase);
      return { employer: e, res };
    })
    .filter((x) => x.res.length);
  const cityRes = s.cities.map((c) => ({ city: c, res: cityVariants(c).map(phrase) })).filter((x) => x.res.length);
  const occWord = normalizeName(s.occupation).split(' ')[0] ?? '';
  // Prefix match so "Industrialist" also finds "industrialists".
  const occRe = occWord.length >= 4 ? new RegExp(`(?:^| )${esc(occWord)}`) : null;

  /** True when the text names the subject as a person - not as a trust/company/road, not only as someone's relative. */
  const namesPerson = (text: string): boolean => {
    if (!nameRe) return false;
    for (const m of text.matchAll(nameRe)) {
      const start = m.index! + (m[0].startsWith(' ') ? 1 : 0);
      const after = text.slice(m.index! + m[0].length).trimStart();
      const next = after.split(' ', 1)[0];
      if (ORG_SUFFIX.has(next) || KIN_AFTER.test(after) || KIN_BEFORE.test(text.slice(0, start))) continue;
      return true;
    }
    return false;
  };

  return {
    match(title, excerpt) {
      const text = normalizeText(`${title ?? ''} . ${excerpt ?? ''}`);
      const nameAsPerson = namesPerson(text);
      const inTitle = nameAsPerson && namesPerson(normalizeText(title ?? ''));
      const rest = nameRe ? text.replace(nameRe, ' ') : text;
      const matched: string[] = [];
      const candidate: CandidateAttributes = { name: nameAsPerson ? s.fullName : null, headlineSubject: inTitle };
      if (nameAsPerson) matched.push(inTitle ? 'name (in headline)' : 'name');
      const emp = employerRes.find((x) => x.res.some((r) => r.test(rest)));
      if (emp) {
        candidate.employer = emp.employer;
        matched.push(`employer: ${emp.employer}`);
      }
      const city = cityRes.find((x) => x.res.some((r) => r.test(rest)));
      if (city) {
        candidate.city = city.city;
        matched.push(`city: ${city.city}`);
      }
      if (occRe && s.occupation && occRe.test(rest)) {
        candidate.occupation = s.occupation;
        matched.push(`occupation: ${s.occupation}`);
      }
      return { nameAsPerson, candidate, matched };
    },
  };
}
