import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import Stripe from "stripe";
import { LOCALES } from "@/lib/constants";
import { revalidatePath, revalidateTag } from "next/cache";
import { Prisma } from "../../../../../generated/prisma";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";

function revalidateOrderPaths(orderId: string) {
  revalidatePath("/admin");
  revalidatePath("/admin/shop/orders");
  revalidatePath(`/admin/shop/orders/${orderId}`);
  revalidateTag(SHOP_ANALYTICS_CACHE_TAG, "max");
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/shop/order/${orderId}`);
    revalidatePath(`/${locale}/profile/history`);
  });
}

export async function POST(req: Request) {
  const body = await req.text();
  const headersList = await headers();
  const signature = headersList.get("Stripe-Signature") as string;

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(
      body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET!,
    );
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";
    console.error("Webhook signature verification failed:", errorMessage);
    return new NextResponse(`Webhook Error: ${errorMessage}`, { status: 400 });
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const orderId = session.metadata?.orderId;
    const paymentIntentId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id;

    if (orderId && session.payment_status === "paid") {
      try {
        await prisma.$transaction(
          async (tx) => {
            const order = await tx.order.findUnique({
              where: { id: orderId },
              include: { orderItems: true },
            });

            if (!order || order.isPaid || order.refundedAt) return;

            if (order.status === "CANCELLED_REFUND_PENDING") {
              await tx.order.update({
                where: { id: orderId },
                data: {
                  isPaid: true,
                  deletedAt: null,
                  stripePaymentIntentId:
                    paymentIntentId ?? order.stripePaymentIntentId,
                },
              });
              return;
            }

            if (order.status === "CANCELLED") {
              const canReserve =
                !order.deletedAt &&
                order.cancelledBy === "SYSTEM" &&
                order.stockRestored;

              const requiredByVariant = new Map<string, number>();
              let hasMissingVariant = false;

              for (const item of order.orderItems) {
                if (!item.variantId) {
                  hasMissingVariant = true;
                  break;
                }
                requiredByVariant.set(
                  item.variantId,
                  (requiredByVariant.get(item.variantId) ?? 0) + item.quantity,
                );
              }

              const variantIds = Array.from(requiredByVariant.keys());
              const variants =
                canReserve && !hasMissingVariant && variantIds.length > 0
                  ? await tx.productVariant.findMany({
                      where: { id: { in: variantIds } },
                      select: { id: true, stock: true },
                    })
                  : [];

              const stockByVariant = new Map(
                variants.map((v) => [v.id, v.stock]),
              );

              const enough =
                canReserve &&
                !hasMissingVariant &&
                variantIds.every(
                  (id) =>
                    (stockByVariant.get(id) ?? -1) >=
                    requiredByVariant.get(id)!,
                );

              if (!enough) {
                await tx.order.update({
                  where: { id: orderId },
                  data: {
                    isPaid: true,
                    status: "CANCELLED_REFUND_PENDING",
                    deletedAt: null,
                    stripePaymentIntentId:
                      paymentIntentId ?? order.stripePaymentIntentId,
                  },
                });
                return;
              }

              for (const [variantId, quantity] of requiredByVariant) {
                await tx.productVariant.update({
                  where: { id: variantId },
                  data: { stock: { decrement: quantity } },
                });
              }

              await tx.order.update({
                where: { id: orderId },
                data: {
                  isPaid: true,
                  status: "PENDING",
                  stockRestored: false,
                  cancelledBy: null,
                  cancelledAt: null,
                  stripePaymentIntentId:
                    paymentIntentId ?? order.stripePaymentIntentId,
                },
              });
              return;
            }

            await tx.order.update({
              where: { id: orderId },
              data: {
                isPaid: true,
                deletedAt: null,
                stripePaymentIntentId:
                  paymentIntentId ?? order.stripePaymentIntentId,
              },
            });
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
        revalidateOrderPaths(orderId);
      } catch (error) {
        console.error("Stripe webhook DB error (completed):", error);
        return new NextResponse("Database Error", { status: 500 });
      }
    }
  } else if (event.type === "checkout.session.expired") {
    const session = event.data.object as Stripe.Checkout.Session;
    const orderId = session.metadata?.orderId;

    if (orderId) {
      try {
        await prisma.$transaction(
          async (tx) => {
            const order = await tx.order.findUnique({
              where: { id: orderId },
              include: { orderItems: true },
            });

            if (
              !order ||
              order.isPaid ||
              order.stockRestored ||
              order.status !== "PENDING" ||
              (order.stripeSessionId && order.stripeSessionId !== session.id)
            ) {
              return;
            }

            await tx.order.update({
              where: { id: orderId },
              data: {
                status: "CANCELLED",
                stockRestored: true,
                cancelledBy: "SYSTEM",
                cancelledAt: new Date(),
              },
            });

            for (const item of order.orderItems) {
              if (item.variantId) {
                await tx.productVariant.update({
                  where: { id: item.variantId },
                  data: { stock: { increment: item.quantity } },
                });
              }
            }
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      } catch (error) {
        console.error("Stripe webhook DB error (expired):", error);
        return new NextResponse("Database Error", { status: 500 });
      }
      revalidateOrderPaths(orderId);
    }
  }

  return new NextResponse(null, { status: 200 });
}
