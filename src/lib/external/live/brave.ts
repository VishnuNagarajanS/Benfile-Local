/**
 * Brave Search live connectors (catalogue 10.2 web search, 10.5 news search).
 *
 * Web mentions are Tier 6 public web; news is Tier 4 and flows through the
 * adverse-media classifier in the orchestrator. Queries are built from the
 * subject's name plus one corroborating attribute (employer or city) so that
 * common names do not flood the review queue. Nothing sensitive (PAN, phone,
 * e-mail, DOB) is ever sent to a search engine.
 *
 * A result only counts for what its own title + snippet say (see text-match):
 * the match score comes from the text, and results that never name the subject
 * as a person are dropped instead of filling the review queue.
 */
import { createHash } from 'node:crypto';
import type { SubjectIdentity } from '@/lib/engines/entity-resolution';
import { searchNameForms } from '@/lib/engines/normalize';
import { asArray, asRecord, asString, httpRequest, pick, setRateLimit } from '@/lib/integrations/http';
import type { ConnectorContext, ExternalConnector, RawFinding } from '../types';
import { normalizeText, subjectTextMatcher, type SubjectTextMatcher } from './text-match';

const STOP = new Set(['THE', 'AND', 'FOR', 'WITH', 'FROM', 'THAT', 'THIS', 'ARE', 'WAS', 'HAS', 'HAVE', 'WILL', 'MAY', 'NEWS', 'LATEST', 'SAYS', 'SAID', 'OVER', 'AFTER', 'INTO', 'ITS', 'HIS', 'HER', 'WHO', 'WHAT', 'HOW', 'WHY']);

/** Significant headline words, with the trailing " - Source" / " | Section" stripped. */
function headlineWords(title: string, ignore: Set<string>): Set<string> {
  const head = title.split(/\s[|\u2013\u2014-]\s/)[0];
  return new Set(normalizeText(head).split(' ').filter((t) => t.length > 2 && !STOP.has(t) && !ignore.has(t)));
}

/**
 * The same story syndicated by many outlets is one thing to review, not ten.
 * Keeps the first (most relevant) report and lists the others on it.
 * The subject's own name is ignored: every result contains it.
 * Same story = at least 3 shared headline words covering 60% of the shorter headline.
 */
export function collapseSameStory(findings: RawFinding[], subjectName?: string | null): RawFinding[] {
  const ignore = new Set(normalizeText(subjectName ?? '').split(' ').filter(Boolean));
  const kept: { f: RawFinding; words: Set<string> }[] = [];
  for (const f of findings) {
    const words = headlineWords(f.title, ignore);
    const same = kept.find((k) => {
      let inter = 0;
      for (const w of words) if (k.words.has(w)) inter++;
      return inter >= 3 && inter / Math.min(words.size, k.words.size) >= 0.6;
    });
    if (!same) {
      kept.push({ f, words });
      continue;
    }
    const also = ((same.f.data.alsoReportedBy as { source: string; url: string | null }[] | undefined) ?? []);
    also.push({ source: f.sourceName, url: f.url });
    same.f.data.alsoReportedBy = also;
  }
  return kept.map((k) => k.f);
}

const WEB_URL = 'https://api.search.brave.com/res/v1/web/search';
const NEWS_URL = 'https://api.search.brave.com/res/v1/news/search';
setRateLimit('brave', 50);

export interface BraveOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  webUrl?: string;
  newsUrl?: string;
}

const rid = (...parts: string[]) => createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 12);

/**
 * Quoted name plus the strongest public corroborator we hold. With a middle name the query accepts either form,
 * ("Nandan Mohanrao Nilekani" OR "Nandan Nilekani"), because the press and most pages drop Indian middle names.
 * Each result is still scored only on what its own text says (text-match accepts both forms).
 */
export function buildQuery(s: SubjectIdentity): string | null {
  const forms = searchNameForms(s.fullName);
  if (!forms.length) return null;
  const name = forms.length === 1 ? `"${forms[0]}"` : `(${forms.map((f) => `"${f}"`).join(' OR ')})`;
  const extra = s.employers[0] ?? s.cities[0] ?? s.occupation ?? '';
  return extra ? `${name} "${extra}"` : name;
}

/** ISO date from Brave's page_age / age fields when parseable. */
function publishedAt(r: Record<string, unknown>): string | null {
  const raw = pick(r, 'page_age', 'age', 'date');
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function hostOf(r: Record<string, unknown>, url: string | null): string {
  const meta = asRecord(r.meta_url);
  const profile = asRecord(r.profile);
  return asString(profile.name) ?? asString(meta.hostname) ?? (url ? new URL(url).hostname : 'web');
}

function toFinding(r: Record<string, unknown>, matcher: SubjectTextMatcher, query: string, kind: 'WEB_MENTION' | 'NEWS'): RawFinding | null {
  const url = pick(r, 'url');
  const title = pick(r, 'title');
  if (!url || !title) return null;
  const excerpt = pick(r, 'description', 'snippet');
  const tm = matcher.match(title, excerpt);
  if (!tm.nameAsPerson) return null;
  const host = hostOf(r, url);
  return {
    recordId: `${kind === 'NEWS' ? 'news' : 'web'}:${rid(url)}`,
    resultType: kind,
    title,
    excerpt,
    url,
    publishedAt: publishedAt(r),
    sourceName: host,
    candidate: { ...tm.candidate, website: host },
    data: { host, language: asString(r.language), familyFriendly: r.family_friendly ?? null, query, textMatched: tm.matched },
    category: kind === 'NEWS' ? 'MEDIA' : 'WEB',
  };
}

export function braveWebConnector(o: BraveOptions): ExternalConnector {
  return {
    key: 'brave-web',
    name: 'Brave Web Search',
    sourceKey: 'WEB',
    sourceClass: 'PUBLIC_WEB',
    tier: 6,
    mode: 'LIVE',
    capabilities: ['searchPerson'],
    requiresConsentFor: ['WEB'],
    async searchPerson(s: SubjectIdentity, ctx: ConnectorContext): Promise<RawFinding[]> {
      const q = buildQuery(s);
      if (!q) return [];
      const res = await httpRequest(o.webUrl ?? WEB_URL, {
        provider: 'brave',
        headers: { 'x-subscription-token': o.apiKey },
        query: { q, count: Math.min(ctx.maxResults, 20), country: 'IN', search_lang: 'en', safesearch: 'moderate', text_decorations: false },
        fetchImpl: o.fetchImpl,
      });
      const results = asArray(asRecord(asRecord(res.data).web).results);
      const matcher = subjectTextMatcher(s);
      return results.map((r) => toFinding(asRecord(r), matcher, q, 'WEB_MENTION')).filter((f): f is RawFinding => !!f);
    },
  };
}

export function braveNewsConnector(o: BraveOptions): ExternalConnector {
  return {
    key: 'brave-news',
    name: 'Brave News Search',
    sourceKey: 'NEWS',
    sourceClass: 'NEWS_MEDIA',
    tier: 4,
    mode: 'LIVE',
    capabilities: ['searchMedia'],
    requiresConsentFor: ['MEDIA'],
    async searchMedia(s: SubjectIdentity, ctx: ConnectorContext): Promise<RawFinding[]> {
      const q = buildQuery(s);
      if (!q) return [];
      const res = await httpRequest(o.newsUrl ?? NEWS_URL, {
        provider: 'brave',
        headers: { 'x-subscription-token': o.apiKey },
        query: { q, count: Math.min(ctx.maxResults, 20), country: 'IN', search_lang: 'en', freshness: 'py', text_decorations: false },
        fetchImpl: o.fetchImpl,
      });
      const results = asArray(asRecord(res.data).results);
      const matcher = subjectTextMatcher(s);
      return collapseSameStory(results.map((r) => toFinding(asRecord(r), matcher, q, 'NEWS')).filter((f): f is RawFinding => !!f), s.fullName);
    },
  };
}
