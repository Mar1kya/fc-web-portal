import { NextResponse } from "next/server";
import { isAuthorizedCronRequest } from "@/lib/cron-auth";
import { teamContextSchema } from "@/lib/schemas";
import { executeStandingsSync } from "@/lib/sync/standings-sync";
import { NO_STORE_HEADERS } from "@/lib/constants";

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

    let teamContext = undefined;
    if (contextParam !== null) {
      const parsedContext = teamContextSchema.safeParse(contextParam);
      if (!parsedContext.success) {
        return NextResponse.json(
          { error: "Invalid team context" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      teamContext = parsedContext.data;
    }

    const result = await executeStandingsSync(teamContext);

    if (result.success) {
      const status = result.skipped.length > 0 ? 207 : 200;
      return NextResponse.json(result, { status, headers: NO_STORE_HEADERS });
    }

    return NextResponse.json(
      { error: result.message },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    console.error("[cron/standings] Unhandled error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
