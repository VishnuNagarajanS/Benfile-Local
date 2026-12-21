'use client';
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { portalSupabase } from '@/lib/db/browser';
import { Logo } from '@/components/ui/logo';
import { CONSENT_STAGES, CONSENT_TERMS_VERSION, stageStatuses, type ConsentStage } from '@/lib/portal/consent-stages';
import { ProviderVerify, type PortalFlows } from './provider-verify';
import { portalNextStep, type NextStep, type PortalSectionKey } from '@/lib/portal/next-step';
import { ADDRESS_FIELDS, buildDeclarationPayload, CONTACT_FIELDS, declarationLabel, IDENTITY_FIELDS } from '@/lib/portal/declared-details';

type Declaration = { id: string; kind: string; label: string; value: string; status: string; declaredAt: string };
type DocRequest = { id: string; documentType: string; reason: string | null; status: string; requestedAt: string };
type PortalDoc = { id: string; docType: string; title: string; status: string; uploadedAt: string };
type Submission = { id: string; kind: string; status: string; createdAt: string };
type Consent = { id: string; purpose: string; purposeCode?: string | null; stage?: string | null; status: string; grantedAt: string | null; expiresAt: string | null; sources: string[]; reference?: string | null; capturedVia?: string | null };
type PortalContext = {
  clientId: string;
  clientCode: string;
  displayName: string;
  consentStatus: string;
  documentRequests: DocRequest[];
  documents: PortalDoc[];
  submissions: Submission[];
  consents: Consent[];
  declarations?: Declaration[];
};
type Msg = { ok: boolean; text: string };
type Option = string | [string, string];

const DOC_TYPES = ['PAN_CARD', 'AADHAAR', 'PASSPORT', 'DRIVING_LICENCE', 'VOTER_ID', 'CANCELLED_CHEQUE', 'BANK_STATEMENT', 'SALARY_SLIP', 'FORM_16', 'MUTUAL_FUND_STATEMENT', 'DEMAT_STATEMENT', 'SALE_DEED', 'PATTA', 'EC', 'SOURCE_OF_FUNDS', 'SOURCE_OF_WEALTH', 'OTHER'];
const DOC_STATUS: Record<string, string> = { UPLOADED: 'Received', EXTRACTION_PENDING: 'Under review', EXTRACTED: 'Under review', UNDER_REVIEW: 'Under review', VERIFIED: 'Verified', REJECTED: 'Rejected', REPLACEMENT_REQUIRED: 'Replacement required', EXPIRED: 'Expired', UNREADABLE: 'Unreadable - please re-upload' };
const SUB_STATUS: Record<string, string> = { PENDING_REVIEW: 'Received - under review', ACCEPTED: 'Accepted', REJECTED: 'Not accepted' };
const SUB_KIND: Record<string, string> = { DETAILS: 'Personal details', OBJECTIVES: 'Investment objectives', PROPERTY_REQUIREMENTS: 'Property requirements', SUITABILITY: 'Suitability questionnaire', CONSENT: 'Consent', CONSENT_WITHDRAWAL: 'Consent withdrawal', CORRECTION: 'Correction request', CONTACT_PREFERENCES: 'Contact preferences', DOCUMENT: 'Document' };
const REQ_STATUS: Record<string, string> = { REQUESTED: 'Awaiting your upload', RECEIVED: 'Received', FULFILLED: 'Received', CANCELLED: 'No longer needed' };
const HORIZONS: Option[] = ['Under 1 year', '1-3 years', '3-5 years', '5-10 years', 'Over 10 years'];
const LIQUIDITY: Option[] = ['Low - I can lock money away', 'Medium - may need some within 3 years', 'High - may need most within a year'];
const RISK: Option[] = ['Conservative', 'Moderately conservative', 'Balanced', 'Growth-oriented', 'Aggressive'];
const EXPERIENCE: Option[] = ['None', 'Fixed deposits and savings only', 'Mutual funds', 'Direct equity', 'Alternative investments (AIF/PMS)', 'Real estate'];
const RANGES: Option[] = ['Under 10 lakh', '10-25 lakh', '25-50 lakh', '50 lakh - 1 crore', '1-5 crore', 'Over 5 crore'];
const SOURCES: Option[] = ['Salary', 'Business income', 'Professional fees', 'Rental income', 'Sale of property', 'Sale of investments', 'Inheritance or gift', 'Other'];
const OBJECTIVES = ['Capital preservation', 'Regular income', 'Balanced growth', 'Long-term growth', 'Tax efficiency', 'Retirement', 'Education', 'Property purchase'];
const PREFERENCES = ['Mutual funds', 'Direct equity', 'Fixed income', 'Real estate', 'Alternative investment funds', 'Gold', 'International'];
const PROPERTY_TYPES = ['PLOT', 'LAND', 'VILLA', 'APARTMENT', 'COMMERCIAL', 'FARM'];

function fmtDate(v: string | null | undefined) {
  if (!v) return '-';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}
function friendly(message: string) {
  if (/invalid or expired/i.test(message)) return 'This link is invalid or has expired. Please contact your relationship manager.';
  if (/mime|file type|not allowed/i.test(message)) return 'That file type is not accepted. Please upload a PDF, JPG, PNG or WEBP.';
  if (/too large|exceeded|size/i.test(message)) return 'That file is too large. Please upload a file under 50 MB.';
  return 'Something went wrong. Please try again or contact your relationship manager.';
}
function payloadFrom(fd: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of fd.entries()) {
    if (typeof v !== 'string') continue;
    const s = v.trim();
    if (!s) continue;
    out[k] = out[k] ? `${out[k]}, ${s}` : s;
  }
  return out;
}
async function sha256Hex(file: File) {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function Section({ id, title, hint, open, children }: { id?: string; title: string; hint?: string; open?: boolean; children: ReactNode }) {
  return (
    <details id={id ? `portal-${id}` : undefined} className="panel group scroll-mt-4" open={open}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
        <span>
          <span className="block text-sm font-semibold">{title}</span>
          {hint && <span className="block text-xs text-ink-300">{hint}</span>}
        </span>
        <span className="text-ink-400 transition group-open:rotate-180" aria-hidden>
          &#9662;
        </span>
      </summary>
      <div className="border-t border-white/[0.06] px-4 py-4 text-sm">{children}</div>
    </details>
  );
}
function Notice({ msg }: { msg: Msg | null }) {
  if (!msg) return null;
  return <p className={`rounded-md px-3 py-2 text-sm ${msg.ok ? 'bg-verified/10 text-emerald-300' : 'bg-danger/10 text-red-300'}`}>{msg.text}</p>;
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <label className="label">{label}</label>
      {children}
    </div>
  );
}
function Select({ name, label, options, required }: { name: string; label: string; options: Option[]; required?: boolean }) {
  return (
    <Field label={label}>
      <select name={name} className="input" required={required} defaultValue="">
        <option value="">Select...</option>
        {options.map((o) => {
          const [value, text] = typeof o === 'string' ? [o, o] : o;
          return (
            <option key={value} value={value}>
              {text}
            </option>
          );
        })}
      </select>
    </Field>
  );
}
function Input({ name, label, type = 'text', required, placeholder }: { name: string; label: string; type?: string; required?: boolean; placeholder?: string }) {
  return (
    <Field label={label}>
      <input name={name} type={type} className="input" required={required} placeholder={placeholder} min={type === 'number' ? 0 : undefined} />
    </Field>
  );
}
function CheckGroup({ name, label, options }: { name: string; label: string; options: Option[] }) {
  return (
    <Field label={label}>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {options.map((o) => {
          const [value, text] = typeof o === 'string' ? [o, o] : o;
          return (
            <label key={value} className="flex items-center gap-2 text-sm text-ink-200">
              <input type="checkbox" name={name} value={value} className="accent-gold-500" /> {text}
            </label>
          );
        })}
      </div>
    </Field>
  );
}
function Row({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{children}</div>;
}

function SubmitForm({ token, kind, onDone, children, label = 'Send to my relationship manager' }: { token: string; kind: string; onDone: () => Promise<void>; children: ReactNode; label?: string }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    setBusy(true);
    setMsg(null);
    const { error } = await portalSupabase().rpc('portal_submit', { p_token: token, p_kind: kind, p_payload: payloadFrom(new FormData(form)) });
    if (error) {
      setMsg({ ok: false, text: friendly(error.message) });
      setBusy(false);
      return;
    }
    form.reset();
    setMsg({ ok: true, text: 'Received - our team will review' });
    await onDone();
    setBusy(false);
  }
  return (
    <form onSubmit={onSubmit} className="space-y-3">
      {children}
      <Notice msg={msg} />
      <button className="btn btn-primary" disabled={busy}>
        {busy ? 'Sending...' : label}
      </button>
    </form>
  );
}

/**
 * One stage of the two-stage consent (Part A preliminary screening / Part B full verification).
 * The person ticks categories, types their name as signature and accepts. The server clamps the
 * categories to what the stage permits and records the acceptance as evidence.
 */
function ConsentStageForm({ token, stage, onDone }: { token: string; stage: ConsentStage; onDone: () => Promise<void> }) {
  const def = CONSENT_STAGES[stage];
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const sources = fd.getAll('sources').map(String);
    const fullName = String(fd.get('full_name') ?? '').trim();
    if (!sources.length) {
      setMsg({ ok: false, text: 'Please tick at least one category.' });
      return;
    }
    if (fullName.length < 3) {
      setMsg({ ok: false, text: 'Please type your full name as your signature.' });
      return;
    }
    if (fd.get('agree') !== 'yes') {
      setMsg({ ok: false, text: 'Please confirm the declaration.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    const details = stage === 'PRELIMINARY' ? { employer: String(fd.get('employer') ?? '').trim(), occupation: String(fd.get('occupation') ?? '').trim(), city: String(fd.get('city') ?? '').trim(), dob: String(fd.get('dob') ?? '').trim(), profiles: String(fd.get('profiles') ?? '').trim() } : {};
    const { error } = await portalSupabase().rpc('portal_consent', { p_token: token, p_stage: stage, p_sources: sources, p_full_name: fullName, p_user_agent: navigator.userAgent, p_terms_version: CONSENT_TERMS_VERSION, p_details: details });
    if (error) {
      setMsg({ ok: false, text: /full name|tick at least/i.test(error.message) ? error.message : friendly(error.message) });
      setBusy(false);
      return;
    }
    setMsg({ ok: true, text: 'Thank you - your consent has been recorded.' });
    await onDone();
    setBusy(false);
  }
  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <p className="text-ink-200">{def.summary}</p>
      <div>
        <div className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-ink-300">What I authorise (untick anything you do not agree to)</div>
        <div className="space-y-1.5">
          {def.sources.map((s) => (
            <label key={s.key} className="flex items-start gap-2 rounded-md border border-white/[0.06] bg-ink-900 p-2 text-sm text-ink-200">
              <input type="checkbox" name="sources" value={s.key} defaultChecked={s.default} className="mt-0.5 accent-gold-500" />
              <span>
                <span className="font-medium text-ink-100">{s.label}</span>
                <span className="block text-xs text-ink-400">{s.description}</span>
              </span>
            </label>
          ))}
        </div>
      </div>
      <div className="rounded-md border border-white/[0.06] bg-ink-900 p-3 text-xs text-ink-300">
        <div className="mb-1 font-semibold text-ink-200">What we will not do under this consent</div>
        <ul className="list-disc space-y-0.5 pl-4">
          {def.notDone.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
        <p className="mt-2">
          Valid for {def.validityDays} days. You can withdraw at any time from this page. Every finding is reviewed by a named analyst; a name match alone is never treated as a fact about you. Terms version {CONSENT_TERMS_VERSION}.
        </p>
      </div>
      {stage === 'PRELIMINARY' && (
        <div className="rounded-md border border-white/[0.06] bg-ink-900 p-3">
          <div className="mb-1 text-xs font-semibold uppercase tracking-wider text-ink-300">Details to avoid mistaken matches (optional)</div>
          <p className="mb-2 text-xs text-ink-400">People share names. These details are used only to exclude records that are not about you. Your PAN, phone and e-mail are not collected here; they are verified later through a one-time code or a provider check you complete yourself.</p>
          <Row>
            <Input name="employer" label="Current employer or business" placeholder="e.g. Zoho Corporation" />
            <Input name="occupation" label="Occupation" placeholder="e.g. Software architect" />
            <Input name="city" label="City of residence" placeholder="e.g. Chennai" />
            <Input name="dob" label="Date of birth" type="date" />
          </Row>
          <Field label="Public profiles you nominate (LinkedIn, Instagram, website) - one per line">
            <textarea name="profiles" className="input min-h-16" placeholder={'linkedin.com/in/your-name\ninstagram.com/your.handle'} />
          </Field>
          <p className="mt-1 text-[11px] text-ink-500">Only profiles you list here are looked at, as public pages without logging in. Leave blank to exclude social and professional profiles entirely.</p>
        </div>
      )}
      <Field label="Your full name (as on PAN) - this is your signature">
        <input name="full_name" className="input" required minLength={3} autoComplete="name" />
      </Field>
      <label className="flex items-start gap-2 text-sm text-ink-200">
        <input type="checkbox" name="agree" value="yes" className="mt-0.5 accent-gold-500" required /> <span>{def.agreementText}</span>
      </label>
      <Notice msg={msg} />
      <button className="btn btn-primary" disabled={busy}>
        {busy ? 'Recording...' : `I agree to ${def.title}`}
      </button>
    </form>
  );
}

function UploadForm({ token, clientId, onDone }: { token: string; clientId: string; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const file = fd.get('file');
    const docType = String(fd.get('doc_type') ?? '');
    if (!(file instanceof File) || !file.size || !docType) {
      setMsg({ ok: false, text: 'Please choose a document type and a file.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const sb = portalSupabase();
      const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-80);
      const path = `portal/${clientId}/${token}/${Date.now()}-${safeName}`;
      const sha = await sha256Hex(file);
      const { error: upErr } = await sb.storage.from('client-uploads').upload(path, file, { contentType: file.type || 'application/octet-stream' });
      if (upErr) throw new Error(upErr.message);
      const title = String(fd.get('title') ?? '').trim() || file.name;
      const { error: regErr } = await sb.rpc('portal_register_document', { p_token: token, p_doc_type: docType, p_title: title, p_path: path, p_mime: file.type || null, p_size: file.size, p_sha: sha });
      if (regErr) throw new Error(regErr.message);
      form.reset();
      setMsg({ ok: true, text: 'Received - our team will review' });
      await onDone();
    } catch (err) {
      setMsg({ ok: false, text: friendly(err instanceof Error ? err.message : '') });
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <Row>
        <Select name="doc_type" label="Document type" options={DOC_TYPES.map((d) => [d, d.replace(/_/g, ' ')])} required />
        <Input name="title" label="Description (optional)" placeholder="e.g. Bank statement Apr-Jun 2026" />
      </Row>
      <Field label="File (PDF, JPG, PNG or WEBP, up to 50 MB)">
        <input name="file" type="file" className="input file:mr-3 file:rounded file:border-0 file:bg-ink-700 file:px-2 file:py-1 file:text-xs file:text-ink-100" accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp" required />
      </Field>
      <Notice msg={msg} />
      <button className="btn btn-primary" disabled={busy}>
        {busy ? 'Uploading...' : 'Upload document'}
      </button>
    </form>
  );
}

/**
 * Optional self-declared details (name, date of birth, PAN, Aadhaar, passport, voter ID, driving
 * licence, mobiles, e-mails, addresses). Checked on the device for format, then stored by the
 * server masked + hashed with the full value sealed (Aadhaar included, owner decision 2026-10-14). Only shown
 * once a consent stage is in force; the server enforces the same rule.
 */
function DeclareDetailsForm({ token, declarations, onDone }: { token: string; declarations: Declaration[]; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [sameAddress, setSameAddress] = useState(true);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const input: Record<string, string> = {};
    for (const [k, v] of new FormData(form).entries()) if (typeof v === 'string') input[k] = v;
    const built = buildDeclarationPayload(input);
    if (!built.ok) {
      setMsg({ ok: false, text: built.error });
      return;
    }
    setBusy(true);
    setMsg(null);
    const { data, error } = await portalSupabase().rpc('portal_declare_details', { p_token: token, p_payload: built.payload, p_user_agent: navigator.userAgent });
    if (error) {
      setMsg({ ok: false, text: /^Please /.test(error.message) ? error.message : friendly(error.message) });
      setBusy(false);
      return;
    }
    const res = (data ?? {}) as { declared?: string[]; unchanged?: string[] };
    const n = res.declared?.length ?? 0;
    const u = res.unchanged?.length ?? 0;
    form.reset();
    setSameAddress(true);
    setMsg({ ok: true, text: n ? `Thank you - ${n} detail${n === 1 ? '' : 's'} recorded${u ? ` (${u} already on file)` : ''}. Our team will review.` : 'Those details were already on file - nothing changed.' });
    await onDone();
    setBusy(false);
  }
  const addressInputs = (prefix: 'address' | 'permanent') => (
    <Row>
      {ADDRESS_FIELDS.map((a) => (
        <Input key={`${prefix}_${a.suffix}`} name={`${prefix}_${a.suffix}`} label={a.label} placeholder={a.placeholder} />
      ))}
    </Row>
  );
  return (
    <div className="space-y-4">
      <p className="text-ink-200">Every field here is optional. Share only what you are comfortable with - you can add the rest later or leave it for your relationship manager to collect from your documents.</p>
      <div className="rounded-md border border-white/[0.06] bg-ink-900 p-3 text-xs text-ink-300">
        <div className="mb-1 font-semibold text-ink-200">How these details are kept</div>
        <ul className="list-disc space-y-0.5 pl-4">
          <li>Identity numbers and contact details are stored masked (for example ABCD*****E, 98XXXXX345). The full value is sealed and can be opened only by authorised staff, with a logged reason.</li>
          <li>Aadhaar is never used for authentication or lookup here. If you give it, it is kept the same way - masked on the record (XXXX XXXX 1234), full number sealed.</li>
          <li>Everything you type is marked &quot;declared by client&quot; until a document or an ownership check (such as a one-time code) confirms it. Nothing here is searched or shared on its own.</li>
        </ul>
      </div>
      {declarations.length > 0 && (
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-300">On file (as you gave it)</h3>
          <ul className="space-y-1.5">
            {declarations.map((d) => (
              <li key={d.id} className="flex items-start justify-between gap-3 rounded-md border border-white/[0.06] bg-ink-900 px-3 py-2">
                <span className="text-ink-300">{declarationLabel(d.kind, d.label)}</span>
                <span className="mono text-right text-ink-100">{d.value}</span>
              </li>
            ))}
          </ul>
          <p className="mt-1 text-[11px] text-ink-500">Typing a different value below replaces the one on file; the earlier value stays in our records as superseded.</p>
        </div>
      )}
      <form onSubmit={onSubmit} className="space-y-4" autoComplete="off">
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-300">Identity</h3>
          <Row>
            {IDENTITY_FIELDS.map((f) => (
              <div key={f.key}>
                <Input name={f.key} label={f.label} type={f.type ?? 'text'} placeholder={f.placeholder} />
                {f.hint && <p className="mt-0.5 text-[11px] text-ink-500">{f.hint}</p>}
              </div>
            ))}
          </Row>
        </div>
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-300">Contact</h3>
          <Row>
            {CONTACT_FIELDS.map((f) => (
              <Input key={f.key} name={f.key} label={f.label} type={f.type ?? 'text'} placeholder={f.placeholder} />
            ))}
          </Row>
        </div>
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-300">Current address</h3>
          {addressInputs('address')}
        </div>
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-300">Permanent address</h3>
          <label className="mb-2 flex items-center gap-2 text-sm text-ink-200">
            <input type="checkbox" name="permanent_same" value="yes" className="accent-gold-500" checked={sameAddress} onChange={(e) => setSameAddress(e.target.checked)} /> Same as my current address
          </label>
          {!sameAddress && addressInputs('permanent')}
        </div>
        <Notice msg={msg} />
        <button className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving...' : 'Save my details'}
        </button>
      </form>
    </div>
  );
}

/** Opens a portal section and brings it into view. */
function goTo(section: PortalSectionKey) {
  if (!section) return;
  const el = document.getElementById(`portal-${section}`) as HTMLDetailsElement | null;
  if (!el) return;
  el.open = true;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function NextStepCard({ next }: { next: NextStep }) {
  return (
    <div className={`panel border-l-4 px-4 py-4 ${next.done ? 'border-l-verified' : 'border-l-gold-400'}`} role="status" aria-live="polite">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-400">{next.done ? 'All done' : 'Your next step'}</div>
      <div className="mt-1 text-base font-semibold text-ink-100">{next.title}</div>
      <p className="mt-1 text-sm leading-relaxed text-ink-200">{next.body}</p>
      {next.action && (
        <button type="button" className="btn btn-primary mt-3" onClick={() => goTo(next.section)}>
          {next.action}
        </button>
      )}
    </div>
  );
}

export function PortalApp({ token, flows, completedFlows = [] }: { token: string; flows?: PortalFlows; completedFlows?: string[] }) {
  const [ctx, setCtx] = useState<PortalContext | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'invalid' | 'error'>('loading');
  const [consentMsg, setConsentMsg] = useState<Msg | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await portalSupabase().rpc('portal_context', { p_token: token });
    if (error) {
      setState('error');
      return;
    }
    if (!data) {
      setState('invalid');
      return;
    }
    setCtx(data as PortalContext);
    setState('ready');
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  async function withdrawConsent() {
    if (!window.confirm('Withdraw your consent? We will stop processing your information for the stated purposes and your relationship manager will be notified. You can grant consent again later.')) return;
    setConsentMsg(null);
    const { error } = await portalSupabase().rpc('portal_submit', { p_token: token, p_kind: 'CONSENT_WITHDRAWAL', p_payload: { reason: 'Withdrawn by client via portal', withdrawn_at: new Date().toISOString() } });
    if (error) {
      setConsentMsg({ ok: false, text: friendly(error.message) });
      return;
    }
    setConsentMsg({ ok: true, text: 'Received - our team will review' });
    await load();
  }

  if (state === 'loading') return <p className="py-16 text-center text-sm text-ink-300">Opening your secure portal...</p>;
  if (state === 'invalid' || state === 'error' || !ctx)
    return (
      <div className="panel mx-auto mt-16 max-w-md p-6 text-center">
        <Logo size={40} className="mx-auto mb-3" />
        <p className="text-sm text-ink-200">{state === 'error' ? 'We could not open your portal right now. Please try again in a few minutes.' : 'This link is invalid or has expired. Please contact your relationship manager.'}</p>
      </div>
    );

  const consentLabel: Record<string, string> = { GRANTED: 'Consent given', PENDING: 'Consent not yet recorded', EXPIRED: 'Consent expired', WITHDRAWN: 'Consent withdrawn' };
  const stages = stageStatuses(ctx.consents);
  const active = ctx.consents.filter((c) => c.status === 'GRANTED' && (!c.expiresAt || new Date(c.expiresAt) > new Date()));
  const submissions = [...ctx.submissions].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const documents = [...ctx.documents].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  const next = portalNextStep({
    partA: stages.PRELIMINARY.granted,
    partB: stages.FULL.granted,
    lapsed: ctx.consents.some((c) => c.status === 'WITHDRAWN' || c.status === 'EXPIRED' || (c.status === 'GRANTED' && !!c.expiresAt && new Date(c.expiresAt) < new Date())),
    documentsRequested: ctx.documentRequests.filter((r) => r.status === 'REQUESTED').length,
    flows: { digilocker: !!flows?.digilocker, ekyc: !!flows?.ekyc, aa: !!flows?.aa },
    completedFlows,
    detailsShared: (ctx.declarations ?? []).length > 0,
  });

  return (
    <div className="space-y-3">
      <header className="flex items-center gap-3 py-2">
        <Logo size={40} />
        <div>
          <div className="text-lg font-semibold tracking-tight">BENFILE</div>
          <div className="text-xs text-ink-300">Secure client portal</div>
        </div>
      </header>

      <Section title={`Welcome, ${ctx.displayName}`} hint={`Client reference ${ctx.clientCode}`} open>
        <div className="space-y-3 leading-relaxed text-ink-200">
          <p>
            <span className="font-semibold text-ink-100">What we hold and why.</span> We keep the information you and your relationship manager have shared with us - your identity and contact details, the documents you provide, and your stated financial goals and preferences. We use it only to verify who you are, to understand what is suitable for you, and to meet our legal obligations.
          </p>
          <p>Use this page to upload documents we have asked for, tell us about your goals, correct anything we have wrong, and see where each request stands. Everything you send is reviewed by a person before it is used.</p>
          <p className="text-xs text-ink-300">Privacy note: this link is personal to you and expires automatically. Nothing you submit here is shared outside BENFILE without your permission. Please do not forward this link.</p>
        </div>
      </Section>

      <NextStepCard next={next} />

      <Section id="consent" title={stages.PRELIMINARY.granted || stages.FULL.granted ? 'Consent' : 'Step 1 - Your consent'} hint={stages.FULL.granted ? 'Part B full verification in force' : stages.PRELIMINARY.granted ? 'Part A preliminary screening in force' : 'Please accept Part A before we can proceed'} open={next.section === 'consent'}>
        <div className="space-y-4">
          {active.length > 0 && (
            <div className="space-y-2">
              {active.map((c) => (
                <div key={c.id} className="rounded-md border border-verified/30 bg-verified/5 p-3">
                  <div className="font-medium">{c.purpose}</div>
                  <div className="mt-1 text-xs text-ink-300">
                    {consentLabel[c.status] ?? c.status} · given {fmtDate(c.grantedAt)} · valid until {fmtDate(c.expiresAt)}
                    {c.reference ? ` · ref ${c.reference}` : ''}
                  </div>
                  {c.sources?.length > 0 && <div className="mt-1 text-xs text-ink-400">Covers: {c.sources.join(', ').toLowerCase()}</div>}
                </div>
              ))}
            </div>
          )}
          {!stages.FULL.granted && !stages.PRELIMINARY.granted && (
            <div>
              <h3 className="mb-2 text-sm font-semibold text-ink-100">{CONSENT_STAGES.PRELIMINARY.title}</h3>
              <ConsentStageForm token={token} stage="PRELIMINARY" onDone={load} />
            </div>
          )}
          {!stages.FULL.granted && (
            <details className="rounded-md border border-white/[0.08] p-3" open={stages.PRELIMINARY.granted}>
              <summary className="cursor-pointer text-sm font-semibold text-ink-100">
                {CONSENT_STAGES.FULL.title}
                <span className="ml-2 text-xs font-normal text-ink-400">{stages.PRELIMINARY.granted ? 'Next step - needed before onboarding' : 'Optional now - usually completed at onboarding'}</span>
              </summary>
              <div className="mt-3">
                <ConsentStageForm token={token} stage="FULL" onDone={load} />
              </div>
            </details>
          )}
          <Notice msg={consentMsg} />
          {ctx.consentStatus === 'GRANTED' && (
            <button type="button" className="btn btn-danger" onClick={withdrawConsent}>
              Withdraw consent
            </button>
          )}
          <p className="text-xs text-ink-400">Withdrawing consent stops further processing. It does not remove records we must keep by law.</p>
        </div>
      </Section>

      <Section id="documents" open={next.section === 'documents'} title="Documents" hint={`${ctx.documentRequests.filter((r) => r.status === 'REQUESTED').length} awaiting upload`}>
        <div className="space-y-5">
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-300">Requested from you</h3>
            {ctx.documentRequests.length === 0 && <p className="text-ink-300">Nothing is outstanding right now.</p>}
            <ul className="space-y-2">
              {ctx.documentRequests.map((r) => (
                <li key={r.id} className="flex items-start justify-between gap-3 rounded-md border border-white/[0.06] bg-ink-900 p-3">
                  <div>
                    <div className="font-medium">{r.documentType.replace(/_/g, ' ')}</div>
                    {r.reason && <div className="text-xs text-ink-300">{r.reason}</div>}
                    <div className="text-xs text-ink-400">Requested {fmtDate(r.requestedAt)}</div>
                  </div>
                  <span className="shrink-0 text-xs text-gold-300">{REQ_STATUS[r.status] ?? r.status}</span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-300">Upload a document</h3>
            <UploadForm token={token} clientId={ctx.clientId} onDone={load} />
          </div>
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-300">My uploads</h3>
            {documents.length === 0 && <p className="text-ink-300">You have not uploaded anything yet.</p>}
            <ul className="space-y-2">
              {documents.map((d) => (
                <li key={d.id} className="flex items-start justify-between gap-3 rounded-md border border-white/[0.06] bg-ink-900 p-3">
                  <div>
                    <div className="font-medium">{d.title}</div>
                    <div className="text-xs text-ink-400">
                      {d.docType.replace(/_/g, ' ')} · {fmtDate(d.uploadedAt)}
                    </div>
                  </div>
                  <span className="shrink-0 text-xs text-ink-200">{DOC_STATUS[d.status] ?? d.status}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </Section>

      <Section id="details" open={next.section === 'details'} title="My details" hint={ctx.consentStatus === 'GRANTED' ? `Optional - ${(ctx.declarations ?? []).length ? `${(ctx.declarations ?? []).length} on file` : 'share what you are comfortable with'}` : 'Available once Part A consent is recorded'}>
        {ctx.consentStatus === 'GRANTED' ? (
          <DeclareDetailsForm token={token} declarations={ctx.declarations ?? []} onDone={load} />
        ) : (
          <p className="text-ink-300">Once you have accepted Part A above you can share your PAN, Aadhaar, passport, mobile, e-mail and address here. Every field is optional.</p>
        )}
      </Section>

      {flows ? (
        <Section id="verify" open={next.section === 'verify'} title="Verify online" hint={stages.FULL.granted ? 'DigiLocker, Aadhaar eKYC, bank linking and e-mail' : stages.PRELIMINARY.granted ? 'E-mail now; more after Part B' : 'Available once consent is recorded'}>
          {stages.PRELIMINARY.granted || stages.FULL.granted ? (
            <ProviderVerify token={token} flows={flows} fullConsent={stages.FULL.granted} previewConsent={stages.PRELIMINARY.granted || stages.FULL.granted} onDone={load} />
          ) : (
            <p className="text-ink-300">Accept the consent above first. Nothing is checked before you do.</p>
          )}
        </Section>
      ) : null}

      <Section title="Correct my details" hint="Tell us if something we hold is wrong or out of date">
        <SubmitForm token={token} kind="CORRECTION" onDone={load}>
          <Row>
            <Select name="entity" label="What needs correcting" required options={[['personal_details', 'Personal details'], ['client_addresses', 'Address'], ['phone_numbers', 'Phone number'], ['emails', 'E-mail address'], ['employment_records', 'Employment']]} />
            <Input name="field" label="Which field" required placeholder="e.g. date of birth, current address" />
          </Row>
          <Field label="What it should be, and why">
            <textarea name="detail" className="input min-h-24" required placeholder="Describe the correct information. You can upload supporting documents in the Documents section." />
          </Field>
        </SubmitForm>
      </Section>

      <Section title="Investment objectives" hint="Optional - what you want your money to do">
        <SubmitForm token={token} kind="OBJECTIVES" onDone={load}>
          <CheckGroup name="objectives" label="Your objectives (tick all that apply)" options={OBJECTIVES} />
          <Row>
            <Select name="horizon" label="How long can you invest for" options={HORIZONS} required />
            <Select name="liquidity" label="How soon might you need the money" options={LIQUIDITY} />
            <Select name="risk_tolerance" label="Attitude to risk" options={RISK} required />
            <Select name="experience" label="Investment experience" options={EXPERIENCE} />
            <Select name="income_range" label="Annual income" options={RANGES} />
            <Select name="net_worth_range" label="Approximate net worth" options={RANGES} />
            <Select name="source_of_funds" label="Source of funds for this investment" options={SOURCES} />
            <Select name="source_of_wealth" label="Main source of your wealth" options={SOURCES} />
            <Input name="expected_amount" label="Amount you are considering (INR)" type="number" />
          </Row>
          <CheckGroup name="preferences" label="Products you would like to hear about" options={PREFERENCES} />
        </SubmitForm>
      </Section>

      <Section title="Property requirements" hint="Optional - only if you are looking for land or property">
        <SubmitForm token={token} kind="PROPERTY_REQUIREMENTS" onDone={load}>
          <Row>
            <Select name="purpose" label="Purpose" required options={[['SELF_USE', 'For my own use'], ['INVESTMENT', 'Investment'], ['BOTH', 'Both']]} />
            <Select name="financing" label="How you would pay" options={[['CASH', 'Own funds'], ['LOAN', 'Loan'], ['MIXED', 'Mix of both']]} />
            <Input name="budget_min" label="Budget from (INR)" type="number" />
            <Input name="budget_max" label="Budget up to (INR)" type="number" />
            <Input name="cities" label="Preferred cities (comma separated)" placeholder="Coimbatore, Bengaluru" />
            <Select name="horizon" label="When you plan to buy" options={['Within 3 months', '3-6 months', '6-12 months', 'Over a year', 'Just exploring']} />
            <Input name="size_min" label="Minimum size (sq ft)" type="number" />
            <Input name="size_max" label="Maximum size (sq ft)" type="number" />
          </Row>
          <CheckGroup name="property_types" label="Type of property" options={PROPERTY_TYPES.map((t) => [t, t.charAt(0) + t.slice(1).toLowerCase()])} />
        </SubmitForm>
      </Section>

      <Section title="Suitability questionnaire" hint="Optional - helps us recommend only what fits you">
        <SubmitForm token={token} kind="SUITABILITY" onDone={load}>
          <Row>
            <Select name="risk_tolerance" label="Attitude to risk" options={RISK} required />
            <Select name="horizon" label="Investment horizon" options={HORIZONS} required />
            <Select name="liquidity" label="Need for access to the money" options={LIQUIDITY} />
            <Input name="expected_amount" label="Amount you are considering (INR)" type="number" />
            <Select name="loss_reaction" label="If your investment fell 20% in a year you would..." required options={['Sell everything', 'Sell part', 'Hold', 'Buy more']} />
            <Select name="experience" label="Investment experience" options={EXPERIENCE} />
            <Input name="dependants" label="Number of dependants (optional)" type="number" />
          </Row>
          <CheckGroup name="objectives" label="Your objectives" options={OBJECTIVES} />
        </SubmitForm>
      </Section>

      <Section title="Contact preferences" hint="Optional - how and when you would like to hear from us">
        <SubmitForm token={token} kind="CONTACT_PREFERENCES" onDone={load}>
          <Row>
            <Select name="channel" label="Preferred way to reach you" required options={[['PHONE', 'Phone call'], ['WHATSAPP', 'WhatsApp'], ['EMAIL', 'E-mail'], ['VIDEO', 'Video call'], ['IN_PERSON', 'In person']]} />
            <Select name="language" label="Preferred language" required options={[['en', 'English'], ['ta', 'Tamil'], ['hi', 'Hindi']]} />
            <Select name="format" label="How you like information presented" options={['Short summary', 'Detailed comparison table', 'Call to walk me through it', 'Full documents']} />
          </Row>
          <label className="flex items-center gap-2 text-sm text-ink-200">
            <input type="checkbox" name="marketing" value="yes" className="accent-gold-500" /> I am happy to receive information about new offerings
          </label>
        </SubmitForm>
      </Section>

      <Section title="Track progress" hint={`${submissions.length} submission${submissions.length === 1 ? '' : 's'}`}>
        {submissions.length === 0 && <p className="text-ink-300">Anything you send us will appear here with its current status.</p>}
        <ul className="space-y-2">
          {submissions.map((s) => (
            <li key={s.id} className="flex items-start justify-between gap-3 rounded-md border border-white/[0.06] bg-ink-900 p-3">
              <div>
                <div className="font-medium">{SUB_KIND[s.kind] ?? s.kind}</div>
                <div className="text-xs text-ink-400">Sent {fmtDate(s.createdAt)}</div>
              </div>
              <span className="shrink-0 text-xs text-ink-200">{SUB_STATUS[s.status] ?? s.status}</span>
            </li>
          ))}
        </ul>
      </Section>

      <p className="px-1 py-4 text-center text-[11px] text-ink-400">Questions? Contact your relationship manager. This page is protected and expires automatically.</p>
    </div>
  );
}
