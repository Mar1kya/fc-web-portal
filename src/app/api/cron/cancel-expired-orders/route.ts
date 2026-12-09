import { systemCancelExpiredOrder } from "@/lib/orders/system-cancel";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";
import { revalidatePath, revalidateTag } from "next/cache";
import { LOCALES } from "@/lib/constants";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const candidates = await prisma.order.findMany({
    where: {
      status: "PENDING",
      isPaid: false,
      paymentMethod: "CARD",
      stockRestored: false,
      createdAt: { lt: new Date(Date.now() - 35 * 60 * 1000) },
    },
    select: { id: true },
    take: 100,
  });

  const cancelledIds: string[] = [];
  for (const { id } of candidates) {
    if (await systemCancelExpiredOrder(id, 5 * 60 * 1000)) {
      cancelledIds.push(id);
    }
  }

  if (cancelledIds.length > 0) {
    revalidatePath("/admin");
    revalidatePath("/admin/shop/orders");
    revalidateTag(SHOP_ANALYTICS_CACHE_TAG, "max");
    for (const id of cancelledIds) {
      revalidatePath(`/admin/shop/orders/${id}`);
      LOCALES.forEach((locale) => {
        revalidatePath(`/${locale}/shop/order/${id}`);
        revalidatePath(`/${locale}/profile/history`);
      });
    }
  }

  return NextResponse.json({ cancelledCount: cancelledIds.length });
}