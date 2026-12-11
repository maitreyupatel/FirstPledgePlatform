/**
 * Browser Supabase configuration: the only client module that reads the
 * VITE_SUPABASE_* values. Vite inlines them into the public bundle at build
 * time, so only the publishable key (or the legacy anon key) belongs here;
 * vite.config.ts refuses to build when a VITE_* value holds a server-only key.
 * Direct property access, so Vite can inline each value.
 */
export const supabaseUrl: string | undefined = import.meta.env.VITE_SUPABASE_URL;

/** The new publishable key wins; the legacy anon key is the fallback. */
export const supabasePublicKey: string | undefined =
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || import.meta.env.VITE_SUPABASE_ANON_KEY;

export const isSupabaseConfigured = !!(supabaseUrl && supabasePublicKey);

/** The variable names, for the "configuration missing" message in ./supabase.ts. */
export const SUPABASE_CONFIG_HELP =
  "  - VITE_SUPABASE_URL\n" +
  "  - VITE_SUPABASE_PUBLISHABLE_KEY (or the legacy VITE_SUPABASE_ANON_KEY)\n";
