/**
 * Service-role Supabase client for machine paths only (provider webhooks,
 * OAuth callbacks from the client portal). It bypasses RLS, so callers must do
 * their own authorisation first. Never import this from a client component.
 */
import { createClient } from '@supabase/supabase-js';
import { timingSafeEqual } from 'node:crypto';
import type { Db } from './server';

export function serviceRoleConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return !!env.NEXT_PUBLIC_SUPABASE_URL?.trim() && !!env.SUPABASE_SERVICE_ROLE_KEY?.trim();
}

export function createServiceSupabase(env: Record<string, string | undefined> = process.env): Db {
  if (!serviceRoleConfigured(env)) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not configured');
  return createClient(env.NEXT_PUBLIC_SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
}

/** Constant-time comparison of a presented secret with the expected one. */
export function secretMatches(presented: string | null | undefined, expected: string | null | undefined): boolean {
  if (!presented || !expected) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Extracts the token from an `Authorization: Bearer <token>` header. */
export function bearerToken(header: string | null | undefined): string | null {
  const m = /^Bearer\s+(.+)$/i.exec(header?.trim() ?? '');
  return m ? m[1].trim() : null;
}
