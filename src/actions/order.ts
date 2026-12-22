"use server";

import { prisma } from "@/lib/prisma";
import { auth } from "@/auth";
import { revalidatePath, updateTag } from "next/cache";
import { OrderStatusEnum, Prisma } from "../../generated/prisma";
import { stripe } from "@/lib/stripe";
import { LOCALES } from "@/lib/constants";
import { getTranslations } from "next-intl/server";
import {
  getGuestOrderCookie,
  verifyGuestOrderToken,
} from "@/lib/utils/guest-order-token";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";
import { getVerifiedAdmin } from "@/lib/dal";
import {
  guestTokenSchema,
  isPaidSchema,
  manualOrderStatusSchema,
  orderIdSchema,
} from "@/lib/schemas";

function revalidatePublicOrderPaths(orderId: string) {
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/shop/order/${orderId}`);
    revalidatePath(`/${locale}/profile/history`);
  });
}

function revalidateAdminOrderPaths(orderId?: string) {
  updateTag(SHOP_ANALYTICS_CACHE_TAG);
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin`);
    revalidatePath(`/${locale}/admin/shop/orders`);
    if (orderId) {
      revalidatePath(`/${locale}/admin/shop/orders/${orderId}`);
    }
  });
}

function revalidateOrderPaths(orderId?: string) {
  revalidateAdminOrderPaths(orderId);
  if (orderId) {
    revalidatePublicOrderPaths(orderId);
  }
}

export type CancelOrderState =
  | {
      success?: boolean;
      message?: string;
    }
  | undefined;

export type ManualOrderStatus = Exclude<
  OrderStatusEnum,
  "CANCELLED" | "CANCELLED_REFUND_PENDING"
>;

const CANCELLED_STATUSES: OrderStatusEnum[] = [
  OrderStatusEnum.CANCELLED,
  OrderStatusEnum.CANCELLED_REFUND_PENDING,
];

type CancelActor = "USER" | "ADMIN" | "GUEST";

const allowedTransitions: Record<ManualOrderStatus, ManualOrderStatus[]> = {
  PENDING: [OrderStatusEnum.SHIPPED, OrderStatusEnum.DELIVERED],
  PAID: [OrderStatusEnum.SHIPPED, OrderStatusEnum.DELIVERED],
  SHIPPED: [OrderStatusEnum.DELIVERED],
  DELIVERED: [],
};

export async function softDeleteOrder(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = orderIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ID замовлення" };
  }
  const validId = parsedId.data;

  try {
    const existing = await prisma.order.findUnique({
      where: { id: validId },
      select: { status: true, deletedAt: true },
    });
    if (!existing || existing.deletedAt) {
      return {
        success: false,
        message: "Замовлення не знайдено або воно вже приховане",
      };
    }
    if (
      existing.status === OrderStatusEnum.PENDING ||
      existing.status === OrderStatusEnum.CANCELLED_REFUND_PENDING
    ) {
      return {
        success: false,
        message:
          "Неможливо приховати активне замовлення або замовлення в очікуванні повернення коштів",
      };
    }

    const archived = await prisma.order.updateMany({
      where: {
        id: validId,
        deletedAt: null,
        status: {
          notIn: [
            OrderStatusEnum.PENDING,
            OrderStatusEnum.CANCELLED_REFUND_PENDING,
          ],
        },
      },
      data: { deletedAt: new Date() },
    });

    if (archived.count === 0) {
      return {
        success: false,
        message: "Стан замовлення щойно змінився. Оновіть сторінку",
      };
    }

    revalidateOrderPaths(validId);
    return { success: true, message: "Замовлення приховано" };
  } catch (error) {
    console.error("softDeleteOrder error:", error);
    return { success: false, message: "Помилка видалення замовлення" };
  }
}

export async function restoreOrder(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = orderIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ID замовлення" };
  }
  const validId = parsedId.data;

  try {
    const restored = await prisma.order.updateMany({
      where: { id: validId, deletedAt: { not: null } },
      data: { deletedAt: null },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Замовлення не знайдено або воно вже активне",
      };
    }

    revalidateOrderPaths(validId);
    return { success: true, message: "Замовлення відновлено" };
  } catch (error) {
    console.error("restoreOrder error:", error);
    return { success: false, message: "Помилка відновлення замовлення" };
  }
}

export async function updateOrderStatus(id: string, status: ManualOrderStatus) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = orderIdSchema.safeParse(id);
  const parsedStatus = manualOrderStatusSchema.safeParse(status);
  if (!parsedId.success || !parsedStatus.success) {
    return { success: false, message: "Некоректні дані для оновлення статусу" };
  }

  const validId = parsedId.data;
  const validStatus = parsedStatus.data;

  try {
    const order = await prisma.order.findFirst({
      where: { id: validId, deletedAt: null },
      select: { status: true },
    });
    if (!order) {
      return { success: false, message: "Замовлення не знайдено" };
    }
    if (CANCELLED_STATUSES.includes(order.status)) {
      return {
        success: false,
        message: "Неможливо змінити статус скасованого замовлення",
      };
    }

    const parsedCurrentStatus = manualOrderStatusSchema.safeParse(order.status);
    if (!parsedCurrentStatus.success) {
      return {
        success: false,
        message: "Некоректний поточний статус замовлення",
      };
    }

    const currentManualStatus = parsedCurrentStatus.data;
    const allowed = allowedTransitions[currentManualStatus];
    if (!allowed.includes(validStatus)) {
      return {
        success: false,
        message: `Неможливо перевести замовлення зі статусу "${currentManualStatus}" у "${validStatus}"`,
      };
    }

    const updated = await prisma.order.updateMany({
      where: {
        id: validId,
        deletedAt: null,
        status: currentManualStatus,
      },
      data: { status: validStatus },
    });

    if (updated.count === 0) {
      return {
        success: false,
        message: "Статус замовлення щойно змінився. Оновіть сторінку",
      };
    }

    revalidateOrderPaths(validId);
    return { success: true, message: "Статус оновлено" };
  } catch (error) {
    console.error("updateOrderStatus error:", error);
    return { success: false, message: "Помилка оновлення статусу" };
  }
}

export async function updateOrderIsPaid(id: string, isPaid: boolean) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = orderIdSchema.safeParse(id);
  const parsedIsPaid = isPaidSchema.safeParse(isPaid);
  if (!parsedId.success || !parsedIsPaid.success) {
    return { success: false, message: "Некоректні дані для оновлення оплати" };
  }

  const validId = parsedId.data;
  const validIsPaid = parsedIsPaid.data;

  try {
    const order = await prisma.order.findFirst({
      where: { id: validId, deletedAt: null },
      select: {
        status: true,
        isPaid: true,
        paymentMethod: true,
        stripePaymentIntentId: true,
      },
    });
    if (!order) {
      return { success: false, message: "Замовлення не знайдено" };
    }

    const isCancelled = CANCELLED_STATUSES.includes(order.status);

    if (isCancelled && !validIsPaid) {
      return {
        success: false,
        message:
          "Для скасованого замовлення оплата знімається через підтвердження повернення коштів",
      };
    }

    if (isCancelled && validIsPaid) {
      return {
        success: false,
        message: "Неможливо позначити скасоване замовлення як оплачене вручну",
      };
    }

    if (
      !validIsPaid &&
      (order.paymentMethod === "CARD" || order.stripePaymentIntentId !== null)
    ) {
      return {
        success: false,
        message:
          "Для оплати карткою (Stripe) зняття оплати можливе лише через скасування з поверненням коштів",
      };
    }

    let nextStatus: OrderStatusEnum = order.status;
    if (validIsPaid && order.status === OrderStatusEnum.PENDING) {
      nextStatus = OrderStatusEnum.PAID;
    } else if (!validIsPaid && order.status === OrderStatusEnum.PAID) {
      nextStatus = OrderStatusEnum.PENDING;
    }

    if (order.isPaid === validIsPaid && nextStatus === order.status) {
      return {
        success: true,
        message: validIsPaid ? "Оплату підтверджено" : "Оплату скасовано",
      };
    }

    const updated = await prisma.order.updateMany({
      where: {
        id: validId,
        deletedAt: null,
        status: order.status,
        isPaid: order.isPaid,
      },
      data: {
        isPaid: validIsPaid,
        ...(nextStatus !== order.status ? { status: nextStatus } : {}),
      },
    });

    if (updated.count === 0) {
      return {
        success: false,
        message: "Стан замовлення щойно змінився. Оновіть сторінку",
      };
    }

    revalidateOrderPaths(validId);
    return {
      success: true,
      message: validIsPaid ? "Оплату підтверджено" : "Оплату скасовано",
    };
  } catch (error) {
    console.error("updateOrderIsPaid error:", error);
    return { success: false, message: "Помилка оновлення оплати" };
  }
}

export async function markRefundCompleted(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = orderIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ID замовлення" };
  }
  const validId = parsedId.data;

  try {
    const updated = await prisma.order.updateMany({
      where: {
        id: validId,
        deletedAt: null,
        status: OrderStatusEnum.CANCELLED_REFUND_PENDING,
      },
      data: {
        status: OrderStatusEnum.CANCELLED,
        refundedAt: new Date(),
        isPaid: false,
      },
    });

    if (updated.count === 0) {
      const existing = await prisma.order.findFirst({
        where: { id: validId, deletedAt: null },
        select: { status: true },
      });
      if (!existing) {
        return { success: false, message: "Замовлення не знайдено" };
      }
      return {
        success: false,
        message: "Замовлення не очікує підтвердження повернення",
      };
    }

    revalidateOrderPaths(validId);
    return { success: true, message: "Повернення коштів підтверджено" };
  } catch (error) {
    console.error("markRefundCompleted error:", error);
    return { success: false, message: "Помилка підтвердження повернення" };
  }
}

export async function markStockRestored(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = orderIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ID замовлення" };
  }
  const validOrderId = parsedId.data;

  try {
    const order = await prisma.order.findFirst({
      where: { id: validOrderId, deletedAt: null },
      select: { status: true, stockRestored: true },
    });
    if (!order) {
      return { success: false, message: "Замовлення не знайдено" };
    }
    if (!CANCELLED_STATUSES.includes(order.status)) {
      return {
        success: false,
        message: "Замовлення не скасоване",
      };
    }
    if (order.stockRestored) {
      return {
        success: false,
        message: "Товар вже позначено як повернений на склад",
      };
    }

    const done = await prisma.$transaction(
      async (tx) => {
        const claim = await tx.order.updateMany({
          where: {
            id: validOrderId,
            deletedAt: null,
            stockRestored: false,
            status: { in: CANCELLED_STATUSES },
          },
          data: { stockRestored: true },
        });
        if (claim.count === 0) return false;

        const items = await tx.orderItem.findMany({
          where: { orderId: validOrderId },
          select: { variantId: true, quantity: true },
        });
        for (const i of items) {
          if (i.variantId) {
            await tx.productVariant.updateMany({
              where: { id: i.variantId },
              data: { stock: { increment: i.quantity } },
            });
          }
        }
        return true;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (!done) {
      return {
        success: false,
        message: "Товар вже повернено або замовлення не скасоване",
      };
    }

    revalidateOrderPaths(validOrderId);
    return { success: true, message: "Товар повернено на склад" };
  } catch (error) {
    console.error("markStockRestored error:", error);
    return { success: false, message: "Помилка повернення товару на склад" };
  }
}

async function restoreStockAndCancel(
  orderId: string,
  status: "CANCELLED" | "CANCELLED_REFUND_PENDING",
  cancelledBy: "USER" | "ADMIN" | "SYSTEM" | "GUEST",
  refunded: boolean,
  restoreStock: boolean,
  paymentOverride?: { isPaid?: boolean; stripePaymentIntentId?: string | null },
) {
  await prisma.$transaction(
    async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          status: true,
          stockRestored: true,
          orderItems: {
            select: { variantId: true, quantity: true },
          },
        },
      });

      if (!order) return;

      const shouldIncrementStock = restoreStock && !order.stockRestored;

      if (shouldIncrementStock) {
        for (const item of order.orderItems) {
          if (item.variantId) {
            await tx.productVariant.updateMany({
              where: { id: item.variantId },
              data: { stock: { increment: item.quantity } },
            });
          }
        }
      }

      if (order.status !== OrderStatusEnum.CANCELLED_REFUND_PENDING) {
        if (shouldIncrementStock) {
          await tx.order.update({
            where: { id: orderId },
            data: { stockRestored: true },
            select: { id: true },
          });
        }
        return;
      }

      await tx.order.update({
        where: { id: orderId },
        data: {
          status,
          cancelledBy,
          cancelledAt: new Date(),
          stockRestored: order.stockRestored || restoreStock,
          ...(paymentOverride?.isPaid !== undefined
            ? { isPaid: paymentOverride.isPaid }
            : {}),
          ...(paymentOverride?.stripePaymentIntentId
            ? { stripePaymentIntentId: paymentOverride.stripePaymentIntentId }
            : {}),
          ...(refunded ? { refundedAt: new Date(), isPaid: false } : {}),
        },
        select: { id: true },
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

async function cancelOrder(
  orderId: string,
  actor: CancelActor,
): Promise<CancelOrderState> {
  const t = await getTranslations("Shop.OrderPage");
  const parsedOrderId = orderIdSchema.safeParse(orderId);
  if (!parsedOrderId.success) {
    return { success: false, message: t("Cancel.notFound") };
  }
  const validOrderId = parsedOrderId.data;

  try {
    let verifiedUserId: string | null = null;

    if (actor === "ADMIN") {
      if (!(await getVerifiedAdmin())) {
        return { success: false, message: "Немає прав" };
      }
    } else if (actor === "GUEST") {
      const cookieToken = await getGuestOrderCookie(validOrderId);
      const parsedToken = guestTokenSchema.safeParse(cookieToken);
      if (
        !parsedToken.success ||
        !verifyGuestOrderToken(validOrderId, parsedToken.data)
      ) {
        return { success: false, message: t("Cancel.unauthorized") };
      }
    } else if (actor === "USER") {
      const session = await auth();
      if (!session?.user?.id) {
        return { success: false, message: t("Cancel.unauthorized") };
      }
      const activeUser = await prisma.user.findFirst({
        where: { id: session.user.id, deletedAt: null },
        select: { id: true },
      });
      if (!activeUser) {
        return { success: false, message: t("Cancel.unauthorized") };
      }
      verifiedUserId = activeUser.id;
    } else {
      return { success: false, message: t("Cancel.unauthorized") };
    }

    const order = await prisma.order.findFirst({
      where: { id: validOrderId, deletedAt: null },
    });

    if (!order) {
      return { success: false, message: t("Cancel.notFound") };
    }

    if (actor === "USER" && order.userId !== verifiedUserId) {
      return { success: false, message: t("Cancel.forbidden") };
    }

    if (actor === "GUEST" && order.userId !== null) {
      return { success: false, message: t("Cancel.forbidden") };
    }

    if (CANCELLED_STATUSES.includes(order.status)) {
      return { success: false, message: t("Cancel.cannotCancel") };
    }

    const isShippedOrDelivered =
      order.status === OrderStatusEnum.SHIPPED ||
      order.status === OrderStatusEnum.DELIVERED;
    if (isShippedOrDelivered && actor !== "ADMIN") {
      return { success: false, message: t("Cancel.cannotCancel") };
    }

    const claim = await prisma.order.updateMany({
      where: {
        id: validOrderId,
        deletedAt: null,
        status: order.status,
        isPaid: order.isPaid,
        ...(actor === "USER" ? { userId: verifiedUserId } : {}),
        ...(actor === "GUEST" ? { userId: null } : {}),
      },
      data: {
        status: OrderStatusEnum.CANCELLED_REFUND_PENDING,
        cancelledBy: actor,
        cancelledAt: new Date(),
      },
    });

    if (claim.count === 0) {
      return { success: false, message: t("Cancel.cannotCancel") };
    }

    const restoreStock = !isShippedOrDelivered;
    const paths = () => revalidateOrderPaths(validOrderId);

    let effectivelyPaid = order.isPaid;
    let paymentIntentId = order.stripePaymentIntentId;

    if (!effectivelyPaid) {
      if (order.stripeSessionId) {
        let stripeVerifiedUnpaid = false;
        try {
          await stripe.checkout.sessions.expire(order.stripeSessionId);
          stripeVerifiedUnpaid = true;
        } catch {
          try {
            const stripeSession = await stripe.checkout.sessions.retrieve(
              order.stripeSessionId,
            );
            if (stripeSession.payment_status === "paid") {
              effectivelyPaid = true;
              paymentIntentId =
                typeof stripeSession.payment_intent === "string"
                  ? stripeSession.payment_intent
                  : (stripeSession.payment_intent?.id ?? paymentIntentId);
            } else if (stripeSession.status === "expired") {
              stripeVerifiedUnpaid = true;
            } else {
              console.warn(
                `[cancelOrder] Stripe session ${order.stripeSessionId} is still ${stripeSession.status} (${stripeSession.payment_status})`,
              );
            }
          } catch (retrieveErr) {
            console.error("Stripe retrieve during cancel failed:", retrieveErr);
          }
        }

        if (!effectivelyPaid && !stripeVerifiedUnpaid) {
          await restoreStockAndCancel(
            validOrderId,
            OrderStatusEnum.CANCELLED_REFUND_PENDING,
            actor,
            false,
            restoreStock,
          );
          paths();
          return { success: true, message: t("Cancel.successRefundPending") };
        }
      }

      if (!effectivelyPaid) {
        await restoreStockAndCancel(
          validOrderId,
          OrderStatusEnum.CANCELLED,
          actor,
          false,
          restoreStock,
        );
        paths();
        return { success: true, message: t("Cancel.success") };
      }
    }

    if (order.paymentMethod !== "CARD" || !paymentIntentId) {
      await restoreStockAndCancel(
        validOrderId,
        OrderStatusEnum.CANCELLED_REFUND_PENDING,
        actor,
        false,
        restoreStock,
        { isPaid: true, stripePaymentIntentId: paymentIntentId },
      );
      paths();
      return { success: true, message: t("Cancel.successRefundPending") };
    }

    try {
      await stripe.refunds.create(
        {
          payment_intent: paymentIntentId,
        },
        {
          idempotencyKey: `refund_${validOrderId}_${paymentIntentId}`,
        },
      );

      await restoreStockAndCancel(
        validOrderId,
        OrderStatusEnum.CANCELLED,
        actor,
        true,
        restoreStock,
        { stripePaymentIntentId: paymentIntentId },
      );
      paths();
      return { success: true, message: t("Cancel.successRefunded") };
    } catch (error) {
      console.error("Stripe refund error:", error);

      await restoreStockAndCancel(
        validOrderId,
        OrderStatusEnum.CANCELLED_REFUND_PENDING,
        actor,
        false,
        restoreStock,
        { isPaid: true, stripePaymentIntentId: paymentIntentId },
      );
      paths();
      return { success: true, message: t("Cancel.successRefundPending") };
    }
  } catch (error) {
    console.error("Cancel order failed:", error);
    return { success: false, message: t("Cancel.cannotCancel") };
  }
}

export async function cancelOrderByAdmin(
  orderId: string,
): Promise<CancelOrderState> {
  return cancelOrder(orderId, "ADMIN");
}

export async function cancelOrderByUser(
  orderId: string,
): Promise<CancelOrderState> {
  return cancelOrder(orderId, "USER");
}

export async function cancelOrderByGuestToken(
  orderId: string,
): Promise<CancelOrderState> {
  return cancelOrder(orderId, "GUEST");
}
