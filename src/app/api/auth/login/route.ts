import { NextResponse } from 'next/server';
import { dbAdmin as db } from '@/lib/db';
import { signToken } from '@/lib/jwt';
import { verifyPassword } from '@/lib/hash';
import { ensureSupabaseAuthUser, getSupabaseAuthSession } from '@/lib/supabase-auth';
import { enforceAuthRateLimit } from '@/lib/rate-limit';
import { logAuditEvent } from '@/lib/audit';
import { recordLatency } from '@/lib/server/latency-telemetry';
import type { Session } from '@supabase/supabase-js';

type LoginUser = {
  id: string;
  tenant_id: string | null;
  email: string;
  password_hash: string;
  role: string | null;
};

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 502, 503, 504, 520, 521, 522, 523, 524]);
const TRANSIENT_DB_CODES = new Set([
  'PGRST000',
  'PGRST001',
  'PGRST002',
  'PGRST003',
  '57P01',
  '57P02',
  '57P03',
  '08000',
  '08003',
  '08006',
]);

function isTransientDatabaseError(error: unknown, status?: number): boolean {
  const errObj = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const effectiveStatus =
    typeof status === 'number' && status > 0
      ? status
      : typeof errObj?.status === 'number'
        ? errObj.status
        : undefined;

  if (typeof effectiveStatus === 'number' && TRANSIENT_HTTP_STATUSES.has(effectiveStatus)) {
    return true;
  }

  const code = typeof errObj?.code === 'string' ? errObj.code : '';
  if (code && TRANSIENT_DB_CODES.has(code)) {
    return true;
  }

  const rawMessage =
    typeof error === 'string'
      ? error
      : typeof errObj?.message === 'string'
        ? errObj.message
        : error instanceof Error
          ? error.message
          : '';
  const msg = rawMessage.toLowerCase();

  return (
    /error code 52[0-4]|522:\s*connection timed out|cloudflare/.test(msg) ||
    /unexpected token '<'|<!doctype html/.test(msg) ||
    /connection timed out|timeout|etimedout|econnreset|econnrefused|enotfound|fetch failed|network error|service unavailable|bad gateway|gateway time-?out/.test(
      msg
    )
  );
}

function summarizeDatabaseError(error: unknown): string {
  const errObj = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const rawMessage =
    typeof error === 'string'
      ? error
      : typeof errObj?.message === 'string'
        ? errObj.message
        : error instanceof Error
          ? error.message
          : String(error);
  return rawMessage.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function temporaryAuthUnavailableResponse() {
  return NextResponse.json(
    { error: 'Authentication service is temporarily unavailable. Please try again shortly.' },
    {
      status: 503,
      headers: {
        'Retry-After': '10',
      },
    }
  );
}

export async function POST(req: Request) {
  const reqStart = performance.now();
  let dbDurationMs = 0;
  let supabaseAuthDurationMs = 0;
  try {
    // IP-based rate limiting — must come before any DB work
    const authLimit = await enforceAuthRateLimit(req, 'login');
    if (authLimit.limited && authLimit.response) return authLimit.response;

    if (!db) {
      console.error('[auth/login] database client is not initialized');
      return NextResponse.json({ error: 'Server error: database client unavailable' }, { status: 500 });
    }

    const { email, password } = await req.json();

    if (!email || !password) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    const normalizedEmail = String(email).trim();
    const normalizedPassword = String(password);
    const lookupEmail = normalizedEmail.toLowerCase();

    // Use maybeSingle() to return null instead of error when user not found
    const dbStart = performance.now();
    const { data: userData, error: queryError, status: queryStatus } = await db
      .from('users')
      .select('*')
      .eq('email', lookupEmail)
      .maybeSingle();
    dbDurationMs = performance.now() - dbStart;
    recordLatency('AUTH', 'login', 'db_latency', dbDurationMs, Boolean(queryError));
    const user = userData as LoginUser | null;

    if (queryError) {
      const transient = isTransientDatabaseError(queryError, queryStatus);
      console.error('[auth/login] database query error:', {
        status: queryStatus,
        code: typeof queryError.code === 'string' ? queryError.code : undefined,
        transient,
        message: summarizeDatabaseError(queryError),
      });
      if (transient) {
        return temporaryAuthUnavailableResponse();
      }
      return NextResponse.json({ error: 'Database error' }, { status: 500 });
    }

    console.debug('[auth/login] attempt for', lookupEmail);

    const isBcryptHash = (hash: string) => typeof hash === 'string' && /^\$2[aby]\$\d{2}\$/.test(hash);

    const validatePassword = async (candidate: string, hash: unknown): Promise<boolean> => {
      if (typeof hash !== 'string') return false;
      // Only ever accept bcrypt hashes — no plaintext fallback.
      // Plaintext comparison is a security hole: even if it exists in the DB,
      // we refuse it. The upgrade path below ensures bcrypt gets written on success.
      if (!isBcryptHash(hash)) {
        console.warn('[auth/login] Rejecting non-bcrypt password hash — plaintext comparison is disabled');
        return false;
      }
      return await verifyPassword(candidate, hash).catch(() => false);
    };

    let isValid = false;
    let authenticatedUser = user;

    // Step 1: Try local password verification if user exists locally
    if (user && user.password_hash) {
      isValid = await validatePassword(normalizedPassword, user.password_hash);
      console.debug('[auth/login] local verify:', isValid ? 'ok' : 'failed');

      if (isValid && !isBcryptHash(user.password_hash)) {
        try {
          const newHash = await import('@/lib/hash').then(m => m.hashPassword(normalizedPassword));
          await db.from('users').update({ password_hash: newHash }).eq('id', user.id);
          console.debug('[auth/login] upgraded legacy password hash for', lookupEmail);
        } catch (upgradeErr) {
          console.warn('[auth/login] failed to upgrade password hash', upgradeErr);
        }
      }
    }

    // Step 2: If local verification failed or user doesn't exist, try Supabase auth
    let supabaseSession: Session | null = null;
    if (!isValid) {
      console.debug('[auth/login] local auth failed or user not found, trying supabase for', lookupEmail);
      // Try Supabase sign-in with retries
      let attempts = 0;
      while (attempts < 2 && !supabaseSession) {
        attempts += 1;
        try {
          console.debug(`[auth/login] trying supabase signin attempt ${attempts} for ${lookupEmail}`);
          supabaseSession = await getSupabaseAuthSession(lookupEmail, normalizedPassword);
        } catch (err) {
          console.debug('[auth/login] supabase signin failed attempt', attempts, summarizeDatabaseError(err));
          if (isTransientDatabaseError(err)) {
            console.error('[auth/login] supabase auth temporarily unavailable:', summarizeDatabaseError(err));
            return temporaryAuthUnavailableResponse();
          }
          if (attempts < 2) {
            await new Promise(res => setTimeout(res, 150));
          }
        }
      }

      if (supabaseSession) {
        isValid = true;
        console.debug('[auth/login] supabase signin successful for', lookupEmail);

        // Step 3: If user doesn't exist locally but Supabase auth succeeded, create/update local user
        if (!user) {
          try {
            const passwordHash = await import('@/lib/hash').then(m => m.hashPassword(normalizedPassword));
            // Get the first existing tenant or use default
            const { data: firstTenant } = await db.from('tenants')
              .select('id')
              .order('created_at', { ascending: true })
              .limit(1)
              .maybeSingle();

            const tenantIdForNewUser = firstTenant?.id || 'default';

            const { data: newUserData, error: createErr } = await db.from('users').insert({
              name: lookupEmail.split('@')[0] || lookupEmail,
              email: lookupEmail,
              password_hash: passwordHash,
              tenant_id: tenantIdForNewUser,
              role: 'user'
            }).select('*').single();
            const newUser = newUserData as LoginUser | null;

            if (createErr) {
              console.warn('[auth/login] failed to create local user from supabase auth:', createErr);
              // Continue anyway - we have Supabase session
            } else if (newUser) {
              authenticatedUser = newUser;
              console.debug('[auth/login] created local user from supabase auth for', lookupEmail);
            }
          } catch (createErr) {
            console.warn('[auth/login] exception creating local user:', createErr);
            // Continue anyway - we have Supabase session
          }
        } else if (user && !isBcryptHash(user.password_hash)) {
          // User exists locally but has non-bcrypt hash - upgrade it
          try {
            const newHash = await import('@/lib/hash').then(m => m.hashPassword(normalizedPassword));
            await db.from('users').update({ password_hash: newHash }).eq('id', user.id);
            console.debug('[auth/login] synced local password hash for', lookupEmail);
          } catch (syncErr) {
            console.warn('[auth/login] failed to sync password hash', syncErr);
          }
        }
      } else {
        console.debug('[auth/login] supabase signin did not return a session');
      }
    }

    if (!isValid) {
      console.warn('[auth/login] invalid credentials for', lookupEmail);
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 400 });
    }

    // Use authenticated user data (either from local or created from supabase)
    if (!authenticatedUser) {
      console.error('[auth/login] no authenticated user data available');
      return NextResponse.json({ error: 'Authentication error' }, { status: 500 });
    }

    const token = await signToken({
      userId: authenticatedUser.id,
      tenantId: authenticatedUser.tenant_id || 'default',
      role: authenticatedUser.role || 'user'
    });

    // Ensure Supabase user exists (harmless if already present)
    const sbSyncStart = performance.now();
    try {
      await ensureSupabaseAuthUser(lookupEmail, normalizedPassword);
      if (!supabaseSession) supabaseSession = await getSupabaseAuthSession(lookupEmail, normalizedPassword);
    } catch {
      // ignore errors here; non-fatal
    }
    supabaseAuthDurationMs = performance.now() - sbSyncStart;
    recordLatency('AUTH', 'login', 'external_api_latency', supabaseAuthDurationMs, false);

    await logAuditEvent({
      tenantId: authenticatedUser.tenant_id,
      userId: authenticatedUser.id,
      action: 'AUTH_LOGIN',
      resource: `user:${authenticatedUser.id}`,
      details: { email: lookupEmail }
    });

    const totalMs = Math.round((performance.now() - reqStart) * 10) / 10;
    recordLatency('AUTH', 'login', 'request_latency', totalMs, false);

    const response = NextResponse.json(
      { token, supabaseSession },
      {
        headers: {
          'Server-Timing': `db;dur=${Math.round(dbDurationMs * 10) / 10}, sb_auth;dur=${Math.round(supabaseAuthDurationMs * 10) / 10}, total;dur=${totalMs}`,
        },
      }
    );
    const refreshToken = supabaseSession?.refresh_token;
    const isSecure = process.env.NODE_ENV === 'production';

    // Set JWT token as httpOnly cookie so it's never accessible to JavaScript (XSS-safe)
    response.cookies.set('token', token, {
      path: '/',
      httpOnly: true,
      secure: isSecure,
      sameSite: 'lax',
      maxAge: 60 * 60 * 24 * 7, // 7 days
    });

    if (refreshToken) {
      response.cookies.set('supabase_refresh_token', String(refreshToken), {
        path: '/',
        httpOnly: true,
        secure: isSecure,
        sameSite: 'lax',
        maxAge: 60 * 60 * 24 * 30,
      });
    }

    return response;
  } catch (error: unknown) {
    if (isTransientDatabaseError(error)) {
      console.error('[auth/login] transient connectivity error:', summarizeDatabaseError(error));
      return temporaryAuthUnavailableResponse();
    }
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
