/**
 * Staff-run verification providers. A provider is live when all its env vars are set;
 * the first configured provider for a check is used unless the caller names one.
 */
import type { Env } from '@/lib/integrations/catalog';
import { hypervergeProvider } from './providers/hyperverge';
import { indiconnectProvider } from './providers/indiconnect';
import { mapplsProvider } from './providers/mappls';
import { setuBavProvider } from './providers/setu';
import { decentroProvider } from './providers/decentro';
import { envSet, type CheckKey, type VerificationProvider } from './types';

export const VERIFICATION_PROVIDERS: VerificationProvider[] = [setuBavProvider, hypervergeProvider, mapplsProvider, indiconnectProvider, decentroProvider];

export const ALL_CHECKS: CheckKey[] = ['PAN', 'MOBILE', 'BANK_ACCOUNT', 'ADDRESS', 'EMPLOYMENT', 'GST', 'CREDIT_REPORT', 'DOCUMENT_OCR'];

export function configuredProviders(env: Env = process.env): VerificationProvider[] {
  return VERIFICATION_PROVIDERS.filter((p) => envSet(env, ...p.envVars) || (!!p.altEnvVars?.length && envSet(env, ...p.altEnvVars)));
}

export function providerFor(check: CheckKey, env: Env = process.env, key?: string | null): VerificationProvider | null {
  const live = configuredProviders(env).filter((p) => p.checks.includes(check));
  return (key ? live.find((p) => p.key === key) : live[0]) ?? null;
}

/** Checks no configured provider can run, with the providers that would enable them. */
export function checkAvailability(env: Env = process.env): Array<{ check: CheckKey; provider: string | null; candidates: string[] }> {
  return ALL_CHECKS.map((check) => ({
    check,
    provider: providerFor(check, env)?.name ?? null,
    candidates: VERIFICATION_PROVIDERS.filter((p) => p.checks.includes(check)).map((p) => p.name),
  }));
}
