import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { SUPABASE_CONFIG_HELP, supabasePublicKey, supabaseUrl } from "./supabaseConfig";

let supabase: SupabaseClient;

if (!supabaseUrl || !supabasePublicKey) {
  const errorMessage =
    "❌ Supabase configuration missing!\n\n" +
    "Please ensure the following environment variables are set in your .env file:\n" +
    SUPABASE_CONFIG_HELP +
    "\n" +
    "After adding them, restart the Vite dev server (stop and run 'npm run client:dev' again).";
  
  console.error(errorMessage);
  
  // Create a mock client that throws helpful errors when used
  supabase = new Proxy({} as SupabaseClient, {
    get() {
      throw new Error(errorMessage);
    },
  });
} else {
  // Create Supabase client with proper configuration
  supabase = createClient(supabaseUrl, supabasePublicKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
    },
  });
}

export { supabase };
