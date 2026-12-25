import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import Stripe from "stripe";
import {
  LOCALES,
  NO_STORE_HEADERS,
  WEBHOOK_TX_MAX_RETRIES,
} from "@/lib/constants";
import { revalidatePath, revalidateTag } from "next/cache";
import { Prisma } from "../../../../../generated/prisma";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";
import { orderIdSchema } from "@/lib/schemas";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransactionConflictError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return error.code === "P2034";
  }
  if (error instanceof Error) {
    if (
      error.name === "DriverAdapterError" &&
      error.message.includes("TransactionWriteConflict")
    ) {
      return true;
    }
    const cause = "cause" in error ? error.cause : undefined;
    if (typeof cause === "object" && cause !== null) {
      if ("originalCode" in cause && cause.originalCode === "40001") {
        return true;
      }
      if ("kind" in cause && cause.kind === "TransactionWriteConflict") {
        return true;
      }
    }
  }
  return false;
}

async function runSerializableWithRetry<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < WEBHOOK_TX_MAX_RETRIES; attempt++) {
    try {
      return await prisma.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5000,
        timeout: 15000,
      });
    } catch (error) {
      if (
        isTransactionConflictError(error) &&
        attempt < WEBHOOK_TX_MAX_RETRIES - 1
      ) {
        await delay(50 * (attempt + 1) + Math.floor(Math.random() * 50));
        continue;
      }
      throw error;
    }
  }

  throw new Error("Transaction retry attempts exhausted");
}

function revalidateOrderPaths(orderId: string) {
  revalidateTag(SHOP_ANALYTICS_CACHE_TAG, { expire: 0 });
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin`);
    revalidatePath(`/${locale}/admin/shop/orders`);
    revalidatePath(`/${locale}/admin/shop/orders/${orderId}`);
    revalidatePath(`/${locale}/shop`, "layout");
    revalidatePath(`/${locale}/shop/order/${orderId}`);
    revalidatePath(`/${locale}/profile/history`);
  });
}

export async function POST(req: Request) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error("[stripe-webhook] STRIPE_WEBHOOK_SECRET is not configured");
    return new NextResponse("Webhook misconfigured", {
      status: 500,
      headers: NO_STORE_HEADERS,
    });
  }

  const headersList = await headers();
  const signature = headersList.get("stripe-signature");
  if (!signature) {
    return new NextResponse("Missing signature", {
      status: 400,
      headers: NO_STORE_HEADERS,
    });
  }

  const body = await req.text();
  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (error: unknown) {
    console.error("[stripe-webhook] Signature verification failed:", error);
    return new NextResponse("Invalid webhook signature", {
      status: 400,
      headers: NO_STORE_HEADERS,
    });
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const parsedOrderId = orderIdSchema.safeParse(session.metadata?.orderId);

    if (!parsedOrderId.success) {
      console.warn(
        `[stripe-webhook] Invalid or missing orderId in completed session ${session.id}`,
      );
      return new NextResponse(null, { status: 200, headers: NO_STORE_HEADERS });
    }

    const orderId = parsedOrderId.data;
    const paymentIntentId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id;

    if (session.payment_status === "paid") {
      try {
        const didMutate = await runSerializableWithRetry(async (tx) => {
          const order = await tx.order.findUnique({
            where: { id: orderId },
            select: {
              id: true,
              status: true,
              isPaid: true,
              refundedAt: true,
              deletedAt: true,
              paymentMethod: true,
              totalPrice: true,
              stockRestored: true,
              cancelledBy: true,
              stripePaymentIntentId: true,
              orderItems: {
                select: { variantId: true, quantity: true },
              },
            },
          });

          if (!order || order.isPaid || order.refundedAt) return false;

          const expectedAmount = Math.round(Number(order.totalPrice) * 100);
          const actualAmount = session.amount_total;
          const actualCurrency = session.currency?.toLowerCase();
          const isPaymentMismatch =
            order.paymentMethod !== "CARD" ||
            actualAmount == null ||
            actualAmount !== expectedAmount ||
            actualCurrency !== "uah";

          if (isPaymentMismatch) {
            console.error(
              `[stripe-webhook] CRITICAL payment mismatch for order ${orderId}: session=${session.id}, method=${order.paymentMethod}, expected=${expectedAmount} uah, got=${actualAmount} ${actualCurrency}`,
            );
            await tx.order.update({
              where: { id: orderId },
              data: {
                isPaid: true,
                status: "CANCELLED_REFUND_PENDING",
                deletedAt: null,
                stripeSessionId: session.id,
                stripePaymentIntentId:
                  paymentIntentId ?? order.stripePaymentIntentId,
              },
            });
            return true;
          }

          if (order.status === "CANCELLED_REFUND_PENDING") {
            await tx.order.update({
              where: { id: orderId },
              data: {
                isPaid: true,
                deletedAt: null,
                stripeSessionId: session.id,
                stripePaymentIntentId:
                  paymentIntentId ?? order.stripePaymentIntentId,
              },
            });
            return true;
          }

          if (order.status === "CANCELLED" || order.stockRestored) {
            const canReserve =
              !order.deletedAt &&
              order.stockRestored &&
              order.orderItems.length > 0 &&
              (order.status !== "CANCELLED" || order.cancelledBy === "SYSTEM");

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
                    select: {
                      id: true,
                      stock: true,
                      product: {
                        select: { deletedAt: true, isArchived: true },
                      },
                    },
                  })
                : [];

            const variantMap = new Map(variants.map((v) => [v.id, v]));

            const enough =
              canReserve &&
              !hasMissingVariant &&
              variantIds.length > 0 &&
              variantIds.every((id) => {
                const variant = variantMap.get(id);
                return (
                  variant != null &&
                  variant.product.deletedAt === null &&
                  !variant.product.isArchived &&
                  variant.stock >= requiredByVariant.get(id)!
                );
              });

            if (!enough) {
              await tx.order.update({
                where: { id: orderId },
                data: {
                  isPaid: true,
                  status: "CANCELLED_REFUND_PENDING",
                  deletedAt: null,
                  stripeSessionId: session.id,
                  stripePaymentIntentId:
                    paymentIntentId ?? order.stripePaymentIntentId,
                },
              });
              return true;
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
                stripeSessionId: session.id,
                stripePaymentIntentId:
                  paymentIntentId ?? order.stripePaymentIntentId,
              },
            });
            return true;
          }

          await tx.order.update({
            where: { id: orderId },
            data: {
              isPaid: true,
              deletedAt: null,
              stripeSessionId: session.id,
              stripePaymentIntentId:
                paymentIntentId ?? order.stripePaymentIntentId,
            },
          });
          return true;
        });

        if (didMutate) {
          revalidateOrderPaths(orderId);
        }
      } catch (error) {
        console.error("[stripe-webhook] DB error (completed):", error);
        return new NextResponse("Database Error", {
          status: 500,
          headers: NO_STORE_HEADERS,
        });
      }
    }
  } else if (event.type === "checkout.session.expired") {
    const session = event.data.object as Stripe.Checkout.Session;
    const parsedOrderId = orderIdSchema.safeParse(session.metadata?.orderId);

    if (!parsedOrderId.success) {
      console.warn(
        `[stripe-webhook] Invalid or missing orderId in expired session ${session.id}`,
      );
      return new NextResponse(null, { status: 200, headers: NO_STORE_HEADERS });
    }

    const orderId = parsedOrderId.data;

    try {
      const didMutate = await runSerializableWithRetry(async (tx) => {
        const order = await tx.order.findUnique({
          where: { id: orderId },
          select: {
            id: true,
            status: true,
            isPaid: true,
            stockRestored: true,
            deletedAt: true,
            paymentMethod: true,
            stripeSessionId: true,
            orderItems: {
              select: { variantId: true, quantity: true },
            },
          },
        });

        if (
          !order ||
          order.deletedAt !== null ||
          order.paymentMethod !== "CARD" ||
          order.isPaid ||
          order.stockRestored ||
          order.status !== "PENDING" ||
          (order.stripeSessionId && order.stripeSessionId !== session.id)
        ) {
          return false;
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

        const stockByVariant = new Map<string, number>();
        for (const item of order.orderItems) {
          if (item.variantId) {
            stockByVariant.set(
              item.variantId,
              (stockByVariant.get(item.variantId) ?? 0) + item.quantity,
            );
          }
        }

        for (const [variantId, quantity] of stockByVariant) {
          await tx.productVariant.updateMany({
            where: { id: variantId },
            data: { stock: { increment: quantity } },
          });
        }

        return true;
      });

      if (didMutate) {
        revalidateOrderPaths(orderId);
      }
    } catch (error) {
      console.error("[stripe-webhook] DB error (expired):", error);
      return new NextResponse("Database Error", {
        status: 500,
        headers: NO_STORE_HEADERS,
      });
    }
  }

  return new NextResponse(null, { status: 200, headers: NO_STORE_HEADERS });
}
