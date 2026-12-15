import { NextResponse } from "next/server";
import { TeamContext } from "../../../../../generated/prisma";
import { SOFASCORE_TEAM_IDS } from "@/lib/constants";
import { executeMatchSync } from "@/lib/sync/match-sync";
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

    const results = await Promise.all(
      contexts.map(async (ctx) => ({
        context: ctx,
        ...(await executeMatchSync(ctx)),
      })),
    );

    const hasFailure = results.some((r) => !r.success);
    return NextResponse.json({ results }, { status: hasFailure ? 207 : 200 });
  } catch (error) {
    console.error("[cron/matches] Unhandled error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}