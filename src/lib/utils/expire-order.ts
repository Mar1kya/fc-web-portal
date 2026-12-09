"use server";

import { prisma } from "@/lib/prisma";
import { revalidatePath, updateTag } from "next/cache";
import { LOCALES } from "@/lib/constants";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";
import { getCurrentUser, getVerifiedAdmin } from "@/lib/dal";
import {
  PAYMENT_WINDOW_MS,
  systemCancelExpiredOrder,
} from "../orders/system-cancel";

export async function cancelExpiredOrders(scope: "own" | "all" = "own") {
  let userIdFilter: string | undefined;

  if (scope === "all") {
    const admin = await getVerifiedAdmin();
    if (!admin) return { expiredCount: 0 };
  } else {
    const user = await getCurrentUser();
    if (!user?.id) return { expiredCount: 0 };
    userIdFilter = user.id;
  }

  const cutoff = new Date(Date.now() - PAYMENT_WINDOW_MS);

  const expiredOrders = await prisma.order.findMany({
    where: {
      ...(userIdFilter ? { userId: userIdFilter } : {}),
      status: "PENDING",
      isPaid: false,
      paymentMethod: "CARD",
      stockRestored: false,
      createdAt: { lt: cutoff },
    },
    select: { id: true },
    take: 50,
  });

  const cancelledIds: string[] = [];
  for (const order of expiredOrders) {
    if (await systemCancelExpiredOrder(order.id)) {
      cancelledIds.push(order.id);
    }
  }

  if (cancelledIds.length > 0) {
    revalidatePath("/admin");
    revalidatePath("/admin/shop/orders");
    updateTag(SHOP_ANALYTICS_CACHE_TAG);
    for (const id of cancelledIds) {
      revalidatePath(`/admin/shop/orders/${id}`);
      LOCALES.forEach((locale) => {
        revalidatePath(`/${locale}/shop/order/${id}`);
        revalidatePath(`/${locale}/profile/history`);
      });
    }
  }

  return { expiredCount: cancelledIds.length };
}