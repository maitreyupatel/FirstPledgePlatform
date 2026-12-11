/**
 * Check a user's admin role; with --promote, grant it.
 *
 *   npm run check:role -- <email>             read-only: prints the profile and
 *                                             what --promote would change
 *   npm run check:role -- <email> --promote   inserts or updates the
 *                                             user_profiles row with role admin
 *
 * --promote writes, so against a remote project it refuses to run unless the
 * shell sets CONFIRM_SUPABASE_PROJECT_REF=<project-ref> for this run
 * (lib/remoteGuard.ts).
 */
import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { assertWriteTargetConfirmed } from "./lib/remoteGuard";
import { supabaseServerKey } from "../../shared/supabaseKeys";

const { parsed: dotenvParsed } = dotenv.config();

const args = process.argv.slice(2);
const promote = args.indexOf("--promote") !== -1;
const email = args.filter((a) => a.indexOf("--") !== 0)[0];

if (!email) {
  console.error("Usage: npm run check:role -- <email> [--promote]");
  console.error("  Without --promote nothing is written; the script reports what --promote would change.");
  process.exit(1);
}

if (promote) {
  try {
    assertWriteTargetConfirmed({ script: "check:role --promote", env: process.env, dotenvParsed });
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceRoleKey = supabaseServerKey();

if (!supabaseUrl || !supabaseServiceRoleKey) {
  console.error("❌ SUPABASE_URL and SUPABASE_SECRET_KEY (or legacy SUPABASE_SERVICE_ROLE_KEY) must be set");
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseServiceRoleKey, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
});

async function checkUserRole(email: string) {
  try {
    // Get user from auth
    const { data: { users }, error: listError } = await supabase.auth.admin.listUsers();

    if (listError) {
      console.error("Error listing users:", listError);
      return;
    }

    const user = users.find(u => u.email === email);

    if (!user) {
      console.error(`❌ User with email ${email} not found`);
      return;
    }

    console.log(`✅ Found user: ${user.email} (ID: ${user.id})`);

    // Check user_profiles
    const { data: profile, error: profileError } = await supabase
      .from("user_profiles")
      .select("*")
      .eq("id", user.id)
      .single();

    if (profileError) {
      console.error("❌ Error fetching profile:", profileError);
      if (!promote) {
        console.log("No change made. With --promote this would create the profile with the admin role.");
        return;
      }
      console.log("Creating profile with admin role...");

      // Create profile with admin role
      const { error: insertError } = await supabase
        .from("user_profiles")
        .insert({
          id: user.id,
          email: user.email,
          role: "admin",
        });

      if (insertError) {
        console.error("❌ Error creating profile:", insertError);
      } else {
        console.log("✅ Created user profile with admin role");
      }
    } else {
      console.log(`Current role: ${profile.role}`);

      if (profile.role !== "admin") {
        if (!promote) {
          console.log(`No change made. With --promote this would change the role from "${profile.role}" to admin.`);
          return;
        }
        console.log("⚠️  User does not have admin role. Updating...");

        const { error: updateError } = await supabase
          .from("user_profiles")
          .update({ role: "admin" })
          .eq("id", user.id);

        if (updateError) {
          console.error("❌ Error updating role:", updateError);
        } else {
          console.log("✅ Updated user role to admin");
        }
      } else {
        console.log("✅ User already has admin role");
      }
    }
  } catch (error) {
    console.error("Error:", error);
  }
}

console.log(`Checking role for: ${email}${promote ? " (--promote)" : " (read-only)"}\n`);
checkUserRole(email).then(() => process.exit(0));
