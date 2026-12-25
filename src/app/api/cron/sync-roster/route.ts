import { NextResponse } from "next/server";
import { TeamContext } from "../../../../../generated/prisma";
import {
  NO_STORE_HEADERS,
  SOFASCORE_TEAM_IDS,
  TEAM_CONTEXT_PRIORITY,
} from "@/lib/constants";
import { executeRosterSync } from "@/lib/sync/roster-sync";
import { teamContextSchema } from "@/lib/schemas";
import { isAuthorizedCronRequest } from "@/lib/cron-auth";
import { getRapidApiKey } from "@/lib/sofascore-config";

function hasConfiguredTeamId(ctx: TeamContext): boolean {
  return (
    Object.hasOwn(SOFASCORE_TEAM_IDS, ctx) && Boolean(SOFASCORE_TEAM_IDS[ctx])
  );
}

export async function GET(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return new NextResponse("Unauthorized", {
      status: 401,
      headers: NO_STORE_HEADERS,
    });
  }

  try {
    const { searchParams } = new URL(request.url);
    const contextParam = searchParams.get("context");

    let contexts: TeamContext[];
    if (contextParam !== null) {
      const parsed = teamContextSchema.safeParse(contextParam);
      if (!parsed.success || !hasConfiguredTeamId(parsed.data)) {
        return NextResponse.json(
          { error: "Invalid or unconfigured team context" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      contexts = [parsed.data];
    } else {
      contexts = Object.keys(SOFASCORE_TEAM_IDS)
        .filter((key): key is TeamContext => {
          const parsed = teamContextSchema.safeParse(key);
          return parsed.success && hasConfiguredTeamId(parsed.data);
        })
        .sort((a, b) => TEAM_CONTEXT_PRIORITY[a] - TEAM_CONTEXT_PRIORITY[b]);
    }

    if (contexts.length === 0) {
      return NextResponse.json(
        { results: [] },
        { status: 200, headers: NO_STORE_HEADERS },
      );
    }

    getRapidApiKey();

    const results: Array<
      { context: TeamContext } & Awaited<ReturnType<typeof executeRosterSync>>
    > = [];
    for (const ctx of contexts) {
      if (results.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      results.push({
        context: ctx,
        ...(await executeRosterSync(ctx)),
      });
    }

    const allFailed = results.length > 0 && results.every((r) => !r.success);
    const hasFailure = results.some((r) => !r.success);
    const status = allFailed ? 500 : hasFailure ? 207 : 200;

    return NextResponse.json(
      { results },
      { status, headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    console.error("[cron/roster] Unhandled error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
