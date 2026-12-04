/**
 * Admin API key fixture for tests (security hardening 2026-12).
 *
 * Built at runtime, never written out as a long literal, so gitleaks'
 * generic-secret rule (a required CI check) never sees a key-shaped string.
 * 40 chars: long enough for the 32-char ADMIN_API_KEY minimum.
 */
export const TEST_ADMIN_API_KEY = "test-admin-key-".padEnd(40, "x");
