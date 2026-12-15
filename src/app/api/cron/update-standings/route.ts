import { NextResponse } from "next/server";
import { isAuthorizedCronRequest } from "@/lib/cron-auth";
import { teamContextSchema } from "@/lib/schemas";
import { executeStandingsSync } from "@/lib/sync/standings-sync";

export async function GET(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const contextParam = searchParams.get("context");

    let teamContext = undefined;
    if (contextParam !== null) {
      const parsedContext = teamContextSchema.safeParse(contextParam);
      if (!parsedContext.success) {
        return NextResponse.json(
          { error: "Invalid team context" },
          { status: 400 },
        );
      }
      teamContext = parsedContext.data;
    }

    const result = await executeStandingsSync(teamContext);

    if (result.success) {
      return NextResponse.json(result);
    }

    return NextResponse.json({ error: result.message }, { status: 500 });
  } catch (error) {
    console.error("[cron/standings] Unhandled error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
