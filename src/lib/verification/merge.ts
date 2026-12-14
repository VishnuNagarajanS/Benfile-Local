/**
 * Pure helpers: merge a provider fragment over the client's latest composite
 * payload, and read verification inputs out of a composite payload.
 */
import type { CompositeFragment, VerificationInputs } from './types';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);

/** Identity of an array item, so re-running a check replaces instead of duplicating. */
function itemKey(v: unknown): string {
  if (!isObj(v)) return JSON.stringify(v);
  const id = str(v.account_number ?? v.number ?? v.email ?? v.full_address ?? v.id ?? v.establishment_id ?? v.employer_name);
  return id ? id.toLowerCase().replace(/\s+/g, '') : JSON.stringify(v);
}

/**
 * Deep merge: objects merge key by key, scalars from the fragment win,
 * arrays are unioned with fragment items first (same identity => fragment replaces).
 * `null` / `undefined` in the fragment never erase an existing value.
 */
export function mergeComposite(base: unknown, fragment: unknown): unknown {
  if (fragment === null || fragment === undefined) return base;
  if (Array.isArray(fragment)) {
    const prev = Array.isArray(base) ? base : [];
    const seen = new Set(fragment.map(itemKey));
    return [...fragment, ...prev.filter((x) => !seen.has(itemKey(x)))];
  }
  if (isObj(fragment)) {
    const out: Obj = isObj(base) ? { ...base } : {};
    for (const [k, v] of Object.entries(fragment)) out[k] = mergeComposite(out[k], v);
    return out;
  }
  return fragment;
}

/** Wrap merged data as a composite payload the india-kyc-composite adapter detects. */
/**
 * A run built from single-provider checks is COMPLETED only once it holds a verified name and an identity
 * document (PAN / Aadhaar / passport). An e-mail OTP or a penny drop on its own is PARTIAL, so it never
 * marks the client VERIFIED.
 */
export function compositeStatus(data: CompositeFragment): 'COMPLETED' | 'PARTIAL' {
  const d = data as Obj;
  const personal = (d.personal ?? {}) as Obj;
  const docs = (d.documents ?? {}) as Obj;
  const hasName = typeof personal.full_name === 'string' && personal.full_name.trim() !== '';
  const hasId = ['pan', 'aadhaar', 'passport'].some((k) => {
    const doc = docs[k] as Obj | undefined;
    return !!doc && (!!doc.number || !!doc.masked_number);
  });
  return hasName && hasId ? 'COMPLETED' : 'PARTIAL';
}

export function buildCompositePayload(data: CompositeFragment, o: { verificationId: string; providerName: string; now: Date; reference: string }): Obj {
  const ts = o.now.toISOString();
  return {
    verification_id: o.verificationId,
    reference_id: o.reference,
    status: compositeStatus(data),
    created_at: ts,
    completed_at: ts,
    provider: { name: o.providerName },
    data: { personal: {}, ...data },
  };
}

/** The `data` object of a stored composite payload (or {} when the payload is another shape). */
export function compositeData(raw: unknown): Obj {
  if (!isObj(raw)) return {};
  if (isObj(raw.data)) return raw.data;
  return typeof raw.verification_id === 'string' ? raw : {};
}

/** Inputs recoverable from an earlier composite payload (full values; server-side only). */
export function inputsFromComposite(raw: unknown): Partial<VerificationInputs> {
  const d = compositeData(raw);
  const personal = isObj(d.personal) ? d.personal : {};
  const docs = isObj(d.documents) ? d.documents : {};
  const pan = isObj(docs.pan) ? docs.pan : {};
  const gst = isObj(docs.gstin) ? docs.gstin : isObj(docs.gst) ? docs.gst : {};
  const emp = isObj(d.employment) ? d.employment : {};
  const bank = (Array.isArray(d.bank_accounts) ? d.bank_accounts : Array.isArray(d.banking) ? d.banking : []).find(isObj);
  const phone = (Array.isArray(d.phones) ? d.phones : []).find(isObj);
  const email = (Array.isArray(d.emails) ? d.emails : []).find(isObj);
  const addr = (Array.isArray(d.addresses) ? d.addresses : []).find(isObj);
  const mobile = isObj(d.mobile) ? d.mobile : {};
  const account = bank ? str(bank.account_number ?? bank.account) : null;
  const ifsc = bank ? str(bank.ifsc ?? bank.ifsc_code) : null;
  const line = addr ? str(addr.full_address ?? addr.address ?? addr.complete_address) : null;
  return {
    fullName: str(personal.full_name ?? personal.name) ?? str(pan.name),
    dob: str(personal.dob ?? personal.date_of_birth),
    gender: str(personal.gender),
    pan: str(pan.number ?? pan.id),
    mobile: (phone ? str(phone.number ?? phone.phone ?? phone.mobile) : null) ?? str(mobile.number),
    email: email ? str(email.email ?? email.address) : null,
    uan: str(emp.uan),
    gstin: str(gst.number ?? gst.id),
    bankAccount: account && ifsc ? { number: account, ifsc } : null,
    address: addr && line ? { line, city: str(addr.city), state: str(addr.state), pincode: str(addr.pin_code ?? addr.pincode ?? addr.pin) } : null,
  };
}

/** Earlier sources fill only what later ones left empty. */
export function combineInputs(...parts: Array<Partial<VerificationInputs>>): VerificationInputs {
  const out: VerificationInputs = { fullName: null, dob: null, gender: null, pan: null, mobile: null, email: null, uan: null, gstin: null, bankAccount: null, address: null };
  for (const p of parts) {
    for (const [k, v] of Object.entries(p) as Array<[keyof VerificationInputs, unknown]>) {
      if ((out[k] === null || out[k] === undefined) && v !== null && v !== undefined && v !== '') (out as unknown as Obj)[k] = v;
    }
  }
  return out;
}

/** Normalise an Indian mobile number to 10 digits (drops +91 / 0 prefixes). */
export function tenDigitMobile(v: string | null): string | null {
  if (!v) return null;
  const digits = v.replace(/\D/g, '');
  const ten = digits.length > 10 ? digits.slice(-10) : digits;
  return /^[6-9]\d{9}$/.test(ten) ? ten : null;
}

/** DD/MM/YYYY (or DD-MM-YYYY) <-> YYYY-MM-DD. */
export function isoToDmy(iso: string | null, sep = '/'): string | null {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})/.exec(iso) : null;
  return m ? `${m[3]}${sep}${m[2]}${sep}${m[1]}` : null;
}
export function dmyToIso(v: string | null): string | null {
  const m = v ? /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(v.trim()) : null;
  return m ? `${m[3]}-${m[2]}-${m[1]}` : v;
}
