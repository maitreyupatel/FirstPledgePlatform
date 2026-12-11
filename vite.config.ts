import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { assertNoServerKeyInClientEnv } from "./shared/supabaseKeys";

const clientRoot = path.resolve(import.meta.dirname, "client");

export default defineConfig(({ mode }) => {
  // Every VITE_* value is inlined into the public browser bundle. loadEnv
  // returns the VITE_* values from client/.env* AND from process.env (Vercel's
  // project env), so a secret or service-role key in any of them stops the
  // build here. The error names the variables, never their values.
  assertNoServerKeyInClientEnv(loadEnv(mode, clientRoot, "VITE_"));

  return {
    plugins: [
      react(),
    ],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "client", "src"),
        "@shared": path.resolve(import.meta.dirname, "shared"),
        "@assets": path.resolve(import.meta.dirname, "attached_assets"),
      },
    },
    root: clientRoot,
    build: {
      outDir: path.resolve(import.meta.dirname, "dist/public"),
      emptyOutDir: true,
    },
    server: {
      fs: {
        strict: true,
        deny: ["**/.*"],
      },
      proxy: {
        "/api": {
          target: "http://localhost:3000",
          changeOrigin: true,
        },
      },
    },
  };
});
