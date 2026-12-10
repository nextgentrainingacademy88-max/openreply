import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { getRequestIp, hashClickIp } from "@/lib/tracking/server";
import { markRecipientClicked } from "@/lib/reminders/clicks";

type RedirectRouteProps = {
  params: Promise<{ slug: string }>;
};

export async function GET(request: NextRequest, { params }: RedirectRouteProps) {
  const { slug } = await params;
  const trackedLink = await prisma.trackedLink.findUnique({
    where: { slug },
    select: {
      id: true,
      workspaceId: true,
      automationId: true,
      destinationUrl: true,
      automation: {
        select: {
          instagramAccountId: true,
        },
      },
    },
  });

  if (!trackedLink) {
    return NextResponse.redirect(new URL("/", request.url), { status: 302 });
  }

  // Tracking must never block the redirect: the person still reaches the link
  // if the click cannot be logged.
  try {
    await prisma.linkClick.create({
      data: {
        workspaceId: trackedLink.workspaceId,
        automationId: trackedLink.automationId,
        instagramAccountId: trackedLink.automation.instagramAccountId,
        trackedLinkId: trackedLink.id,
        ipHash: hashClickIp(getRequestIp(request)),
        userAgent: request.headers.get("user-agent"),
        referrer: request.headers.get("referer"),
      },
    });
  } catch (error) {
    console.error(
      "[Redirect] Failed to log click:",
      error instanceof Error ? error.message : error
    );
  }

  // Reminder DMs: the per-person token (?u=) marks that person as having opened
  // the link. The token is only read here, never forwarded to the destination.
  await markRecipientClicked({
    token: new URL(request.url).searchParams.get("u"),
    automationId: trackedLink.automationId,
    userAgent: request.headers.get("user-agent"),
    method: request.method,
  });

  return NextResponse.redirect(trackedLink.destinationUrl, { status: 302 });
}
