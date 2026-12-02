import { createClient, type SupabaseClient } from '@supabase/supabase-js';

/**
 * Lazily-initialized Supabase client for the subscription module.
 *
 * Credentials come from the environment (see .env.example). They are read at
 * runtime so the module never hardcodes keys. The anon key is safe for the
 * browser ONLY because every privileged action (payment verification, price
 * changes) is a `SECURITY DEFINER` function guarded by an admin-role check and
 * row-level security. Service-role keys must never be used here or shipped to
 * the client.
 */

let client: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient {
  if (client) return client;

  const url = import.meta.env.VITE_SUPABASE_URL?.trim();
  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

  if (!url || !anonKey) {
    throw new Error(
      'Supabase is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (see .env.example).',
    );
  }

  let projectUrl: URL;
  try {
    projectUrl = new URL(url);
  } catch {
    throw new Error('Supabase configuration is invalid. Check VITE_SUPABASE_URL.');
  }
  if (
    (projectUrl.protocol !== 'https:' &&
      !(projectUrl.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(projectUrl.hostname))) ||
    !projectUrl.hostname ||
    projectUrl.username ||
    projectUrl.password ||
    projectUrl.pathname !== '/' ||
    projectUrl.search ||
    projectUrl.hash
  ) {
    throw new Error('Supabase configuration is invalid. Check VITE_SUPABASE_URL.');
  }
  if (/^(YOUR[-_]|SUPABASE[-_]?URL)/i.test(url) || /^(YOUR[-_]|SUPABASE[-_]?ANON)/i.test(anonKey)) {
    throw new Error('Supabase configuration is invalid. Replace the example values in your environment.');
  }
  if (anonKey.startsWith('sb_secret_') || hasServiceRoleClaim(anonKey)) {
    throw new Error('Supabase configuration is invalid. Use the public anon/publishable key, not a secret key.');
  }

  client = createClient(url, anonKey, {
    auth: { persistSession: true, autoRefreshToken: true },
  });
  return client;
}

function hasServiceRoleClaim(key: string): boolean {
  const payload = key.split('.')[1];
  if (!payload) return false;
  try {
    const decoded = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { role?: unknown };
    return decoded.role === 'service_role';
  } catch {
    return false;
  }
}

/** Allow tests / SSR hosts to inject a pre-built client. */
export function setSupabaseInstance(instance: SupabaseClient): void {
  client = instance;
}
