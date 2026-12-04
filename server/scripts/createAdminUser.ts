/**
 * Script to create an admin user in Supabase
 * Usage: npm run create:admin -- <email>
 *   The password is read from NEW_ADMIN_PASSWORD (at least 12 characters),
 *   never from the command line, where it would land in shell history.
 *   Set it without echoing it into history, for example:
 *     bash:       read -rs NEW_ADMIN_PASSWORD && export NEW_ADMIN_PASSWORD
 *     PowerShell: $env:NEW_ADMIN_PASSWORD = Read-Host "Password"
 *   Against a remote project the script refuses to run unless the shell also
 *   sets CONFIRM_SUPABASE_PROJECT_REF=<project-ref> (lib/remoteGuard.ts).
 *
 * This script:
 * 1. Creates a user in Supabase Auth
 * 2. Creates a user profile with admin role
 */

import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { assertWriteTargetConfirmed } from "./lib/remoteGuard";
import { supabaseServerKey } from "../../shared/supabaseKeys";

// Load environment variables FIRST before importing anything that uses them
const { parsed: dotenvParsed } = dotenv.config();

const MIN_PASSWORD_LENGTH = 12;

// Create Supabase admin client directly (bypassing middleware to avoid module load issues)
function getSupabaseAdminClient() {
  // Refuses a remote project unless the shell confirms it for this run
  assertWriteTargetConfirmed({ script: "create:admin", env: process.env, dotenvParsed });

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseServiceRoleKey = supabaseServerKey();

  if (!supabaseUrl || !supabaseServiceRoleKey) {
    throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY (or legacy SUPABASE_SERVICE_ROLE_KEY) must be set");
  }
  
  return createClient(supabaseUrl, supabaseServiceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });
}

async function createAdminUser(email: string, password: string) {
  console.log(`🔐 Creating admin user: ${email}`);

  try {
    const supabase = getSupabaseAdminClient();

    // Step 1: Create auth user
    console.log("📝 Creating authentication user...");
    const { data: authData, error: authError } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true, // Auto-confirm email
    });

    if (authError) {
      throw new Error(`Failed to create auth user: ${authError.message}`);
    }

    if (!authData.user) {
      throw new Error("User creation succeeded but no user data returned");
    }

    const userId = authData.user.id;
    console.log(`✅ Auth user created with ID: ${userId}`);

    // Step 2: Create user profile with admin role
    console.log("👤 Creating user profile with admin role...");
    const { error: profileError } = await supabase
      .from("user_profiles")
      .insert({
        id: userId,
        email: email,
        role: "admin",
      });

    if (profileError) {
      // If profile already exists, update it
      if (profileError.code === "23505") {
        console.log("⚠️  Profile already exists, updating role to admin...");
        const { error: updateError } = await supabase
          .from("user_profiles")
          .update({ role: "admin" })
          .eq("id", userId);

        if (updateError) {
          throw new Error(`Failed to update profile: ${updateError.message}`);
        }
        console.log("✅ Profile updated to admin role");
      } else {
        throw new Error(`Failed to create profile: ${profileError.message}`);
      }
    } else {
      console.log("✅ User profile created with admin role");
    }

    console.log("\n🎉 Admin user created successfully!");
    console.log(`   Email: ${email}`);
    console.log(`   User ID: ${userId}`);
    console.log(`   Role: admin`);
    console.log("\n💡 You can now log in at http://localhost:5173/login");

    process.exit(0);
  } catch (error) {
    console.error("❌ Error creating admin user:", error);
    process.exit(1);
  }
}

// Get command line arguments
const args = process.argv.slice(2);

if (args.length !== 1) {
  console.error("Usage: npm run create:admin -- <email>");
  console.error("  with NEW_ADMIN_PASSWORD set in the shell (see the header of server/scripts/createAdminUser.ts).");
  if (args.length > 1) {
    console.error("\nThe password is no longer accepted as an argument: it would land in shell history.");
  }
  process.exit(1);
}

const email = args[0];
const password = process.env.NEW_ADMIN_PASSWORD ?? "";

if (!email || !password) {
  console.error("Error: an email argument and NEW_ADMIN_PASSWORD are required");
  process.exit(1);
}

if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`Error: Password must be at least ${MIN_PASSWORD_LENGTH} characters long`);
  process.exit(1);
}

createAdminUser(email, password);

