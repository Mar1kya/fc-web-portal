"use server";

import { prisma } from "@/lib/prisma";
import { getLocale, getTranslations } from "next-intl/server";
import { redirect } from "@/i18n/navigation";
import { redirect as nativeRedirect } from "next/navigation";
import {
  checkoutCartSchema,
  createCheckoutSchema,
  deliveryMethodSchema,
  paymentMethodSchema,
} from "@/lib/schemas";
import { CartItem } from "@/store/useCartStore";
import { stripe } from "@/lib/stripe";
import { getTranslation } from "@/lib/utils/get-translation";
import { Prisma } from "../../generated/prisma";
import { setGuestOrderCookie } from "@/lib/utils/guest-order-token";
import { revalidatePath, updateTag } from "next/cache";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";
import {
  CHECKOUT_IP_LIMIT,
  CHECKOUT_IP_WINDOW_MS,
  LOCALES,
} from "@/lib/constants";
import { getVerifiedUser } from "@/lib/dal";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";

function extractRawAddress(
  storedAddress: string | null | undefined,
  postalCode: string | null | undefined,
): string {
  if (!storedAddress) return "";
  const withoutPrefix = storedAddress.replace(/^(?:\[[^\]]+\]\s*)+/, "").trim();
  if (postalCode && withoutPrefix === `№${postalCode.trim()}`) {
    return "";
  }
  return withoutPrefix;
}

export async function getCheckoutInitialData() {
  try {
    const activeUser = await getVerifiedUser();
    if (!activeUser) return null;

    const lastOrder = await prisma.order.findFirst({
      where: { userId: activeUser.id, deletedAt: null },
      orderBy: { createdAt: "desc" },
      select: {
        firstName: true,
        lastName: true,
        phone: true,
        email: true,
        city: true,
        postalCode: true,
        address: true,
      },
    });

    const nameParts = activeUser.name?.trim().split(/\s+/) || [];

    return {
      firstName: lastOrder?.firstName || nameParts[0] || "",
      lastName: lastOrder?.lastName || nameParts.slice(1).join(" ") || "",
      email: lastOrder?.email || activeUser.email || "",
      phone: lastOrder?.phone || "",
      city: lastOrder?.city || "",
      postalCode: lastOrder?.postalCode || "",
      address: extractRawAddress(lastOrder?.address, lastOrder?.postalCode),
    };
  } catch (error) {
    console.error("[checkout] getCheckoutInitialData failed:", error);
    return null;
  }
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

function revalidateCheckoutPaths() {
  updateTag(SHOP_ANALYTICS_CACHE_TAG);
  LOCALES.forEach((loc) => {
    revalidatePath(`/${loc}/admin`);
    revalidatePath(`/${loc}/admin/shop/orders`);
    revalidatePath(`/${loc}/shop`, "layout");
    revalidatePath(`/${loc}/profile/history`);
  });
}

export type CheckoutState = {
  errors?: {
    firstName?: string[];
    lastName?: string[];
    email?: string[];
    phone?: string[];
    city?: string[];
    postalCode?: string[];
    address?: string[];
  };
  message?: string;
  outOfStockItem?: {
    variantId: string;
    availableStock: number;
  };
};

type ResolvedLine = {
  productId: string;
  variantId: string;
  size: string | null;
  quantity: number;
  fixedPrice: Prisma.Decimal;
  customName: string | null;
  customNumber: string | null;
  translations: { language: string; name: string }[];
};

export async function processCheckout(
  cartItems: CartItem[],
  deliveryMethod: "branch" | "postomat" | "courier",
  paymentMethod: "card" | "cod",
  _prevState: CheckoutState | undefined,
  formData: FormData,
): Promise<CheckoutState | undefined> {
  const tErrors = await getTranslations("Shop.CheckoutErrors");
  const tForm = await getTranslations("Shop.CheckoutPage.Form");
  const tSummary = await getTranslations("Shop.CheckoutPage.Summary");
  const locale = await getLocale();

  try {
    if (!(formData instanceof FormData)) {
      return { message: tErrors("invalidData") };
    }

    const ip = await getClientIp();
    const ipLimit = await checkRateLimit(
      `checkout:ip:${ip}`,
      CHECKOUT_IP_LIMIT,
      CHECKOUT_IP_WINDOW_MS,
    );
    if (!ipLimit.allowed) {
      return { message: tErrors("rateLimited") };
    }

    const parsedDelivery = deliveryMethodSchema.safeParse(deliveryMethod);
    const parsedPayment = paymentMethodSchema.safeParse(paymentMethod);
    if (!parsedDelivery.success || !parsedPayment.success) {
      return { message: tErrors("invalidData") };
    }
    const validDeliveryMethod = parsedDelivery.data;
    const validPaymentMethod = parsedPayment.data;

    if (!Array.isArray(cartItems) || cartItems.length === 0) {
      return { message: tErrors("emptyCart") };
    }

    const parsedCart = checkoutCartSchema.safeParse(cartItems);
    if (!parsedCart.success) {
      return { message: tErrors("invalidData") };
    }
    const validCartItems = parsedCart.data;

    const CheckoutSchema = createCheckoutSchema(tErrors);
    const validatedFields = CheckoutSchema.safeParse(
      Object.fromEntries(formData.entries()),
    );

    if (!validatedFields.success) {
      return {
        errors: validatedFields.error.flatten().fieldErrors,
        message: tErrors("invalidData"),
      };
    }

    const { firstName, lastName, email, phone, city, postalCode, address } =
      validatedFields.data;

    if (validDeliveryMethod === "courier" && (!address || address.length < 2)) {
      return {
        errors: { address: [tErrors("tooShort")] },
        message: tErrors("invalidData"),
      };
    }
    if (
      validDeliveryMethod !== "courier" &&
      (!postalCode || postalCode.length < 1)
    ) {
      return {
        errors: { postalCode: [tErrors("tooShort")] },
        message: tErrors("invalidData"),
      };
    }

    const activeUser = await getVerifiedUser();

    const methodTranslate =
      validDeliveryMethod === "branch"
        ? tForm("deliveryBranch")
        : validDeliveryMethod === "postomat"
          ? tForm("deliveryPostomat")
          : tForm("deliveryCourier");

    const finalAddress =
      validDeliveryMethod === "courier"
        ? `[${methodTranslate}] ${address}`
        : `[${methodTranslate}] №${postalCode}`;

    const order = await prisma.$transaction(
      async (tx) => {
        const resolvedLines: ResolvedLine[] = [];
        let totalPrice = new Prisma.Decimal(0);

        const requestedByVariant = new Map<string, number>();
        for (const item of validCartItems) {
          requestedByVariant.set(
            item.variantId,
            (requestedByVariant.get(item.variantId) ?? 0) + item.quantity,
          );
        }

        const uniqueVariantIds = [...requestedByVariant.keys()];
        const variants = await tx.productVariant.findMany({
          where: { id: { in: uniqueVariantIds } },
          select: {
            id: true,
            productId: true,
            size: true,
            stock: true,
            product: {
              select: {
                deletedAt: true,
                isArchived: true,
                isOnSale: true,
                salePrice: true,
                price: true,
                translations: {
                  select: { language: true, name: true },
                },
              },
            },
          },
        });
        const variantMap = new Map(variants.map((v) => [v.id, v]));

        for (const [variantId, totalRequested] of requestedByVariant) {
          const variant = variantMap.get(variantId);
          if (!variant) {
            throw new Error(`VariantNotFound:${variantId}`);
          }
          if (variant.product.deletedAt || variant.product.isArchived) {
            throw new Error(`ProductUnavailable:${variant.productId}`);
          }
          if (variant.stock < totalRequested) {
            throw new Error(`OutOfStock:${variant.id}:${variant.stock}`);
          }
        }

        for (const item of validCartItems) {
          const variant = variantMap.get(item.variantId);
          if (!variant || variant.productId !== item.productId) {
            throw new Error(`VariantNotFound:${item.variantId}`);
          }

          const effectivePrice =
            variant.product.isOnSale && variant.product.salePrice != null
              ? variant.product.salePrice
              : variant.product.price;

          totalPrice = totalPrice.add(effectivePrice.mul(item.quantity));

          resolvedLines.push({
            productId: item.productId,
            variantId: variant.id,
            size: variant.size,
            quantity: item.quantity,
            fixedPrice: effectivePrice,
            customName: item.customName || null,
            customNumber: item.customNumber || null,
            translations: variant.product.translations.map((t) => ({
              language: t.language,
              name: t.name,
            })),
          });
        }

        for (const [variantId, totalRequested] of requestedByVariant) {
          await tx.productVariant.update({
            where: { id: variantId },
            data: { stock: { decrement: totalRequested } },
          });
        }

        const createdOrder = await tx.order.create({
          data: {
            userId: activeUser?.id || null,
            status: "PENDING",
            isPaid: false,
            stockRestored: false,
            paymentMethod: validPaymentMethod === "card" ? "CARD" : "COD",
            totalPrice,
            firstName,
            lastName,
            email: email.toLowerCase().trim(),
            phone,
            city,
            postalCode:
              validDeliveryMethod === "courier" ? "" : postalCode || "",
            address: finalAddress,
            orderItems: {
              create: resolvedLines.map((line) => ({
                productId: line.productId,
                variantId: line.variantId,
                size: line.size,
                quantity: line.quantity,
                fixedPrice: line.fixedPrice,
                customName: line.customName,
                customNumber: line.customNumber,
              })),
            },
          },
          select: { id: true },
        });
        return { order: createdOrder, resolvedLines };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5000,
        timeout: 10000,
      },
    );

    revalidateCheckoutPaths();

    const appUrl = (process.env.AUTH_URL || "http://localhost:3000").replace(
      /\/+$/,
      "",
    );
    const isGuestOrder = !activeUser?.id;

    if (validPaymentMethod === "cod") {
      if (isGuestOrder) {
        await setGuestOrderCookie(order.order.id);
      }
      redirect({
        href: `/shop/order/${order.order.id}`,
        locale: locale,
      });
    } else {
      const line_items = order.resolvedLines.map((line) => {
        const translatedData = getTranslation(
          { translations: line.translations },
          locale,
        );
        const itemName = translatedData?.name || "Emerald Gang Product";

        const descriptionParts = [];
        if (line.size)
          descriptionParts.push(`${tSummary("size")}: ${line.size}`);
        if (line.customName) descriptionParts.push(`Name: ${line.customName}`);
        if (line.customNumber)
          descriptionParts.push(`Number: ${line.customNumber}`);

        const description =
          descriptionParts.length > 0
            ? descriptionParts.join(" • ")
            : undefined;

        return {
          price_data: {
            currency: "uah",
            product_data: {
              name: itemName,
              description,
            },
            unit_amount: Math.round(Number(line.fixedPrice) * 100),
          },
          quantity: line.quantity,
        };
      });

      let checkoutUrl: string;
      let createdStripeSessionId: string | null = null;

      try {
        const stripeSession = await stripe.checkout.sessions.create({
          payment_method_types: ["card"],
          mode: "payment",
          billing_address_collection: "auto",
          line_items,
          expires_at: Math.floor(Date.now() / 1000) + 30 * 60 + 60,
          success_url: `${appUrl}/${locale}/shop/order/${order.order.id}`,
          cancel_url: `${appUrl}/${locale}/shop/order/${order.order.id}`,
          metadata: {
            orderId: order.order.id,
          },
        });

        createdStripeSessionId = stripeSession.id;

        if (!stripeSession.url) {
          throw new Error("Stripe session URL generation failed");
        }

        await prisma.order.update({
          where: { id: order.order.id },
          data: { stripeSessionId: stripeSession.id },
        });

        checkoutUrl = stripeSession.url;
      } catch (stripeError) {
        if (createdStripeSessionId) {
          await stripe.checkout.sessions
            .expire(createdStripeSessionId)
            .catch((expireErr) =>
              console.warn(
                `[checkout] Failed to expire orphaned Stripe session ${createdStripeSessionId}:`,
                expireErr,
              ),
            );
        }

        await prisma.$transaction(
          async (tx) => {
            const claim = await tx.order.updateMany({
              where: {
                id: order.order.id,
                status: "PENDING",
                isPaid: false,
                stockRestored: false,
                deletedAt: null,
              },
              data: {
                status: "CANCELLED",
                stockRestored: true,
                cancelledBy: "SYSTEM",
                cancelledAt: new Date(),
              },
            });
            if (claim.count === 0) return;

            for (const line of order.resolvedLines) {
              await tx.productVariant.updateMany({
                where: { id: line.variantId },
                data: { stock: { increment: line.quantity } },
              });
            }
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
        revalidateCheckoutPaths();
        throw stripeError;
      }
      if (isGuestOrder) {
        await setGuestOrderCookie(order.order.id);
      }

      nativeRedirect(checkoutUrl);
    }
  } catch (error: unknown) {
    const isRedirectError =
      error instanceof Error &&
      (error.message === "NEXT_REDIRECT" ||
        ("digest" in error &&
          typeof error.digest === "string" &&
          error.digest.startsWith("NEXT_REDIRECT")));

    if (isRedirectError) {
      throw error;
    }

    if (isTransactionConflictError(error)) {
      return { message: tErrors("stockConflict") };
    }

    if (error instanceof Error && error.message.startsWith("OutOfStock")) {
      const [, variantId, stockStr] = error.message.split(":");
      const availableStock = parseInt(stockStr, 10);

      return {
        message: tErrors("outOfStock"),
        outOfStockItem: {
          variantId,
          availableStock,
        },
      };
    }

    if (
      error instanceof Error &&
      error.message.startsWith("ProductUnavailable")
    ) {
      return { message: tErrors("productUnavailable") };
    }

    if (error instanceof Error && error.message.startsWith("VariantNotFound")) {
      return { message: tErrors("productUnavailable") };
    }

    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2034"
    ) {
      return { message: tErrors("stockConflict") };
    }

    console.error("Checkout error:", error);
    return { message: tErrors("serverError") };
  }
}
