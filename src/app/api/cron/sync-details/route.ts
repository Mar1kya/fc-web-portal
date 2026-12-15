import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { MatchStatus } from "../../../../../generated/prisma";
import { processMatchSync } from "@/lib/services/match-details.service";
import { isAuthorizedCronRequest } from "@/lib/cron-auth";
import { LOCALES, MAX_CANDIDATES_PER_RUN, TARGET_SYNC_COUNT } from "@/lib/constants";

export async function GET(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  try {
    const unsyncedMatches = await prisma.match.findMany({
      where: {
        status: MatchStatus.FINISHED,
        isDetailsSynced: false,
        deletedAt: null,
        sofascoreId: { not: null },
      },
      orderBy: { date: "desc" },
      select: { id: true, slug: true },
      take: MAX_CANDIDATES_PER_RUN,
    });

    if (unsyncedMatches.length === 0) {
      return NextResponse.json({
        success: true,
        message:
          "No unsynced finished matches found. Everything is up to date.",
        processedCount: 0,
      });
    }

    let successCount = 0;
    let failedCount = 0;
    let attemptedCount = 0;

    for (const match of unsyncedMatches) {
      if (successCount >= TARGET_SYNC_COUNT) break;

      if (attemptedCount > 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      attemptedCount++;

      const result = await processMatchSync(match.id);

      if (result.success) {
        successCount++;
      } else {
        failedCount++;
        console.error(
          `[cron/sync-match-details] Failed to sync ${match.slug}:`,
          result.error,
        );
      }
    }

    if (successCount > 0) {
      LOCALES.forEach((locale) => {
        revalidatePath(`/${locale}/admin`);
        revalidatePath(`/${locale}/admin/tournaments/matches`);
        revalidatePath(`/${locale}/matches`, "layout");
        revalidatePath(`/${locale}/team`, "layout");
      });
    }

    const allFailed = attemptedCount > 0 && successCount === 0;
    const status = allFailed ? 500 : failedCount > 0 ? 207 : 200;

    return NextResponse.json(
      {
        success: !allFailed,
        message: "Sync details completed",
        totalFound: unsyncedMatches.length,
        attemptedCount,
        successCount,
        failedCount,
      },
      { status },
    );
  } catch (error: unknown) {
    console.error("[cron/sync-match-details] Unhandled error:", error);
    return NextResponse.json(
      { success: false, error: "Internal server error" },
      { status: 500 },
    );
  }
}