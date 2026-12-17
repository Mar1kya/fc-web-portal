"use server";

import { prisma } from "@/lib/prisma";
import { linesSchema } from "@/lib/schemas";

export type CartSyncLine = {
  productId: string;
  variantId: string | null;
};

export type CartSyncResult =
  | {
      productId: string;
      variantId: string | null;
      available: false;
      reason: "NOT_FOUND" | "ARCHIVED" | "VARIANT_NOT_FOUND";
    }
  | {
      productId: string;
      variantId: string | null;
      available: true;
      price: number;
      originalPrice: number;
      isOnSale: boolean;
      stock: number;
      slug: string;
      image: string | null;
      translations: { language: string; name: string }[];
      size: string | null;
    };

export async function getLiveCartData(
  lines: CartSyncLine[],
): Promise<CartSyncResult[]> {
  if (Array.isArray(lines) && lines.length === 0) return [];

  const parsed = linesSchema.safeParse(lines);
  if (!parsed.success) {
    throw new Error("Некоректні дані кошика.");
  }

  const validLines = parsed.data;
  const productIds = [...new Set(validLines.map((l) => l.productId))];
  const variantIds = [
    ...new Set(
      validLines
        .map((l) => l.variantId)
        .filter((id): id is string => id !== null),
    ),
  ];

  let products;
  try {
    products = await prisma.product.findMany({
      where: {
        id: { in: productIds },
        deletedAt: null,
      },
      select: {
        id: true,
        slug: true,
        price: true,
        salePrice: true,
        isOnSale: true,
        isArchived: true,
        translations: { select: { language: true, name: true } },
       variants: {
          where: { id: { in: variantIds } },
          select: { id: true, size: true, stock: true },
        },
        media: {
          where: {
            deletedAt: null,
            type: "IMAGE",
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: 1,
          select: { url: true },
        },
      },
    });
  } catch (error) {
    console.error("[cart] getLiveCartData failed:", error);
    throw new Error("Не вдалося оновити дані кошика.");
  }

  const productMap = new Map(products.map((p) => [p.id, p]));

  return validLines.map((line) => {
    const product = productMap.get(line.productId);

    if (!product || product.isArchived) {
      return {
        productId: line.productId,
        variantId: line.variantId,
        available: false,
        reason: !product ? "NOT_FOUND" : "ARCHIVED",
      };
    }

    const variant = line.variantId
      ? product.variants.find((v) => v.id === line.variantId)
      : null;

    if (line.variantId && !variant) {
      return {
        productId: line.productId,
        variantId: line.variantId,
        available: false,
        reason: "VARIANT_NOT_FOUND",
      };
    }

    const originalPrice = Number(product.price);
    const salePrice =
      product.isOnSale && product.salePrice != null
        ? Number(product.salePrice)
        : null;

    return {
      productId: product.id,
      variantId: line.variantId,
      available: true,
      price: salePrice ?? originalPrice,
      originalPrice,
      isOnSale: salePrice !== null,
      stock: variant?.stock ?? 0,
      slug: product.slug,
      image: product.media[0]?.url ?? null,
      translations: product.translations.map((t) => ({
        language: t.language,
        name: t.name,
      })),
      size: variant?.size ?? null,
    };
  });
}