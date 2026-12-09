// Runs `prisma migrate deploy` only on Vercel production builds.
// Preview builds share the production database; when several previews built at
// once they raced for Prisma's migration lock and failed with P1002 (2026-11-30).
// Previews must never migrate the live database, so they skip this step.
import { execSync } from "node:child_process";

const env = process.env.VERCEL_ENV;

if (env && env !== "production") {
  console.log(`[migrate-if-production] VERCEL_ENV=${env}: skipping prisma migrate deploy`);
  process.exit(0);
}

console.log("[migrate-if-production] running prisma migrate deploy");
execSync("prisma migrate deploy", { stdio: "inherit" });
