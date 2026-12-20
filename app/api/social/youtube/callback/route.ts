import type { NextRequest } from "next/server";
import { handleSocialCallback } from "@/lib/social/connect";

export const runtime = "nodejs";

/** OAuth return for a youtube account (docs/social-replies.md). */
export async function GET(request: NextRequest) {
  return handleSocialCallback("YOUTUBE", request);
}
