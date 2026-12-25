"use server";

import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { redirect as nativeRedirect } from "next/navigation";
import { getLocale } from "next-intl/server";
import { getTranslation } from "@/lib/utils/get-translation";
import { systemCancelExpiredOrder } from "@/lib/orders/system-cancel";
import {
  getGuestOrderCookie,
  verifyGuestOrderToken,
} from "@/lib/utils/guest-order-token";
import { revalidatePath, updateTag } from "next/cache";
import {
  LOCALES,
  PAYMENT_WINDOW_MS,
  RETRY_IP_LIMIT,
  RETRY_IP_WINDOW_MS,
  RETRY_ORDER_LIMIT,
  RETRY_ORDER_WINDOW_MS,
} from "@/lib/constants";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";
import { guestTokenSchema, orderIdSchema } from "@/lib/schemas";
import {
  checkRateLimit,
  formatRetryAfter,
  getClientIp,
} from "@/lib/rate-limit";
import { getVerifiedUser } from "@/lib/dal";

function isNextRedirectError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "NEXT_REDIRECT" ||
      ("digest" in error &&
        typeof error.digest === "string" &&
        error.digest.startsWith("NEXT_REDIRECT")))
  );
}

function isStripeResourceMissingError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "resource_missing"
  );
}

function revalidateExpiredOrderPaths(orderId: string) {
  updateTag(SHOP_ANALYTICS_CACHE_TAG);
  LOCALES.forEach((loc) => {
    revalidatePath(`/${loc}/admin`);
    revalidatePath(`/${loc}/admin/shop/orders`);
    revalidatePath(`/${loc}/admin/shop/orders/${orderId}`);
    revalidatePath(`/${loc}/shop`, "layout");
    revalidatePath(`/${loc}/shop/order/${orderId}`);
    revalidatePath(`/${loc}/profile/history`);
  });
}

export async function retryPayment(orderId: string) {
  const parsedOrderId = orderIdSchema.safeParse(orderId);
  if (!parsedOrderId.success) {
    return { error: "notFound" };
  }
  const validOrderId = parsedOrderId.data;

  try {
    const locale = await getLocale();
    const ip = await getClientIp();
    const ipLimit = await checkRateLimit(
      `retry-payment:ip:${ip}`,
      RETRY_IP_LIMIT,
      RETRY_IP_WINDOW_MS,
    );
    if (!ipLimit.allowed) {
      return {
        error: "rateLimited",
        retryAfter: formatRetryAfter(ipLimit.retryAfterMs ?? 0, locale),
      };
    }

    const order = await prisma.order.findFirst({
      where: { id: validOrderId, deletedAt: null },
      select: {
        id: true,
        userId: true,
        paymentMethod: true,
        isPaid: true,
        status: true,
        createdAt: true,
        stripeSessionId: true,
        orderItems: {
          select: {
            size: true,
            customName: true,
            customNumber: true,
            fixedPrice: true,
            quantity: true,
            product: {
              select: {
                translations: {
                  select: { language: true, name: true },
                },
              },
            },
          },
        },
      },
    });

    if (!order) return { error: "notFound" };

    if (order.userId) {
      const activeUser = await getVerifiedUser();
      if (!activeUser || order.userId !== activeUser.id) {
        return { error: "notFound" };
      }
    } else {
      const cookieToken = await getGuestOrderCookie(validOrderId);
      const parsedToken = guestTokenSchema.safeParse(cookieToken);
      if (
        !parsedToken.success ||
        !verifyGuestOrderToken(validOrderId, parsedToken.data)
      ) {
        return { error: "notFound" };
      }
    }

    const orderLimit = await checkRateLimit(
      `retry-payment:order:${validOrderId}`,
      RETRY_ORDER_LIMIT,
      RETRY_ORDER_WINDOW_MS,
    );
    if (!orderLimit.allowed) {
      return {
        error: "rateLimited",
        retryAfter: formatRetryAfter(orderLimit.retryAfterMs ?? 0, locale),
      };
    }

    if (order.paymentMethod !== "CARD") {
      return { error: "invalidPaymentMethod" };
    }

    if (order.isPaid) return { error: "alreadyPaid" };

    if (
      order.status === "CANCELLED" ||
      order.status === "CANCELLED_REFUND_PENDING"
    ) {
      return { error: "cancelled" };
    }

    if (order.status !== "PENDING") {
      return { error: "invalidStatus" };
    }

    const timePassedMs = Date.now() - order.createdAt.getTime();
    if (timePassedMs >= PAYMENT_WINDOW_MS) {
      const cancelled = await systemCancelExpiredOrder(validOrderId);
      if (cancelled) {
        revalidateExpiredOrderPaths(validOrderId);
      }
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
        if (!isStripeResourceMissingError(e)) {
          console.error("Stripe session retrieve error:", e);
          return { error: "stripeError" };
        }
      }
    }

    if (order.orderItems.length === 0) {
      return { error: "invalidOrder" };
    }

    const line_items = order.orderItems.map((item) => {
      const translatedData = getTranslation(
        { translations: item.product.translations },
        locale,
      );
      const itemName = translatedData?.name || "Emerald Gang Product";
      const descriptionParts: string[] = [];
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

    const appUrl = (process.env.AUTH_URL || "http://localhost:3000").replace(
      /\/+$/,
      "",
    );

    const stripeSession = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      mode: "payment",
      billing_address_collection: "auto",
      line_items,
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60 + 60,
      success_url: `${appUrl}/${locale}/shop/order/${order.id}`,
      cancel_url: `${appUrl}/${locale}/shop/order/${order.id}`,
      metadata: {
        orderId: order.id,
      },
    });

    if (!stripeSession.url) {
      return { error: "stripeError" };
    }

    const updated = await prisma.order.updateMany({
      where: {
        id: order.id,
        deletedAt: null,
        status: "PENDING",
        isPaid: false,
        paymentMethod: "CARD",
        stripeSessionId: order.stripeSessionId,
      },
      data: { stripeSessionId: stripeSession.id },
    });

    if (updated.count === 0) {
      await stripe.checkout.sessions
        .expire(stripeSession.id)
        .catch((expireErr) =>
          console.error("Failed to expire orphaned Stripe session:", expireErr),
        );
      return { error: "stateChanged" };
    }

    nativeRedirect(stripeSession.url);
  } catch (error: unknown) {
    if (isNextRedirectError(error)) {
      throw error;
    }

    console.error("Retry payment error:", error);
    return { error: "serverError" };
  }
}
