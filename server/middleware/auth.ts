/**
 * Authentication Middleware
 * Protects admin routes using Supabase JWT tokens or API key fallback
 */

import dotenv from 'dotenv';
// Never under Vitest: the developer .env points at PRODUCTION (see server/index.ts)
if (!process.env.VITEST) dotenv.config();

import { Request, Response, NextFunction } from 'express';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { secretsMatch } from '../utils/secretsMatch';
import { supabasePublicKey, supabaseServerKey } from '../../shared/supabaseKeys';

// Constant-time comparison (backlog E4.12), shared with routes/cron.ts;
// re-exported because callers and tests import it from here.
export { secretsMatch };

const supabaseUrl = process.env.SUPABASE_URL;
// New key names win, the legacy ones are the fallback (shared/supabaseKeys.ts):
// SUPABASE_PUBLISHABLE_KEY or SUPABASE_ANON_KEY; SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY.
const supabaseAnonKey = supabasePublicKey();
const supabaseServiceRoleKey = supabaseServerKey();

/** Shorter keys are refused outright (2026-12): 32 random base64url chars is about 192 bits. */
export const MIN_ADMIN_API_KEY_LENGTH = 32;

export function usableAdminApiKey(raw: string | undefined): string | undefined {
  const key = (raw ?? "").trim();
  return key.length >= MIN_ADMIN_API_KEY_LENGTH ? key : undefined;
}

const RAW_ADMIN_API_KEY = process.env.ADMIN_API_KEY;
const ADMIN_API_KEY = usableAdminApiKey(RAW_ADMIN_API_KEY);
if (RAW_ADMIN_API_KEY && RAW_ADMIN_API_KEY.trim() !== "" && !ADMIN_API_KEY) {
  // Length only, never the key.
  console.warn(
    `ADMIN_API_KEY ignored: ${RAW_ADMIN_API_KEY.trim().length} characters, minimum is ${MIN_ADMIN_API_KEY_LENGTH}. ` +
      "API-key admin access stays disabled until the key is replaced.",
  );
}

/** Supabase access tokens are JWTs (three base64url segments); nothing else is sent to Supabase Auth. */
const JWT_SHAPE = new RegExp("^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]*$");
export function looksLikeJwt(token: string): boolean {
  return token.length < 8192 && JWT_SHAPE.test(token);
}

// Create Supabase client for auth verification
// IMPORTANT: Use the public (publishable or legacy anon) key here, NOT a
// server key: the secret / service-role key bypasses RLS and is only for admin
// operations. The public key identifies the project; getUser() asks Supabase
// Auth to verify the user's token.
const supabaseClient = supabaseUrl && supabaseAnonKey
  ? createClient(supabaseUrl, supabaseAnonKey)
  : null;

if (!supabaseAnonKey) {
  console.error("❌ SUPABASE_PUBLISHABLE_KEY (or legacy SUPABASE_ANON_KEY) is required for JWT verification!");
  console.error("   Please add it to your .env file.");
  console.error("   Find it in Supabase Dashboard > Project Settings > API Keys (publishable key)");
  console.error("   Without it, authentication will fail in production.");
}

/**
 * Middleware to require authentication for admin routes
 * Supports both Supabase JWT tokens and API key fallback
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  // In development mode, allow requests without auth if no keys are configured
  const isDevelopment = process.env.NODE_ENV === 'development';
  // Check if we have proper auth configuration
  // For JWT verification, we need anon key. Service role key is only for fallback API key auth.
  const hasProperAuthConfig = !!(supabaseAnonKey && supabaseUrl);
  // Keyed on the RAW admin key being present: a key too short to be usable
  // must still keep this bypass closed.
  const hasApiKeyFallback = !!((RAW_ADMIN_API_KEY && RAW_ADMIN_API_KEY.trim()) || supabaseServiceRoleKey);
  
  if (isDevelopment && !hasProperAuthConfig && !hasApiKeyFallback) {
    console.warn("⚠️  Development mode: Admin routes are unprotected (no auth keys configured)");
    (req as any).user = { id: 'dev', role: 'admin' };
    return next();
  }
  
  // Warn if anon key is missing (will cause JWT verification to fail)
  if (!supabaseAnonKey && supabaseClient === null) {
    console.error("❌ Cannot verify JWT tokens: SUPABASE_PUBLISHABLE_KEY (or legacy SUPABASE_ANON_KEY) is missing!");
    console.error("   JWT authentication will fail. Only API key fallback will work.");
  }
  
  const authHeader = req.headers.authorization;
  
  if (!authHeader) {
    console.error("❌ No Authorization header found");
    return res.status(401).json({ 
      error: "Unauthorized",
      message: "Authentication required. Please provide a token in the Authorization header."
    });
  }

  // Extract token from Authorization header
  const token = authHeader.startsWith('Bearer ') 
    ? authHeader.substring(7) 
    : authHeader;
  
  if (process.env.NODE_ENV === 'development') {
    console.log(`🔐 Auth check for ${req.method} ${req.path}`);
    console.log(`   Token present: ${!!token}`);
    console.log(`   Token length: ${token?.length || 0}`);
  }

  // Try Supabase JWT verification first. Only JWT-shaped tokens are sent to
  // Supabase Auth: anything else (the admin API key) never leaves the server.
  if (supabaseClient && looksLikeJwt(token)) {
    try {
      console.log("   Attempting Supabase JWT verification...");
      const { data: { user }, error } = await supabaseClient.auth.getUser(token);

      if (error) {
        console.error(`   ❌ Supabase JWT verification failed: ${error.message}`);
        console.error(`   Error code: ${error.status}`);
        // Fall through to API key check
      } else if (user) {
        console.log(`   ✅ Supabase user found: ${user.id}`);
        // Check user role from user_profiles table
        try {
          const adminClient = getSupabaseAdminClient();
          console.log("   Checking user profile...");
          const { data: profile, error: profileError } = await adminClient
            .from("user_profiles")
            .select("role")
            .eq("id", user.id)
            .single();

          if (profileError) {
            console.error("   ❌ Error fetching user profile:", profileError);
            // If profile doesn't exist, treat as non-admin
            return res.status(403).json({
              error: "Forbidden",
              message: "Admin role required. Please contact an administrator.",
              // Raw database errors are for local debugging only
              ...(process.env.NODE_ENV === "development" ? { details: profileError.message } : {}),
            });
          }

          const role = profile?.role || 'user';
          console.log(`   User role: ${role}`);
          
          // Only allow admin users
          if (role !== 'admin') {
            console.error(`   ❌ User does not have admin role (current: ${role})`);
            return res.status(403).json({
              error: "Forbidden",
              message: `Admin role required. Current role: ${role}`
            });
          }

          console.log("   ✅ User authenticated and authorized");
          // User authenticated via Supabase
          (req as any).user = {
            id: user.id,
            email: user.email,
            role: role
          };
          return next();
        } catch (profileErr: any) {
          console.error("   ❌ Error checking user role:", profileErr);
          return res.status(403).json({
            error: "Forbidden",
            message: "Unable to verify admin role.",
            ...(process.env.NODE_ENV === "development"
              ? { details: profileErr?.message }
              : {}),
          });
        }
      } else {
        console.error("   ❌ No user returned from Supabase");
      }
    } catch (error: any) {
      // Fall through to API key check
      console.error("   ❌ Supabase auth exception:", error?.message);
    }
  } else if (!supabaseClient) {
    console.log("   ⚠️  Supabase client not available");
  }

  // Fallback to API key authentication
  // IMPORTANT: Only use ADMIN_API_KEY here — never the service role key.
  // The service role key bypasses Supabase RLS and must not be used as a bearer token.
  const validApiKey = ADMIN_API_KEY;

  if (validApiKey) {
    console.log("   Attempting API key authentication...");
    if (secretsMatch(token, validApiKey)) {
      console.log("   ✅ API key authentication successful");
      (req as any).user = {
        id: 'admin',
        role: 'admin'
      };
      return next();
    } else {
      console.error("   ❌ API key mismatch");
    }
  } else {
    console.log("   ⚠️  No ADMIN_API_KEY configured");
  }

  // No valid authentication found
  console.error("   ❌ All authentication methods failed");
  // Auth-configuration details are useful when debugging locally but are an
  // information-disclosure surface in production — never send them there.
  return res.status(403).json({
    error: "Forbidden",
    message: "Invalid or expired token. Please log in again.",
    ...(process.env.NODE_ENV === "development"
      ? {
          debug: {
            hasToken: !!token,
            tokenLength: token?.length || 0,
            hasSupabaseClient: !!supabaseClient,
            hasApiKey: !!validApiKey,
          },
        }
      : {}),
  });
}

/**
 * Optional auth - doesn't fail if not authenticated, but attaches user if valid
 */
export async function optionalAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  
  if (!authHeader) {
    return next();
  }

  const token = authHeader.startsWith('Bearer ') 
    ? authHeader.substring(7) 
    : authHeader;

  // Try Supabase JWT verification (JWT-shaped tokens only, as in requireAuth)
  if (supabaseClient && looksLikeJwt(token)) {
    try {
      const { data: { user }, error } = await supabaseClient.auth.getUser(token);
      if (!error && user) {
        // Check role from user_profiles — same check as requireAuth
        try {
          const adminClient = getSupabaseAdminClient();
          const { data: profile } = await adminClient
            .from("user_profiles")
            .select("role")
            .eq("id", user.id)
            .single();
          const role = profile?.role || 'user';
          (req as any).user = {
            id: user.id,
            email: user.email,
            role
          };
        } catch {
          (req as any).user = { id: user.id, email: user.email, role: 'user' };
        }
        return next();
      }
    } catch (error) {
      // Continue to API key check
    }
  }

  // Fallback to ADMIN_API_KEY only (never service role key)
  const validApiKey = ADMIN_API_KEY;
  if (validApiKey && secretsMatch(token, validApiKey)) {
    (req as any).user = {
      id: 'admin',
      role: 'admin'
    };
  }

  next();
}

// Memoized clients — one per process. requireAuth/optionalAuth run on every
// request; constructing a fresh Supabase client each time wastes work and
// connection state on serverless.
let anonClient: SupabaseClient | null = null;
let adminClient: SupabaseClient | null = null;

/**
 * Get the shared Supabase client (anon key)
 * Use this for database operations
 */
export function getSupabaseClient() {
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY (or legacy SUPABASE_ANON_KEY) must be set");
  }
  if (!anonClient) {
    anonClient = createClient(supabaseUrl, supabaseAnonKey);
  }
  return anonClient;
}

/**
 * Get the shared Supabase client with service role (for admin operations)
 * WARNING: Only use on server-side, never expose to client
 */
export function getSupabaseAdminClient() {
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY (or legacy SUPABASE_SERVICE_ROLE_KEY) must be set");
  }
  if (!adminClient) {
    adminClient = createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    });
  }
  return adminClient;
}

