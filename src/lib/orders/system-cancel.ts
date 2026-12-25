import "server-only";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { Prisma } from "../../../generated/prisma";
import { PAYMENT_WINDOW_MS } from "../constants";

export async function systemCancelExpiredOrder(orderId: string, graceMs = 0) {
  const cutoff = new Date(Date.now() - PAYMENT_WINDOW_MS - graceMs);

  const result = await prisma.$transaction(
    async (tx) => {
      const claim = await tx.order.updateMany({
        where: {
          id: orderId,
          status: "PENDING",
          isPaid: false,
          paymentMethod: "CARD",
          stockRestored: false,
          deletedAt: null,
          createdAt: { lt: cutoff },
        },
        data: {
          status: "CANCELLED",
          stockRestored: true,
          cancelledBy: "SYSTEM",
          cancelledAt: new Date(),
        },
      });
      if (claim.count === 0) {
        return { cancelled: false, stripeSessionId: null as string | null };
      }

      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          stripeSessionId: true,
          orderItems: { select: { variantId: true, quantity: true } },
        },
      });

      const stockByVariant = new Map<string, number>();
      for (const item of order?.orderItems ?? []) {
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

      return {
        cancelled: true,
        stripeSessionId: order?.stripeSessionId ?? null,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );

  if (result.cancelled && result.stripeSessionId) {
    try {
      await stripe.checkout.sessions.expire(result.stripeSessionId);
    } catch (error) {
      console.warn(
        `[system-cancel] Failed to expire Stripe session ${result.stripeSessionId} for order ${orderId}:`,
        error,
      );
    }
  }
  return result.cancelled;
}
