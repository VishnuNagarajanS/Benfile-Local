/**
 * HyperVerge India (catalogue 1.2 PAN / identity, 1.7 mobile lookup).
 *
 * HyperVerge's current API reference is behind its dashboard login. This client follows the
 * public legacy spec (github.com/hyperverge/db-verification-india-rest-api):
 *   POST {HYPERVERGE_BASE_URL|https://ind-verify.hyperverge.co/api}/verifyPAN  { pan, name, dob: DD/MM/YYYY }
 *   envelope { status, statusCode, result }, headers appid / appkey.
 * Mobile lookup uses POST https://ind-thomas.hyperverge.co/v1/mobileLookup (endpoint from HyperVerge's
 * catalogue; request field names are not public - set HYPERVERGE_MOBILE_URL if your contract differs).
 * Confirm both against the spec HyperVerge issues at onboarding before going live.
 */
import { randomUUID } from 'node:crypto';
import { asRecord, asString, httpRequest, pick, setRateLimit } from '@/lib/integrations/http';
import { assertInputs, type CheckKey, type CompositeFragment, type VerificationInputs, type VerificationProvider } from '../types';
import { isoToDmy, tenDigitMobile } from '../merge';

setRateLimit('hyperverge', 60);

const VERIFY_BASE = 'https://ind-verify.hyperverge.co/api';
const MOBILE_URL = 'https://ind-thomas.hyperverge.co/v1/mobileLookup';

const yes = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : typeof v === 'string' ? (/^(y|yes|true|match|matched)$/i.test(v) ? true : /^(n|no|false|mismatch|not.?matched)$/i.test(v) ? false : null) : null);

export function parseVerifyPan(data: unknown, pan: string, now: Date): CompositeFragment {
  const env = asRecord(data);
  const r = asRecord(env.result);
  const failed = asString(env.status)?.toLowerCase() === 'failure';
  return {
    documents: {
      pan: {
        number: pan.toUpperCase(),
        status: failed ? 'NOT_VERIFIED' : (asString(r.status)?.toUpperCase() ?? 'UNKNOWN'),
        name_match: yes(r.nameMatch),
        dob_match: yes(r.dobMatch),
        aadhaar_linked: yes(pick(r, 'aadhaarSeedingStatus', 'aadhaarLinked')),
        duplicate: yes(r.duplicate),
        source: 'PAN',
        last_updated: now.toISOString(),
      },
    },
  };
}

export function parseMobileLookup(data: unknown, mobile: string, now: Date): CompositeFragment {
  const r = asRecord(asRecord(data).result ?? data);
  const d = asRecord(r.details ?? r.data ?? r);
  return {
    mobile: {
      number: mobile,
      is_valid: yes(pick(d, 'isValid', 'valid', 'numberValid')) ?? (pick(d, 'operator', 'currentOperator', 'serviceProvider') ? true : null),
      subscriber_status: pick(d, 'subscriberStatus', 'status', 'connectionStatus'),
      connection_type: pick(d, 'connectionType', 'simType', 'type'),
      service_provider: pick(d, 'currentOperator', 'operator', 'serviceProvider'),
      original_provider: pick(d, 'originalOperator', 'originalProvider'),
      network_region: pick(d, 'circle', 'currentCircle', 'region'),
      is_ported: yes(pick(d, 'isPorted', 'ported')),
      retrieved_at: now.toISOString(),
    },
  };
}

export const hypervergeProvider: VerificationProvider = {
  key: 'hyperverge',
  name: 'HyperVerge',
  catalogIds: ['1.2', '1.7'],
  envVars: ['HYPERVERGE_APP_ID', 'HYPERVERGE_APP_KEY'],
  checks: ['PAN', 'MOBILE'],
  requires: (check: CheckKey) => (check === 'PAN' ? ['pan', 'fullName'] : ['mobile']),
  async run(check: CheckKey, inputs: VerificationInputs, ctx) {
    assertInputs(this, check, inputs);
    const headers = { appid: ctx.env.HYPERVERGE_APP_ID!.trim(), appkey: ctx.env.HYPERVERGE_APP_KEY!.trim(), transactionid: ctx.reference || randomUUID() };
    if (check === 'PAN') {
      const base = (ctx.env.HYPERVERGE_BASE_URL?.trim() || VERIFY_BASE).replace(/\/$/, '');
      const res = await httpRequest(`${base}/verifyPAN`, { provider: 'hyperverge', headers, body: { pan: inputs.pan!.toUpperCase(), name: inputs.fullName, dob: isoToDmy(inputs.dob) ?? undefined }, fetchImpl: ctx.fetchImpl });
      return parseVerifyPan(res.data, inputs.pan!, ctx.now);
    }
    const mobile = tenDigitMobile(inputs.mobile);
    if (!mobile) throw new Error('The mobile number on file is not a valid Indian mobile number.');
    const res = await httpRequest(ctx.env.HYPERVERGE_MOBILE_URL?.trim() || MOBILE_URL, { provider: 'hyperverge', headers, body: { mobileNumber: mobile }, fetchImpl: ctx.fetchImpl });
    return parseMobileLookup(res.data, mobile, ctx.now);
  },
};
