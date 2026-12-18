/**
 * Mappls address validation (catalogue 1.9).
 *
 * Docs read (public): developer.mappls.com - Token Generation API and Address Validation API.
 *   POST https://outpost.mappls.com/api/security/oauth/token  (client_credentials, form-encoded)
 *   GET  https://search.mappls.com/search/address/addressValidation?access_token=&address=
 * Current Mappls search APIs take a static REST key in `access_token`; set MAPPLS_REST_KEY to use one,
 * otherwise the OAuth token from MAPPLS_CLIENT_ID / MAPPLS_CLIENT_SECRET is sent.
 */
import { asRecord, asString, httpRequest, setRateLimit } from '@/lib/integrations/http';
import type { Env } from '@/lib/integrations/catalog';
import { assertInputs, type CheckKey, type CompositeFragment, type VerificationInputs, type VerificationProvider } from '../types';

setRateLimit('mappls', 60);

const TOKEN_URL = 'https://outpost.mappls.com/api/security/oauth/token';
const VALIDATE_URL = 'https://search.mappls.com/search/address/addressValidation';

let cached: { token: string; expiresAt: number; client: string } | null = null;

async function accessToken(env: Env, fetchImpl?: typeof fetch): Promise<string> {
  const rest = env.MAPPLS_REST_KEY?.trim();
  if (rest) return rest;
  const client = env.MAPPLS_CLIENT_ID!.trim();
  if (cached && cached.client === client && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: client, client_secret: env.MAPPLS_CLIENT_SECRET!.trim() }).toString();
  const res = await httpRequest(TOKEN_URL, { provider: 'mappls', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, fetchImpl });
  const r = asRecord(res.data);
  const token = asString(r.access_token);
  if (!token) throw new Error('Mappls did not return an access token');
  cached = { token, client, expiresAt: Date.now() + (Number(r.expires_in) || 3600) * 1000 };
  return token;
}

/** Test hook. */
export function resetMapplsToken() {
  cached = null;
}

export function parseAddressValidation(data: unknown, input: { line: string; city: string | null; state: string | null; pincode: string | null }, now: Date): CompositeFragment {
  const v = asRecord(asRecord(data).validationData);
  const s = asRecord(v.validationSummary);
  const level = asString(s.validationLevel ?? s.geocodeLevel);
  const complete = typeof s.isAddressComplete === 'boolean' ? s.isAddressComplete : null;
  return {
    addresses: [
      {
        type: 'DECLARED',
        full_address: input.line,
        city: input.city,
        state: input.state,
        pin_code: input.pincode,
        source: 'PROVIDER',
        geo_validated: complete,
        geo_validation_level: level,
        geo_formatted_address: asString(v.formattedAddress),
        geo_unmatched_part: asString(v.remainingAddress),
        last_updated: now.toISOString(),
      },
    ],
  };
}

export const mapplsProvider: VerificationProvider = {
  key: 'mappls',
  name: 'Mappls',
  catalogIds: ['1.9'],
  envVars: ['MAPPLS_CLIENT_ID', 'MAPPLS_CLIENT_SECRET'],
  altEnvVars: ['MAPPLS_REST_KEY'],
  checks: ['ADDRESS'],
  requires: () => ['address'],
  async run(check: CheckKey, inputs: VerificationInputs, ctx) {
    assertInputs(this, check, inputs);
    const a = inputs.address!;
    const address = [a.line, a.city, a.state, a.pincode].filter(Boolean).join(', ').slice(0, 400);
    const token = await accessToken(ctx.env, ctx.fetchImpl);
    const res = await httpRequest(VALIDATE_URL, { provider: 'mappls', query: { access_token: token, address }, fetchImpl: ctx.fetchImpl });
    if (res.status === 204) return parseAddressValidation({}, a, ctx.now);
    return parseAddressValidation(res.data, a, ctx.now);
  },
};
