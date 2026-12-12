/**
 * MSG91 OTP widget (catalogue 1.8) - e-mail ownership on the client portal.
 *
 * The widget (https://verify.msg91.com/otp-provider.js, configured with widgetId + tokenAuth) runs in
 * the person's browser and returns a JWT access token. The server confirms it with
 *   POST https://control.msg91.com/api/v5/widget/verifyAccessToken  { authkey, "access-token" }
 * (endpoint and body from MSG91's server-side integration; confirm in the MSG91 panel). MSG91 may answer
 * HTTP 200 with an error body, so `type` / `message` are checked.
 */
import { asRecord, asString, httpRequest, setRateLimit } from '@/lib/integrations/http';
import type { Env } from '@/lib/integrations/catalog';

setRateLimit('msg91', 60);

const VERIFY_URL = 'https://control.msg91.com/api/v5/widget/verifyAccessToken';

export const msg91Configured = (env: Env) => !!env.MSG91_AUTHKEY?.trim() && !!env.MSG91_WIDGET_ID?.trim() && !!env.MSG91_TOKEN_AUTH?.trim();

/** Public widget settings the portal page needs (no secret). */
export const msg91WidgetConfig = (env: Env) => (msg91Configured(env) ? { widgetId: env.MSG91_WIDGET_ID!.trim(), tokenAuth: env.MSG91_TOKEN_AUTH!.trim() } : null);

export function parseVerifyAccessToken(data: unknown): { ok: boolean; identifier: string | null; message: string | null } {
  const r = asRecord(data);
  const type = asString(r.type)?.toLowerCase();
  const message = asString(r.message);
  const ok = type === 'success' || r.status === 'success';
  // The verified identifier comes back as `message` on success in MSG91's examples; also accept explicit fields.
  const identifier = asString(r.identifier ?? r.email ?? r.mobile) ?? (ok && message && /@|^\d{10,13}$/.test(message) ? message : null);
  return { ok, identifier, message };
}

/**
 * Reads the identifier claim from the widget's JWT. Used only after MSG91 has confirmed the token, for
 * accounts whose verify response does not echo the identifier.
 */
export function identifierFromToken(accessToken: string): string | null {
  try {
    const part = accessToken.split('.')[1];
    if (!part) return null;
    const claims = asRecord(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')));
    const v = asString(claims.identifier ?? claims.email ?? claims.mobile ?? asRecord(claims.data).identifier);
    return v && /@|^\d{10,13}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export async function verifyWidgetToken(env: Env, accessToken: string, fetchImpl?: typeof fetch) {
  const res = await httpRequest(VERIFY_URL, { provider: 'msg91', body: { authkey: env.MSG91_AUTHKEY!.trim(), 'access-token': accessToken }, fetchImpl, retries: 0 });
  const v = parseVerifyAccessToken(res.data);
  return v.ok && !v.identifier ? { ...v, identifier: identifierFromToken(accessToken) } : v;
}
