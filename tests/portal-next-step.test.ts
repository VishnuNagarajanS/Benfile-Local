import { describe, expect, it } from 'vitest';
import { completedFlowsFrom, portalNextStep, type NextStepInput } from '@/lib/portal/next-step';

const base: NextStepInput = { partA: false, partB: false, lapsed: false, documentsRequested: 0, flows: { digilocker: true, ekyc: false, aa: false }, completedFlows: [], detailsShared: false };

describe('portal next step', () => {
  it('asks for Part A first, and says so differently once consent has lapsed', () => {
    expect(portalNextStep(base)).toMatchObject({ step: 1, section: 'consent', done: false });
    expect(portalNextStep({ ...base, lapsed: true }).title).toMatch(/no longer in force/);
  });
  it('after Part A the next step is Part B, even if documents are requested', () => {
    expect(portalNextStep({ ...base, partA: true, documentsRequested: 2 })).toMatchObject({ step: 2, section: 'consent', action: 'Open Part B' });
  });
  it('after Part B, requested documents come before online verification', () => {
    expect(portalNextStep({ ...base, partA: true, partB: true, documentsRequested: 1 })).toMatchObject({ section: 'documents', title: 'Upload 1 requested document' });
    expect(portalNextStep({ ...base, partB: true })).toMatchObject({ section: 'verify', action: 'Verify with DigiLocker' });
    expect(portalNextStep({ ...base, partB: true, flows: { digilocker: false, ekyc: true, aa: false } }).action).toBe('Verify with Aadhaar eKYC');
  });
  it('skips verification once done or when no flow is offered, then ends with nothing needed', () => {
    const done = completedFlowsFrom([{ provider: 'digilocker', status: 'COMPLETED' }, { provider: 'setu-aa', status: 'FAILED' }]);
    expect(done).toEqual(['digilocker']);
    expect(portalNextStep({ ...base, partB: true, completedFlows: done }).section).toBe('details');
    expect(portalNextStep({ ...base, partB: true, flows: { digilocker: false, ekyc: false, aa: false } }).section).toBe('details');
    expect(portalNextStep({ ...base, partB: true, completedFlows: done, detailsShared: true })).toMatchObject({ done: true, section: null, action: null });
  });
});
