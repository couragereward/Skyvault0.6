import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export function normalizeSupabaseUrl(raw?: string | null): string {
  let value = (raw || '').trim().replace(/^['"]|['"]$/g, '').trim();
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) {
    value = `https://${value}`;
  }
  try {
    const parsed = new URL(value);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (
      parsed.hostname.endsWith('.supabase.co') ||
      parsed.hostname.endsWith('.supabase.in') ||
      /^\/(rest|auth|storage|functions|realtime|graphql)\/v1(\/.*)?$/i.test(cleanPath)
    ) {
      return parsed.origin;
    }
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return value.replace(/\/+$/, '');
  }
}

function normalizeAnonKey(raw?: string | null): string {
  return (raw || '').trim().replace(/^['"]|['"]$/g, '').trim();
}

const buildTimeUrl = normalizeSupabaseUrl(
  import.meta.env.VITE_SUPABASE_URL as string | undefined,
);
const buildTimeAnonKey = normalizeAnonKey(
  import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined,
);

let activeUrl = buildTimeUrl;
let activeAnonKey = buildTimeAnonKey;

function buildClient(url: string, anonKey: string): SupabaseClient {
  return createClient(url, anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  });
}

export let isSupabaseConfigured = Boolean(activeUrl && activeAnonKey);

export let supabaseClient: SupabaseClient | null = isSupabaseConfigured
  ? buildClient(activeUrl, activeAnonKey)
  : null;

export function getSupabaseClient(): SupabaseClient | null {
  return supabaseClient;
}

export function isSupabaseReady(): boolean {
  return Boolean(supabaseClient);
}

export function ensureRuntimeSupabaseClient(
  url?: string | null,
  anonKey?: string | null,
): SupabaseClient | null {
  if (supabaseClient) return supabaseClient;
  const cleanUrl = normalizeSupabaseUrl(url);
  const cleanKey = normalizeAnonKey(anonKey);
  if (!cleanUrl || !cleanKey) return null;

  activeUrl = cleanUrl;
  activeAnonKey = cleanKey;
  isSupabaseConfigured = true;
  supabaseClient = buildClient(cleanUrl, cleanKey);
  return supabaseClient;
}
