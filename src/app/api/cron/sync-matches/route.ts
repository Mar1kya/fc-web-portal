import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { TeamContext } from "../../../../../generated/prisma";
import { SOFASCORE_TEAM_IDS } from "@/lib/constants";
import { executeMatchSync } from "@/lib/sync/match-sync";
import { teamContextSchema } from "@/lib/schemas";

function isValidCronAuth(authHeader: string | null, secret: string): boolean {
  if (!authHeader) return false;
  const expected = `Bearer ${secret}`;
  const a = Buffer.from(authHeader);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const authHeader = request.headers.get("authorization");

  if (!secret || !isValidCronAuth(authHeader, secret)) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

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
}