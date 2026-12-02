import type { Session, SupabaseClient, User } from '@supabase/supabase-js';
import { getSupabase } from '../subscription/lib/supabaseClient';

/**
 * StudySmart authentication service — REAL Supabase Auth only.
 *
 * There is deliberately NO browser-only "preview" fallback here: when the
 * Supabase environment variables are absent, every call throws a clear
 * `AuthNotConfiguredError` and the UI shows the exact setup steps instead of
 * pretending a demo account worked. The anon client key is safe in the browser
 * only because every privileged action is guarded by RLS / SECURITY DEFINER
 * functions on the server.
 *
 * Flows implemented: email+password sign-in, Supabase Auth signup and OTP
 * verification, log out, password reset
 * (request + completion), and the user's private profile row created by a DB
 * trigger.
 */

export interface AuthUser {
  id: string;
  email: string;
  /** Whether Supabase currently considers this email confirmed. */
  emailConfirmed: boolean;
}

export interface Profile {
  id: string;
  email: string | null;
  fullName: string | null;
  country: 'GN' | 'SL' | null;
  createdAt: string;
}

/** Typed error so callers can distinguish "not configured" from real failures. */
export class AuthNotConfiguredError extends Error {
  constructor() {
    super(
      'Supabase Auth is not configured. Set VITE_SUPABASE_URL and ' +
        'VITE_SUPABASE_ANON_KEY in .env (see SETUP.md) before signing up or logging in.',
    );
    this.name = 'AuthNotConfiguredError';
  }
}

/** A normalized, user-safe error thrown to the UI. `code` guides UI branching. */
export class AuthError extends Error {
  code:
    | 'invalid_credentials'
    | 'invalid_email'
    | 'email_not_confirmed'
    | 'email_confirmation_disabled'
    | 'signup_disabled'
    | 'email_delivery'
    | 'signup_database'
    | 'email_taken'
    | 'invalid_otp'
    | 'otp_rate_limited'
    | 'weak_password'
    | 'rate_limited'
    | 'network'
    | 'enter_email'
    | 'enter_full_name'
    | 'password_short'
    | 'new_password_short'
    | 'configuration'
    | 'unknown';
  constructor(message: string, code: AuthError['code']) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

// ---- client access -------------------------------------------------------

/** Returns the shared Supabase client, or null when env vars are missing. */
export function getAuthClient(): SupabaseClient | null {
  try {
    return getSupabase();
  } catch {
    return null;
  }
}

/** True only when real Supabase credentials are present. Never guesses. */
export function isAuthConfigured(): boolean {
  return getAuthClient() !== null;
}

function requireClient(): SupabaseClient {
  const sb = getAuthClient();
  if (!sb) throw new AuthNotConfiguredError();
  return sb;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function mapUser(u: User): AuthUser {
  return {
    id: u.id,
    email: u.email ?? '',
    emailConfirmed: Boolean(u.email_confirmed_at ?? u.confirmed_at),
  };
}

/**
 * Map raw Supabase/postgrest errors onto clear, non-leaky messages. We never
 * surface whether an email exists on password reset (to avoid enumeration).
 */
function toAuthError(error: unknown): AuthError {
  const record = error && typeof error === 'object' ? error : null;
  const message =
    record && 'message' in record && typeof record.message === 'string' ? record.message : '';
  const code = record && 'code' in record && typeof record.code === 'string' ? record.code : '';
  const msg = `${message} ${code}`.toLowerCase();

  if (msg.includes('failed to fetch') || msg.includes('networkerror') || msg.includes('timeout')) {
    return new AuthError("We couldn't reach the server. Check your connection and try again.", 'network');
  }
  if (
    code === 'email_address_invalid' ||
    msg.includes('invalid email') ||
    msg.includes('email address is invalid')
  ) {
    return new AuthError('Enter a valid email address.', 'invalid_email');
  }
  if (
    code === 'otp_expired' ||
    code === 'otp_invalid' ||
    msg.includes('invalid or expired otp') ||
    msg.includes('token has expired') ||
    msg.includes('token is invalid')
  ) {
    return new AuthError('That code is incorrect or expired. Request a new code and try again.', 'invalid_otp');
  }
  if (
    code === 'signup_disabled' ||
    code === 'email_provider_disabled' ||
    msg.includes('signups not allowed for this instance') ||
    msg.includes('signups are disabled') ||
    msg.includes('sign-ups are disabled') ||
    msg.includes('email signups are disabled')
  ) {
    return new AuthError('New account creation is disabled for this project.', 'signup_disabled');
  }
  if (
    code === 'over_email_send_rate_limit' ||
    code === 'over_request_rate_limit' ||
    msg.includes('rate') ||
    msg.includes('too many')
  ) {
    return new AuthError('Too many attempts. Please wait a moment and try again.', 'rate_limited');
  }
  if (
    msg.includes('error sending confirmation email') ||
    msg.includes('failed to send confirmation email') ||
    msg.includes('error sending otp') ||
    msg.includes('failed to send otp') ||
    msg.includes('email address not authorized') ||
    msg.includes('smtp') ||
    msg.includes('email delivery')
  ) {
    return new AuthError(
      'Email delivery failed. The Resend testing sender can only email the Resend account owner. Verify a domain or configure valid custom SMTP.',
      'email_delivery',
    );
  }
  if (
    msg.includes('database error saving new user') ||
    msg.includes('database error creating new user') ||
    code === '42p01' ||
    code === '42501' ||
    (msg.includes('profiles') && (msg.includes('permission denied') || msg.includes('does not exist')))
  ) {
    return new AuthError('The authentication database rejected the new account.', 'signup_database');
  }
  if (msg.includes('invalid login credentials')) {
    return new AuthError('Incorrect email or password.', 'invalid_credentials');
  }
  if (msg.includes('email not confirmed') || msg.includes('not confirmed')) {
    return new AuthError('Please confirm your email address before logging in.', 'email_not_confirmed');
  }
  if (
    msg.includes('already registered') ||
    msg.includes('already been registered') ||
    msg.includes('already exists') ||
    msg.includes('already signed up') ||
    msg.includes('is already in use')
  ) {
    return new AuthError('An account with this email already exists. Try logging in.', 'email_taken');
  }
  if (msg.includes('email confirmation is disabled') || msg.includes('email confirmations are disabled')) {
    return new AuthError('Email confirmation is disabled for this project.', 'email_confirmation_disabled');
  }
  if (
    msg.includes('password') &&
    (msg.includes('should be at least') ||
      msg.includes('weak') ||
      msg.includes('too short') ||
      msg.includes('requirements'))
  ) {
    return new AuthError('Your password is too weak. Use at least 6 characters.', 'weak_password');
  }
  return new AuthError('Something went wrong. Please try again.', 'unknown');
}

// ---- session / user ------------------------------------------------------

export async function getCurrentSession(): Promise<{ user: AuthUser | null; session: Session | null }> {
  const sb = requireClient();
  const { data, error } = await sb.auth.getSession();
  if (error) throw toAuthError(error);
  return { user: data.session?.user ? mapUser(data.session.user) : null, session: data.session };
}

export async function refreshCurrentUser(): Promise<AuthUser | null> {
  const sb = requireClient();
  const { data, error } = await sb.auth.getUser();
  if (error || !data.user) return null;
  return mapUser(data.user);
}

/**
 * Subscribe to auth changes. The `event` is forwarded so the UI can detect
 * PASSWORD_RECOVERY (user arrived from a reset link) and switch to the "choose a
 * new password" form.
 */
export function onAuthChange(
  cb: (user: AuthUser | null, event: string, session: Session | null) => void,
): () => void {
  const sb = requireClient();
  const { data } = sb.auth.onAuthStateChange((event, session) => {
    cb(session?.user ? mapUser(session.user) : null, event, session);
  });
  return () => data.subscription.unsubscribe();
}

// ---- sign up / OTP verification -----------------------------------------

export async function requestSignupOtp(email: string, password: string, fullName: string): Promise<void> {
  const clean = normalizeEmail(email);
  if (!clean) throw new AuthError('Enter your email address.', 'enter_email');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    throw new AuthError('Enter a valid email address.', 'invalid_email');
  }
  if (password.length < 6) {
    throw new AuthError('Your password must be at least 6 characters.', 'password_short');
  }
  if (!fullName.trim()) throw new AuthError('Enter your full name.', 'enter_full_name');

  const sb = requireClient();
  const { data, error } = await sb.auth.signUp({
    email: clean,
    password,
    options: { data: { full_name: fullName.trim() } },
  });
  if (error) throw toAuthError(error);
  if (!data.user) throw new AuthError('Supabase did not return a new account.', 'unknown');
  if (data.user.identities?.length === 0) {
    throw new AuthError('An account with this email already exists. Try logging in.', 'email_taken');
  }
  if (data.session || data.user.email_confirmed_at || data.user.confirmed_at) {
    await sb.auth.signOut();
    throw new AuthError('Email confirmation is disabled for this project. Enable it before allowing sign-up.', 'email_confirmation_disabled');
  }
}

export async function verifySignupOtp(email: string, code: string): Promise<AuthUser> {
  const clean = normalizeEmail(email);
  if (!clean) throw new AuthError('Enter your email address.', 'enter_email');
  if (!/^\d{6}$/.test(code.trim())) {
    throw new AuthError('Enter the 6-digit code from your email.', 'invalid_otp');
  }
  const { data, error } = await requireClient().auth.verifyOtp({
    email: clean,
    token: code.trim(),
    type: 'signup',
  });
  if (error) throw toAuthError(error);
  if (!data.user) throw new AuthError('Supabase could not verify this email address.', 'invalid_otp');
  const user = mapUser(data.user);
  if (!user.emailConfirmed) {
    throw new AuthError('Supabase has not confirmed this email address.', 'invalid_otp');
  }
  return user;
}

export async function resendSignupOtp(email: string): Promise<void> {
  const clean = normalizeEmail(email);
  if (!clean) throw new AuthError('Enter your email address.', 'enter_email');
  const { error } = await requireClient().auth.resend({ type: 'signup', email: clean });
  if (error) throw toAuthError(error);
}

// ---- log in / log out ----------------------------------------------------

export async function signIn(email: string, password: string): Promise<AuthUser> {
  const clean = normalizeEmail(email);
  if (!clean) throw new AuthError('Enter your email address.', 'enter_email');
  const sb = requireClient();
  const { data, error } = await sb.auth.signInWithPassword({ email: clean, password });
  if (error) throw toAuthError(error);
  if (!data.user) throw new AuthError('Incorrect email or password.', 'invalid_credentials');
  const user = mapUser(data.user);
  if (!user.emailConfirmed) {
    throw new AuthError('Please confirm your email address before logging in.', 'email_not_confirmed');
  }
  return user;
}

export async function signOut(): Promise<void> {
  const sb = requireClient();
  const { error } = await sb.auth.signOut();
  if (error) throw toAuthError(error);
}

// ---- password reset ------------------------------------------------------

/**
 * Send a password-reset email. The link returns to `redirectTo` (this app) and
 * supabase-js detects it in the URL, firing a PASSWORD_RECOVERY event.
 * Always resolves with the same message — we never reveal whether the email
 * exists.
 */
export async function requestPasswordReset(email: string, redirectTo?: string): Promise<string> {
  const clean = normalizeEmail(email);
  const sb = requireClient();
  const target =
    redirectTo ??
    (typeof window !== 'undefined' ? new URL('.', window.location.href).href : undefined);
  const { error } = await sb.auth.resetPasswordForEmail(clean, target ? { redirectTo: target } : undefined);
  if (error) throw toAuthError(error);
  return 'If an account exists for that email, a password reset link is on its way.';
}

/** Complete a reset while in a recovery session by setting the new password. */
export async function updatePassword(newPassword: string): Promise<void> {
  if (newPassword.length < 6) {
    throw new AuthError('Your new password must be at least 6 characters.', 'new_password_short');
  }
  const sb = requireClient();
  const { error } = await sb.auth.updateUser({ password: newPassword });
  if (error) throw toAuthError(error);
}

// ---- profile (RLS: owner-only) -------------------------------------------

export async function fetchProfile(userId: string): Promise<Profile | null> {
  const sb = requireClient();
  const { data, error } = await sb.from('profiles').select('*').eq('id', userId).maybeSingle();
  if (error) throw toAuthError(error);
  if (!data) return null;
  return {
    id: data.id,
    email: data.email ?? null,
    fullName: data.full_name ?? null,
    country: (data.country as 'GN' | 'SL' | null) ?? null,
    createdAt: data.created_at ?? new Date(0).toISOString(),
  };
}
