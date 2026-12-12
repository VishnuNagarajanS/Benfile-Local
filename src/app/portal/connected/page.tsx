const LABEL: Record<string, string> = { digilocker: 'DigiLocker', 'setu-ekyc': 'Aadhaar eKYC', 'setu-aa': 'bank account linking' };

/** Landing page after a provider redirect. It carries no client data and no portal token. */
export default async function ConnectedPage({ searchParams }: { searchParams: Promise<{ flow?: string; result?: string }> }) {
  const sp = await searchParams;
  const what = LABEL[sp.flow ?? ''] ?? 'verification';
  const ok = sp.result === 'ok';
  return (
    <div className="mx-auto max-w-md space-y-3 p-6 text-center">
      <h1 className="text-lg font-semibold">{ok ? `Thank you - ${what} is complete` : `${what[0].toUpperCase()}${what.slice(1)} did not complete`}</h1>
      <p className="text-sm text-ink-300">
        {ok ? 'Your relationship manager will see the result. You can close this tab and go back to the link you were sent.' : 'Nothing was recorded. Please go back to the link you were sent and try again, or tell your relationship manager.'}
      </p>
    </div>
  );
}
