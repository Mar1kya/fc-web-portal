import { NextResponse } from "next/server";
import { TeamContext } from "../../../../../generated/prisma";
import { SOFASCORE_TEAM_IDS } from "@/lib/constants";
import { executeRosterSync } from "@/lib/sync/roster-sync";
import { teamContextSchema } from "@/lib/schemas";
import { isAuthorizedCronRequest } from "@/lib/cron-auth";

export async function GET(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const contextParam = searchParams.get("context");

    let contexts: TeamContext[];
    if (contextParam !== null) {
      const parsed = teamContextSchema.safeParse(contextParam);
      if (!parsed.success) {
        return NextResponse.json(
          { error: "Invalid team context" },
          { status: 400 },
        );
      }
      contexts = [parsed.data];
    } else {
      contexts = Object.keys(SOFASCORE_TEAM_IDS).filter(
        (key): key is TeamContext => teamContextSchema.safeParse(key).success,
      );
    }

    const results = [];
    for (const ctx of contexts) {
      results.push({
        context: ctx,
        ...(await executeRosterSync(ctx)),
      });
    }

    const allFailed =
      results.length > 0 && results.every((r) => !r.success);
    const hasFailure = results.some((r) => !r.success);
    const status = allFailed ? 500 : hasFailure ? 207 : 200;

    return NextResponse.json({ results }, { status });
  } catch (error) {
    console.error("[cron/roster] Unhandled error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}