"use server";

import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { redirect as nativeRedirect } from "next/navigation";
import { getLocale } from "next-intl/server";
import { getTranslation } from "@/lib/utils/get-translation";
import {
  PAYMENT_WINDOW_MS,
  systemCancelExpiredOrder,
} from "@/lib/orders/system-cancel";
import { verifyGuestOrderToken } from "@/lib/utils/guest-order-token";
import { revalidatePath, updateTag } from "next/cache";
import { LOCALES } from "@/lib/constants";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";

function isNextRedirectError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "NEXT_REDIRECT" ||
      ("digest" in error &&
        typeof error.digest === "string" &&
        error.digest.startsWith("NEXT_REDIRECT")))
  );
}

export async function retryPayment(orderId: string, guestToken?: string) {
  try {
    const session = await auth();
    const locale = await getLocale();

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        orderItems: {
          include: { product: { include: { translations: true } } },
        },
      },
    });

    if (!order || order.deletedAt) return { error: "notFound" };

    if (order.userId) {
      if (order.userId !== session?.user?.id) {
        return { error: "unauthorized" };
      }
    } else if (!verifyGuestOrderToken(orderId, guestToken)) {
      return { error: "unauthorized" };
    }

    if (order.isPaid) return { error: "alreadyPaid" };

    if (
      order.status === "CANCELLED" ||
      order.status === "CANCELLED_REFUND_PENDING"
    ) {
      return { error: "cancelled" };
    }

    const isCardPayment = order.paymentMethod === "CARD";
    const timePassedMs = Date.now() - order.createdAt.getTime();
    if (isCardPayment && timePassedMs >= PAYMENT_WINDOW_MS) {
      const cancelled = await systemCancelExpiredOrder(orderId);
      if (cancelled) {
        revalidatePath("/admin");
        revalidatePath("/admin/shop/orders");
        revalidatePath(`/admin/shop/orders/${orderId}`);
        updateTag(SHOP_ANALYTICS_CACHE_TAG);
        LOCALES.forEach((loc) => {
          revalidatePath(`/${loc}/shop/order/${orderId}`);
          revalidatePath(`/${loc}/profile/history`);
        });
      }
      console.log("[DEBUG retryPayment]", { orderId, timePassedMs, cancelled });
      return { error: "cancelled" };
    }

    if (order.stripeSessionId) {
      try {
        const existingSession = await stripe.checkout.sessions.retrieve(
          order.stripeSessionId,
        );
        if (existingSession.status === "open" && existingSession.url) {
          nativeRedirect(existingSession.url);
        }
        if (existingSession.payment_status === "paid") {
          return { error: "alreadyPaid" };
        }
      } catch (e) {
        if (isNextRedirectError(e)) throw e;
      }
    }

    const line_items = order.orderItems.map((item) => {
      const translatedData = getTranslation(
        { translations: item.product.translations },
        locale,
      );
      const itemName = translatedData?.name || "Emerald Gang Product";
      const descriptionParts = [];
      if (item.size) descriptionParts.push(`Size: ${item.size}`);
      if (item.customName) descriptionParts.push(`Name: ${item.customName}`);
      if (item.customNumber)
        descriptionParts.push(`Number: ${item.customNumber}`);

      const description =
        descriptionParts.length > 0 ? descriptionParts.join(" • ") : undefined;

      return {
        price_data: {
          currency: "uah",
          product_data: {
            name: itemName,
            description,
          },
          unit_amount: Math.round(Number(item.fixedPrice) * 100),
        },
        quantity: item.quantity,
      };
    });

    const appUrl = process.env.AUTH_URL || "http://localhost:3000";
    const tokenQuery =
      !order.userId && guestToken ? `?token=${guestToken}` : "";

    const stripeSession = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      mode: "payment",
      billing_address_collection: "auto",
      line_items,
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      success_url: `${appUrl}/${locale}/shop/order/${order.id}${tokenQuery}`,
      cancel_url: `${appUrl}/${locale}/shop/order/${order.id}${tokenQuery}`,
      metadata: {
        orderId: order.id,
      },
    });

    if (!stripeSession.url) {
      return { error: "stripeError" };
    }

    await prisma.order.update({
      where: { id: order.id },
      data: { stripeSessionId: stripeSession.id },
    });

    nativeRedirect(stripeSession.url);
  } catch (error: unknown) {
    if (isNextRedirectError(error)) {
      throw error;
    }

    console.error("Retry payment error:", error);
    return { error: "serverError" };
  }
}
