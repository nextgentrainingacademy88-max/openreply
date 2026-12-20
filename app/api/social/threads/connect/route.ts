import { handleSocialConnect } from "@/lib/social/connect";

export const runtime = "nodejs";

/** Start connecting a threads account (docs/social-replies.md). */
export async function GET() {
  return handleSocialConnect("THREADS");
}
