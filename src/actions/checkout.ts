"use server";

import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { getLocale, getTranslations } from "next-intl/server";
import { redirect } from "@/i18n/navigation";
import { redirect as nativeRedirect } from "next/navigation";
import { createCheckoutSchema } from "@/lib/schemas";
import { CartItem } from "@/store/useCartStore";
import { stripe } from "@/lib/stripe";
import { getTranslation } from "@/lib/utils/get-translation";
import { Prisma } from "../../generated/prisma";
import { generateGuestOrderToken } from "@/lib/utils/guest-order-token";
import { revalidatePath, updateTag } from "next/cache";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";

export async function getCheckoutInitialData() {
  const session = await auth();
  if (!session?.user?.id) return null;

  const userData = await prisma.user.findUnique({
    where: { id: session.user.id, deletedAt: null },
    select: {
      name: true,
      email: true,
      orders: {
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        take: 1,
        select: {
          firstName: true,
          lastName: true,
          phone: true,
          email: true,
          city: true,
          postalCode: true,
          address: true,
        },
      },
    },
  });

  if (!userData) return null;
  const lastOrder = userData.orders[0] || null;
  const nameParts = userData.name?.trim().split(" ") || [];

  return {
    firstName: lastOrder?.firstName || nameParts[0] || "",
    lastName: lastOrder?.lastName || nameParts.slice(1).join(" ") || "",
    email: lastOrder?.email || userData.email || "",
    phone: lastOrder?.phone || "",
    city: lastOrder?.city || "",
    postalCode: lastOrder?.postalCode || "",
    address: lastOrder?.address || "",
  };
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

  if (deliveryMethod === "courier" && (!address || address.length < 2)) {
    return {
      errors: { address: [tErrors("tooShort")] },
      message: tErrors("invalidData"),
    };
  }
  if (deliveryMethod !== "courier" && (!postalCode || postalCode.length < 1)) {
    return {
      errors: { postalCode: [tErrors("tooShort")] },
      message: tErrors("invalidData"),
    };
  }

  const session = await auth();

  const methodTranslate =
    deliveryMethod === "branch"
      ? tForm("deliveryBranch")
      : deliveryMethod === "postomat"
        ? tForm("deliveryPostomat")
        : tForm("deliveryCourier");

  const finalAddress =
    deliveryMethod === "courier"
      ? `[${methodTranslate}] ${address}`
      : `[${methodTranslate}] №${postalCode}`;

  try {
    if (!Array.isArray(cartItems) || cartItems.length === 0) {
      return { message: tErrors("emptyCart") };
    }

    const order = await prisma.$transaction(
      async (tx) => {
        const resolvedLines: ResolvedLine[] = [];
        let totalPrice = new Prisma.Decimal(0);

        for (const item of cartItems) {
          if (!item.variantId) {
            throw new Error(`MissingVariantId:${item.productId}`);
          }

          if (!Number.isInteger(item.quantity) || item.quantity < 1) {
            throw new Error(`InvalidQuantity:${item.productId}`);
          }

          const variant = await tx.productVariant.findUnique({
            where: { id: item.variantId },
            include: {
              product: {
                include: { translations: true },
              },
            },
          });

          if (!variant || variant.productId !== item.productId) {
            throw new Error(`VariantNotFound:${item.variantId}`);
          }

          if (variant.product.deletedAt || variant.product.isArchived) {
            throw new Error(`ProductUnavailable:${item.productId}`);
          }

          if (variant.stock < item.quantity) {
            throw new Error(`OutOfStock:${item.variantId}:${variant.stock}`);
          }

          await tx.productVariant.update({
            where: { id: variant.id },
            data: { stock: { decrement: item.quantity } },
          });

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

        const createdOrder = await tx.order.create({
          data: {
            userId: session?.user?.id || null,
            status: "PENDING",
            isPaid: false,
            stockRestored: false,
            paymentMethod: paymentMethod === "card" ? "CARD" : "COD",
            totalPrice,
            firstName,
            lastName,
            email: email.toLowerCase().trim(),
            phone,
            city,
            postalCode: postalCode || "",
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
        });
        return { order: createdOrder, resolvedLines };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5000,
        timeout: 10000,
      },
    );

    revalidatePath("/admin");
    revalidatePath("/admin/shop/orders");
    updateTag(SHOP_ANALYTICS_CACHE_TAG);

    const appUrl = process.env.AUTH_URL || "http://localhost:3000";

    const isGuestOrder = !session?.user?.id;
    const guestToken = isGuestOrder
      ? generateGuestOrderToken(order.order.id)
      : null;
    const tokenQuery = guestToken ? `?token=${guestToken}` : "";

    if (paymentMethod === "cod") {
      redirect({
        href: `/shop/order/${order.order.id}${tokenQuery}`,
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

      try {
        const stripeSession = await stripe.checkout.sessions.create({
          payment_method_types: ["card"],
          mode: "payment",
          billing_address_collection: "auto",
          line_items,
          expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
          success_url: `${appUrl}/${locale}/shop/order/${order.order.id}${tokenQuery}`,
          cancel_url: `${appUrl}/${locale}/shop/order/${order.order.id}${tokenQuery}`,
          metadata: {
            orderId: order.order.id,
          },
        });

        if (!stripeSession.url) {
          throw new Error("Stripe session URL generation failed");
        }

        await prisma.order.update({
          where: { id: order.order.id },
          data: { stripeSessionId: stripeSession.id },
        });

        checkoutUrl = stripeSession.url;
      } catch (stripeError) {
        await prisma.$transaction(
          async (tx) => {
            const claim = await tx.order.updateMany({
              where: {
                id: order.order.id,
                status: "PENDING",
                isPaid: false,
                stockRestored: false,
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
              await tx.productVariant.update({
                where: { id: line.variantId },
                data: { stock: { increment: line.quantity } },
              });
            }
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
        revalidatePath("/admin");
        revalidatePath("/admin/shop/orders");
        updateTag(SHOP_ANALYTICS_CACHE_TAG);
        throw stripeError;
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
