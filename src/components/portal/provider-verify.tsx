'use client';
import { useState } from 'react';

export interface PortalFlows {
  digilocker: boolean;
  ekyc: boolean;
  aa: boolean;
  /** MSG91 widget settings (public values) when e-mail OTP is available. */
  emailOtp: { widgetId: string; tokenAuth: string } | null;
}

type Msg = { ok: boolean; text: string };

declare global {
  interface Window {
    initSendOTP?: (config: Record<string, unknown>) => void;
  }
}

function loadMsg91(): Promise<void> {
  if (window.initSendOTP) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://verify.msg91.com/otp-provider.js';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Could not load the verification widget'));
    document.body.appendChild(s);
  });
}

/**
 * "Verify with ..." buttons on the client portal. Each one is started by the person, on their
 * own device, after consent. The provider handles their credentials; BENFILE only receives the result.
 */
export function ProviderVerify({ token, flows, fullConsent, previewConsent, onDone }: { token: string; flows: PortalFlows; fullConsent: boolean; previewConsent: boolean; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [mobile, setMobile] = useState('');
  const [email, setEmail] = useState('');

  const start = async (flow: 'digilocker' | 'setu-ekyc' | 'setu-aa') => {
    setBusy(flow);
    setMsg(null);
    try {
      const res = await fetch('/api/portal/connect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, flow, vua: flow === 'setu-aa' ? mobile : undefined }) });
      const j = (await res.json()) as { url?: string; error?: string };
      if (!res.ok || !j.url) throw new Error(j.error ?? 'Could not start');
      window.location.assign(j.url);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
      setBusy(null);
    }
  };

  const verifyEmail = async () => {
    if (!flows.emailOtp) return;
    setBusy('email');
    setMsg(null);
    try {
      await loadMsg91();
      window.initSendOTP!({
        widgetId: flows.emailOtp.widgetId,
        tokenAuth: flows.emailOtp.tokenAuth,
        identifier: email.trim(),
        success: async (data: { message?: string; token?: string }) => {
          const accessToken = data?.message ?? data?.token;
          const res = await fetch('/api/portal/email-otp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, accessToken }) });
          const j = (await res.json()) as { ok?: boolean; error?: string };
          setMsg(res.ok ? { ok: true, text: 'Thank you - your e-mail is verified.' } : { ok: false, text: j.error ?? 'Could not verify' });
          setBusy(null);
          if (res.ok) await onDone();
        },
        failure: () => {
          setMsg({ ok: false, text: 'The code was not confirmed. Please try again.' });
          setBusy(null);
        },
      });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
      setBusy(null);
    }
  };

  const any = flows.digilocker || flows.ekyc || flows.aa || flows.emailOtp;
  if (!any) return <p className="text-ink-300">Online verification is not switched on yet. Your relationship manager will guide you.</p>;

  return (
    <div className="space-y-4">
      {flows.emailOtp && previewConsent ? (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-300">E-mail</h3>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex-1">
              <span className="label">Your e-mail address</span>
              <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
            </label>
            <button type="button" className="btn" disabled={!!busy || !/^\S+@\S+\.\S+$/.test(email)} onClick={verifyEmail}>
              {busy === 'email' ? 'Waiting for code...' : 'Send me a code'}
            </button>
          </div>
        </div>
      ) : null}
      {fullConsent ? (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-300">Identity and bank</h3>
          <div className="flex flex-wrap gap-2">
            {flows.digilocker ? (
              <button type="button" className="btn" disabled={!!busy} onClick={() => start('digilocker')}>
                {busy === 'digilocker' ? 'Opening DigiLocker...' : 'Share documents from DigiLocker'}
              </button>
            ) : null}
            {flows.ekyc ? (
              <button type="button" className="btn" disabled={!!busy} onClick={() => start('setu-ekyc')}>
                {busy === 'setu-ekyc' ? 'Opening...' : 'Aadhaar eKYC (OTP)'}
              </button>
            ) : null}
          </div>
          {flows.aa ? (
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex-1">
                <span className="label">Mobile number registered with your bank</span>
                <input className="input" inputMode="numeric" value={mobile} onChange={(e) => setMobile(e.target.value)} placeholder="98XXXXXXXX" />
              </label>
              <button type="button" className="btn" disabled={!!busy || mobile.replace(/\D/g, '').length < 10} onClick={() => start('setu-aa')}>
                {busy === 'setu-aa' ? 'Opening...' : 'Link bank accounts (Account Aggregator)'}
              </button>
            </div>
          ) : null}
          <p className="text-xs text-ink-400">You sign in on the provider&apos;s own page. We never see your DigiLocker or bank login, or your OTP. Aadhaar numbers are kept masked.</p>
        </div>
      ) : (flows.digilocker || flows.ekyc || flows.aa) ? (
        <p className="text-xs text-ink-400">DigiLocker, Aadhaar eKYC and bank linking open once you accept Part B (full verification).</p>
      ) : null}
      {msg ? <p className={msg.ok ? 'text-sm text-emerald-300' : 'text-sm text-amber-300'}>{msg.text}</p> : null}
    </div>
  );
}
