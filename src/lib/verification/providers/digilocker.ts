/**
 * DigiLocker requester API (catalogue 1.4) - client-initiated OAuth 2.0 with PKCE.
 *
 * Spec read (public): Requester API Specification v1.12 (Oct 2023), linked from apisetu.gov.in/digilocker.
 *   GET  {base}/oauth2/1/authorize   response_type=code, client_id, redirect_uri, state, code_challenge(S256)
 *   POST {base}/oauth2/1/token       form: code, grant_type, client_id, client_secret, redirect_uri, code_verifier
 *   GET  {base}/oauth2/2/files/issued    Bearer
 *   GET  {base}/oauth2/3/xml/eaadhaar    Bearer; response header `hmac` = b64(HMAC-SHA256(body, client_secret))
 * Production base https://api.digitallocker.gov.in/public (DIGILOCKER_BASE_URL overrides, e.g. for a partner sandbox).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { asArray, asRecord, asString, httpRequest, setRateLimit } from '@/lib/integrations/http';
import type { Env } from '@/lib/integrations/catalog';
import type { CompositeFragment } from '../types';

setRateLimit('digilocker', 60);

const BASE = 'https://api.digitallocker.gov.in/public';
const base = (env: Env) => (env.DIGILOCKER_BASE_URL?.trim() || BASE).replace(/\/$/, '');

export const digilockerConfigured = (env: Env) => !!env.DIGILOCKER_CLIENT_ID?.trim() && !!env.DIGILOCKER_CLIENT_SECRET?.trim();

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(48)); // 64 chars
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

export function digilockerAuthorizeUrl(env: Env, o: { redirectUri: string; state: string; challenge: string }): string {
  const u = new URL(`${base(env)}/oauth2/1/authorize`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', env.DIGILOCKER_CLIENT_ID!.trim());
  u.searchParams.set('redirect_uri', o.redirectUri);
  u.searchParams.set('state', o.state);
  u.searchParams.set('code_challenge', o.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('purpose', 'kyc');
  return u.toString();
}

export interface DigiLockerToken {
  accessToken: string;
  name: string | null;
  dob: string | null; // YYYY-MM-DD
  gender: string | null;
  eaadhaar: boolean;
  digilockerId: string | null;
}

export function parseToken(data: unknown): DigiLockerToken {
  const r = asRecord(data);
  const token = asString(r.access_token);
  if (!token) throw new Error('DigiLocker did not return an access token');
  const dob = asString(r.dob);
  const m = dob ? /^(\d{2})(\d{2})(\d{4})$/.exec(dob) : null;
  return { accessToken: token, name: asString(r.name), dob: m ? `${m[3]}-${m[2]}-${m[1]}` : dob, gender: asString(r.gender), eaadhaar: asString(r.eaadhaar)?.toUpperCase() === 'Y', digilockerId: asString(r.digilockerid) };
}

export async function exchangeCode(env: Env, o: { code: string; redirectUri: string; verifier: string }, fetchImpl?: typeof fetch): Promise<DigiLockerToken> {
  const body = new URLSearchParams({ code: o.code, grant_type: 'authorization_code', client_id: env.DIGILOCKER_CLIENT_ID!.trim(), client_secret: env.DIGILOCKER_CLIENT_SECRET!.trim(), redirect_uri: o.redirectUri, code_verifier: o.verifier }).toString();
  const res = await httpRequest(`${base(env)}/oauth2/1/token`, { provider: 'digilocker', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, fetchImpl, retries: 0 });
  return parseToken(res.data);
}

/** Issued documents; the URI's last segment is the document number (e.g. in.gov.pan-PANCR-ABCDE1234F). */
export function parseIssued(data: unknown): Array<{ doctype: string | null; name: string | null; uri: string | null; issuer: string | null; docNumber: string | null; date: string | null }> {
  return asArray(asRecord(data).items).map(asRecord).map((i) => {
    const uri = asString(i.uri);
    const doctype = asString(i.doctype);
    const docNumber = uri && doctype && uri.includes(`-${doctype}-`) ? uri.split(`-${doctype}-`).pop() ?? null : null;
    return { doctype, name: asString(i.name), uri, issuer: asString(i.issuer), docNumber, date: asString(i.date) };
  });
}

export async function issuedDocuments(env: Env, accessToken: string, fetchImpl?: typeof fetch) {
  const res = await httpRequest(`${base(env)}/oauth2/2/files/issued`, { provider: 'digilocker', headers: { authorization: `Bearer ${accessToken}` }, fetchImpl });
  return parseIssued(res.data);
}

/** Fetch e-Aadhaar XML and verify DigiLocker's HMAC over the body. */
export async function eAadhaarXml(env: Env, accessToken: string, fetchImpl?: typeof fetch): Promise<string | null> {
  const f = fetchImpl ?? globalThis.fetch;
  const res = await f(`${base(env)}/oauth2/3/xml/eaadhaar`, { headers: { authorization: `Bearer ${accessToken}` } });
  if (res.status === 404) return null; // aadhaar_not_linked
  if (!res.ok) throw new Error(`DigiLocker e-Aadhaar responded ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  const presented = res.headers.get('hmac');
  const expected = createHmac('sha256', env.DIGILOCKER_CLIENT_SECRET!.trim()).update(body).digest('base64');
  if (!presented || presented.length !== expected.length || !timingSafeEqual(Buffer.from(presented), Buffer.from(expected))) throw new Error('DigiLocker e-Aadhaar HMAC check failed');
  return body.toString('utf8');
}

const attr = (xml: string, tag: string, name: string): string | null => {
  const el = new RegExp(`<${tag}\\b[^>]*>`, 'i').exec(xml)?.[0];
  const m = el ? new RegExp(`\\b${name}="([^"]*)"`, 'i').exec(el) : null;
  return m && m[1].trim() ? m[1].trim() : null;
};

/** Minimal e-Aadhaar XML read: masked number, name, DOB, gender, address. The photo and signature are ignored. */
export function parseEAadhaar(xml: string): { maskedNumber: string | null; name: string | null; dob: string | null; gender: string | null; address: { line: string; city: string | null; state: string | null; pin: string | null } | null } {
  const uid = attr(xml, 'UidData', 'uid') ?? attr(xml, 'KycRes', 'uid');
  const last4 = uid?.replace(/[^0-9]/g, '').slice(-4) ?? null;
  const dobRaw = attr(xml, 'Poi', 'dob');
  const dm = dobRaw ? /^(\d{2})-(\d{2})-(\d{4})$/.exec(dobRaw) : null;
  const parts = ['house', 'street', 'lm', 'loc', 'vtc', 'subdist', 'dist', 'state', 'pc'].map((k) => attr(xml, 'Poa', k));
  const line = parts.filter(Boolean).join(', ');
  return {
    maskedNumber: last4 && last4.length === 4 ? `XXXX-XXXX-${last4}` : null,
    name: attr(xml, 'Poi', 'name'),
    dob: dm ? `${dm[3]}-${dm[2]}-${dm[1]}` : dobRaw,
    gender: attr(xml, 'Poi', 'gender'),
    address: line ? { line, city: attr(xml, 'Poa', 'vtc') ?? attr(xml, 'Poa', 'dist'), state: attr(xml, 'Poa', 'state'), pin: attr(xml, 'Poa', 'pc') } : null,
  };
}

const DOC_KEYS: Record<string, string> = { PANCR: 'pan', DRVLC: 'driving_licence', PSPRT: 'passport', VTRCR: 'voter_id', RATCR: 'ration_card' };

export function digilockerFragment(token: DigiLockerToken, issued: ReturnType<typeof parseIssued>, aadhaar: ReturnType<typeof parseEAadhaar> | null, now: Date): CompositeFragment {
  const ts = now.toISOString();
  const documents: Record<string, unknown> = {};
  for (const d of issued) {
    const key = d.doctype ? DOC_KEYS[d.doctype.toUpperCase()] : undefined;
    if (!key || !d.docNumber || documents[key]) continue;
    documents[key] = { number: d.docNumber, name: token.name, status: 'VERIFIED', issued_at: d.date, source: key === 'pan' ? 'PAN' : 'PROVIDER', issuer: d.issuer, last_updated: ts };
  }
  if (aadhaar?.maskedNumber) documents.aadhaar = { masked_number: aadhaar.maskedNumber, name: aadhaar.name, status: 'VERIFIED', source: 'PROVIDER', last_updated: ts };
  return {
    personal: { full_name: aadhaar?.name ?? token.name, dob: aadhaar?.dob ?? token.dob, gender: aadhaar?.gender ?? token.gender },
    documents,
    addresses: aadhaar?.address ? [{ type: 'AADHAAR', full_address: aadhaar.address.line, city: aadhaar.address.city, state: aadhaar.address.state, pin_code: aadhaar.address.pin, source: 'PROVIDER' }] : [],
    digilocker: { issued_doctypes: issued.map((d) => d.doctype).filter(Boolean), eaadhaar_available: token.eaadhaar, retrieved_at: ts },
  };
}
