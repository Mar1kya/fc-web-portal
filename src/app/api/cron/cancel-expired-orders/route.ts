import { systemCancelExpiredOrder } from "@/lib/orders/system-cancel";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";
import { revalidatePath, revalidateTag } from "next/cache";
import {
  CRON_GRACE_MS,
  LOCALES,
  NO_STORE_HEADERS,
  PAYMENT_WINDOW_MS,
} from "@/lib/constants";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";
import { isAuthorizedCronRequest } from "@/lib/cron-auth";
import { cleanupExpiredRateLimits } from "@/lib/rate-limit";

export async function GET(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const candidates = await prisma.order.findMany({
      where: {
        status: "PENDING",
        isPaid: false,
        paymentMethod: "CARD",
        stockRestored: false,
        deletedAt: null,
        createdAt: {
          lt: new Date(Date.now() - PAYMENT_WINDOW_MS - CRON_GRACE_MS),
        },
      },
      orderBy: { createdAt: "asc" },
      select: { id: true },
      take: 100,
    });

    const cancelledIds: string[] = [];
    let failedCount = 0;

    for (const { id } of candidates) {
      try {
        if (await systemCancelExpiredOrder(id, CRON_GRACE_MS)) {
          cancelledIds.push(id);
        }
      } catch (error) {
        failedCount++;
        console.error(
          `[cron/cancel-expired-orders] Failed to cancel order ${id}:`,
          error,
        );
      }
    }

    if (cancelledIds.length > 0) {
      revalidateTag(SHOP_ANALYTICS_CACHE_TAG, { expire: 0 });
      LOCALES.forEach((locale) => {
        revalidatePath(`/${locale}/admin`);
        revalidatePath(`/${locale}/admin/shop/orders`);
        revalidatePath(`/${locale}/shop`, "layout");
        revalidatePath(`/${locale}/profile/history`);
      });

      for (const id of cancelledIds) {
        LOCALES.forEach((locale) => {
          revalidatePath(`/${locale}/admin/shop/orders/${id}`);
          revalidatePath(`/${locale}/shop/order/${id}`);
        });
      }
    }

    let cleanedRateLimits = 0;
    try {
      cleanedRateLimits = await cleanupExpiredRateLimits();
    } catch (cleanupError) {
      console.warn(
        "[cron/cancel-expired-orders] Failed to cleanup expired rate limits:",
        cleanupError,
      );
    }

    const allFailed =
      candidates.length > 0 && failedCount === candidates.length;
    const status = allFailed ? 500 : failedCount > 0 ? 207 : 200;

    return NextResponse.json(
      {
        cancelledCount: cancelledIds.length,
        failedCount,
        cleanedRateLimits,
      },
      { status, headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    console.error("[cron/cancel-expired-orders] Unhandled error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
