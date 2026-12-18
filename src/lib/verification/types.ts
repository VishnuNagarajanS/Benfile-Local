/**
 * Verification provider contract (KYC, banking, employment, credit, address).
 *
 *   staff action / portal callback -> VerificationProvider.run -> composite fragment
 *     -> merged over the client's latest composite payload -> ingestVerification (new run)
 *
 * Providers return a *fragment* in the india-kyc-composite shape (documents.pan,
 * mobile, bank_accounts, employment, credit, addresses, risk ...) so the existing
 * adapter, engines and evidence drawer handle the result with no special cases.
 * Providers never touch the database and never log identifiers.
 */
import type { Env } from '@/lib/integrations/catalog';

/** One verifiable thing. Each maps to exactly one consent source key. */
export type CheckKey =
  | 'PAN'
  | 'MOBILE'
  | 'BANK_ACCOUNT'
  | 'ADDRESS'
  | 'EMPLOYMENT'
  | 'GST'
  | 'CREDIT_REPORT'
  | 'DOCUMENT_OCR';

/** Consent source (see src/lib/portal/consent-stages.ts) each check needs on the active consent. */
export const CHECK_CONSENT: Record<CheckKey, string> = {
  PAN: 'IDENTITY',
  MOBILE: 'MOBILE',
  BANK_ACCOUNT: 'BANKING',
  ADDRESS: 'ADDRESS',
  EMPLOYMENT: 'EMPLOYMENT',
  GST: 'CORPORATE',
  CREDIT_REPORT: 'CREDIT',
  DOCUMENT_OCR: 'DOCUMENTS',
};

export const CHECK_LABEL: Record<CheckKey, string> = {
  PAN: 'PAN verification',
  MOBILE: 'Mobile lookup',
  BANK_ACCOUNT: 'Bank account (penny drop)',
  ADDRESS: 'Address geo-validation',
  EMPLOYMENT: 'Employment (EPFO / UAN)',
  GST: 'GST registration',
  CREDIT_REPORT: 'Credit report',
  DOCUMENT_OCR: 'Document OCR',
};

/** Identifiers a check may use. Loaded server-side from sealed values; never typed into a search form. */
export interface VerificationInputs {
  fullName: string | null;
  dob: string | null; // YYYY-MM-DD
  gender: string | null;
  pan: string | null;
  mobile: string | null;
  email: string | null;
  uan: string | null;
  gstin: string | null;
  bankAccount: { number: string; ifsc: string } | null;
  address: { line: string; city: string | null; state: string | null; pincode: string | null } | null;
  /** Base64 document image for OCR checks (staff upload). */
  documentImage?: { base64: string; mime: string; docType: string } | null;
}

export type CompositeFragment = Record<string, unknown>;

export interface CheckContext {
  env: Env;
  fetchImpl?: typeof fetch;
  now: Date;
  /** Stable reference sent to providers that accept one (no personal data). */
  reference: string;
}

export interface VerificationProvider {
  key: string;
  name: string;
  /** Catalogue ids (src/lib/integrations/catalog.ts) this provider implements. */
  catalogIds: string[];
  /** All must be set for the provider to be live. */
  envVars: string[];
  /** Optional alternative set: the provider is also live when all of these are set. */
  altEnvVars?: string[];
  checks: CheckKey[];
  /** Which inputs a check needs; used to explain why a check cannot run yet. */
  requires(check: CheckKey): Array<keyof VerificationInputs>;
  run(check: CheckKey, inputs: VerificationInputs, ctx: CheckContext): Promise<CompositeFragment>;
}

export class MissingInputError extends Error {
  constructor(public readonly missing: string[]) {
    super(`Missing input: ${missing.join(', ')}`);
    this.name = 'MissingInputError';
  }
}

export function assertInputs(p: VerificationProvider, check: CheckKey, inputs: VerificationInputs) {
  const missing = p.requires(check).filter((k) => {
    const v = inputs[k];
    return v === null || v === undefined || v === '';
  });
  if (missing.length) throw new MissingInputError(missing as string[]);
}

export const envSet = (env: Env, ...keys: string[]) => keys.every((k) => !!env[k]?.trim());
