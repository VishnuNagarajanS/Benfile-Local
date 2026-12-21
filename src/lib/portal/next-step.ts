/**
 * The one thing the person should do next on the client portal. Pure, so it can be unit-tested.
 * Order: consent first, then Part B, then whatever the RM asked for, then online verification.
 */
export type PortalSectionKey = 'consent' | 'documents' | 'details' | 'verify' | null;

export interface NextStepInput {
  partA: boolean;
  partB: boolean;
  /** Any consent row was withdrawn or expired and none is in force now. */
  lapsed: boolean;
  documentsRequested: number;
  /** Online verification flows the portal can offer once Part B is in force. */
  flows: { digilocker: boolean; ekyc: boolean; aa: boolean };
  /** Flows the person has already completed (provider_sessions COMPLETED / DATA_*). */
  completedFlows: string[];
  detailsShared: boolean;
}

export interface NextStep {
  step: number | null;
  title: string;
  body: string;
  action: string | null;
  section: PortalSectionKey;
  /** True once nothing is required from the person. */
  done: boolean;
}

const DONE_STATES = new Set(['COMPLETED', 'DATA_PENDING', 'DATA_FETCHED']);
export const completedFlowsFrom = (rows: Array<{ provider: string; status: string }>): string[] => [...new Set(rows.filter((r) => DONE_STATES.has(r.status)).map((r) => r.provider))];

export function portalNextStep(i: NextStepInput): NextStep {
  if (!i.partA && !i.partB) {
    return i.lapsed
      ? { step: 1, title: 'Your consent is no longer in force', body: 'Nothing is being checked. If you would like us to continue, read Part A again and accept it.', action: 'Review consent', section: 'consent', done: false }
      : { step: 1, title: 'Step 1 - Give your consent', body: 'Read Part A (preliminary screening), untick anything you do not agree to, type your name and accept. Nothing is checked before you do.', action: 'Open consent', section: 'consent', done: false };
  }
  if (!i.partB) {
    return { step: 2, title: 'Step 2 - Part B consent for full verification', body: 'Part A is done, thank you. To complete onboarding we need Part B: choose the categories you agree to, type your name and accept. It is valid for 12 months and you can withdraw at any time.', action: 'Open Part B', section: 'consent', done: false };
  }
  if (i.documentsRequested > 0) {
    const n = i.documentsRequested;
    return { step: 3, title: `Upload ${n} requested document${n === 1 ? '' : 's'}`, body: 'Your relationship manager has asked for the documents listed under Documents. PDF, JPG, PNG or WEBP, under 50 MB each.', action: 'Open documents', section: 'documents', done: false };
  }
  const idFlow = (i.flows.digilocker && 'digilocker') || (i.flows.ekyc && 'setu-ekyc') || null;
  if (idFlow && !i.completedFlows.includes('digilocker') && !i.completedFlows.includes('setu-ekyc')) {
    const how = idFlow === 'digilocker' ? 'DigiLocker' : 'Aadhaar eKYC';
    return { step: 3, title: `Step 3 - Verify your identity with ${how}`, body: `Sign in to ${how} yourself; it shares your verified documents with us directly, so you do not have to upload copies. You can also upload documents instead.`, action: `Verify with ${how}`, section: 'verify', done: false };
  }
  if (!i.detailsShared) {
    return { step: 4, title: 'Optional - share your details', body: 'Your required steps are complete. If you like, add your PAN, date of birth and address under My details to speed up the review. Every field is optional.', action: 'Open my details', section: 'details', done: false };
  }
  return { step: null, title: 'Nothing needed from you right now', body: 'Thank you - everything we asked for is in. Your relationship manager will contact you. You can still update your goals or preferences below.', action: null, section: null, done: true };
}
