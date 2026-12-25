"use server";

import { prisma } from "@/lib/prisma";
import { revalidatePath, updateTag } from "next/cache";
import { LOCALES, MAX_SLUG_BASE_LENGTH } from "@/lib/constants";
import { entityIdSchema, productSchema } from "@/lib/schemas";
import { z } from "zod";
import slugify from "slugify";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";
import { randomUUID } from "crypto";
import { Prisma } from "../../generated/prisma";
import { deleteUploadThingFilesByUrls } from "@/lib/uploadthing-server";
import { getVerifiedAdmin } from "@/lib/dal";
import {
  sanitizeRichText,
  stripHtmlToText,
} from "@/lib/utils/sanitize-rich-text";

function revalidateProductPaths(slug?: string, playerSlugs: string[] = []) {
  updateTag(SHOP_ANALYTICS_CACHE_TAG);
  const uniquePlayers = [...new Set(playerSlugs.filter(Boolean))];
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin/shop/products`);
    revalidatePath(`/${locale}/shop`, "layout");
    revalidatePath(`/${locale}/admin`);
    revalidatePath(`/${locale}`);
    if (slug) {
      revalidatePath(`/${locale}/shop/${slug}`);
    }
    uniquePlayers.forEach((playerSlug) => {
      revalidatePath(`/${locale}/team/${playerSlug}`);
    });
  });
}

export type BoundProductData = z.input<typeof productSchema>;

export type ProductFormState = {
  success?: boolean;
  message?: string;
  errors?: Record<string, string[]>;
};

function buildProductSlug(nameEn: string): string {
  const base = slugify(nameEn, { lower: true, strict: true, trim: true })
    .slice(0, MAX_SLUG_BASE_LENGTH)
    .replace(/-+$/, "");
  const suffix = randomUUID().slice(0, 8);
  return base ? `${base}-${suffix}` : `product-${suffix}`;
}

function getUniqueTargets(
  error: Prisma.PrismaClientKnownRequestError,
): string[] {
  const target = error.meta?.target;
  if (Array.isArray(target)) return target.map(String);
  if (typeof target === "string") return [target];
  return [];
}

async function getProductRevalidationMeta(id: string) {
  const product = await prisma.product.findUnique({
    where: { id },
    select: {
      slug: true,
      relatedPlayers: { select: { slug: true } },
    },
  });
  if (!product) return null;
  return {
    slug: product.slug,
    playerSlugs: product.relatedPlayers.map((p) => p.slug),
  };
}

async function findOrphanedMediaUrls(
  tx: Prisma.TransactionClient,
  candidateUrls: string[],
): Promise<string[]> {
  const uniqueUrls = [...new Set(candidateUrls.filter(Boolean))];
  if (uniqueUrls.length === 0) return [];

  const [
    remainingMedia,
    remainingCovers,
    remainingLogos,
    remainingPlayerAvatars,
    remainingCoachAvatars,
  ] = await Promise.all([
    tx.media.findMany({
      where: { url: { in: uniqueUrls } },
      select: { url: true },
    }),
    tx.gallery.findMany({
      where: { coverUrl: { in: uniqueUrls } },
      select: { coverUrl: true },
    }),
    tx.opponent.findMany({
      where: { logoUrl: { in: uniqueUrls } },
      select: { logoUrl: true },
    }),
    tx.player.findMany({
      where: { avatar: { in: uniqueUrls } },
      select: { avatar: true },
    }),
    tx.coach.findMany({
      where: { avatar: { in: uniqueUrls } },
      select: { avatar: true },
    }),
  ]);

  const stillUsed = new Set<string>();
  remainingMedia.forEach((m) => stillUsed.add(m.url));
  remainingCovers.forEach((g) => stillUsed.add(g.coverUrl));
  remainingLogos.forEach((o) => {
    if (o.logoUrl) stillUsed.add(o.logoUrl);
  });
  remainingPlayerAvatars.forEach((p) => {
    if (p.avatar) stillUsed.add(p.avatar);
  });
  remainingCoachAvatars.forEach((c) => {
    if (c.avatar) stillUsed.add(c.avatar);
  });

  return uniqueUrls.filter((url) => !stillUsed.has(url));
}

async function validateActiveRelations(
  tx: Prisma.TransactionClient,
  data: {
    categoryId: string;
    color: string | null;
    apparelType: string | null;
    relatedPlayerIds: string[];
  },
) {
  const [category, color, apparelType, players] = await Promise.all([
    tx.category.findFirst({
      where: { id: data.categoryId, deletedAt: null },
      select: { id: true },
    }),
    data.color
      ? tx.color.findFirst({
          where: { id: data.color, deletedAt: null },
          select: { id: true },
        })
      : Promise.resolve(null),
    data.apparelType
      ? tx.apparelType.findFirst({
          where: { id: data.apparelType, deletedAt: null },
          select: { id: true },
        })
      : Promise.resolve(null),
    data.relatedPlayerIds.length > 0
      ? tx.player.findMany({
          where: { id: { in: data.relatedPlayerIds }, deletedAt: null },
          select: { id: true, slug: true },
        })
      : Promise.resolve([]),
  ]);

  if (!category) {
    return {
      ok: false as const,
      field: "categoryId" as const,
      message: "Обрану категорію не знайдено або її видалено",
    };
  }
  if (data.color && !color) {
    return {
      ok: false as const,
      field: "color" as const,
      message: "Обраний колір не знайдено або його видалено",
    };
  }
  if (data.apparelType && !apparelType) {
    return {
      ok: false as const,
      field: "apparelType" as const,
      message: "Обраний тип одягу не знайдено або його видалено",
    };
  }
  if (players.length !== data.relatedPlayerIds.length) {
    return {
      ok: false as const,
      field: "relatedPlayerIds" as const,
      message: "Одного або кількох обраних гравців не знайдено чи видалено",
    };
  }

  return {
    ok: true as const,
    playerSlugs: players.map((p) => p.slug),
  };
}

function sanitizeProductDescriptions(descUk: string, descEn: string) {
  const cleanDescriptionUk = sanitizeRichText(descUk);
  const cleanDescriptionEn = sanitizeRichText(descEn);
  const errors: Record<string, string[]> = {};

  if (stripHtmlToText(cleanDescriptionUk).length < 10) {
    errors.description_uk = [
      "Опис українською має містити мінімум 10 символів",
    ];
  }
  if (stripHtmlToText(cleanDescriptionEn).length < 10) {
    errors.description_en = [
      "Опис англійською має містити мінімум 10 символів",
    ];
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false as const, errors };
  }
  return { ok: true as const, cleanDescriptionUk, cleanDescriptionEn };
}

export async function softDeleteProduct(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор товару" };
  }

  const validId = parsedId.data;

  try {
    const meta = await getProductRevalidationMeta(validId);

    const archived = await prisma.product.updateMany({
      where: { id: validId, deletedAt: null },
      data: { deletedAt: new Date() },
    });

    if (archived.count === 0) {
      return {
        success: false,
        message: "Товар не знайдено або він вже у кошику",
      };
    }

    revalidateProductPaths(meta?.slug, meta?.playerSlugs);
    return { success: true, message: "Товар переміщено в архів" };
  } catch (error) {
    console.error("[products] softDeleteProduct failed:", error);
    return { success: false, message: "Помилка архівації товару" };
  }
}

export async function restoreProduct(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор товару" };
  }

  const validId = parsedId.data;

  try {
    const restored = await prisma.product.updateMany({
      where: { id: validId, deletedAt: { not: null } },
      data: { deletedAt: null },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Товар не знайдено або він вже активний",
      };
    }

    const meta = await getProductRevalidationMeta(validId);
    revalidateProductPaths(meta?.slug, meta?.playerSlugs);
    return { success: true, message: "Товар успішно відновлено!" };
  } catch (error) {
    console.error("[products] restoreProduct failed:", error);
    return { success: false, message: "Помилка відновлення товару" };
  }
}

export async function hardDeleteProduct(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор товару" };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.product.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            deletedAt: true,
            media: { select: { id: true, url: true } },
            relatedPlayers: { select: { slug: true } },
          },
        });

        if (!existing || !existing.deletedAt) {
          return { status: "not_archived" as const };
        }

        const orderItemsCount = await tx.orderItem.count({
          where: { productId: validId },
        });

        if (orderItemsCount > 0) {
          return { status: "has_orders" as const, orderItemsCount };
        }

        const deleted = await tx.product.deleteMany({
          where: { id: validId, deletedAt: { not: null } },
        });

        if (deleted.count === 0) {
          return { status: "not_archived" as const };
        }

        const mediaIds = existing.media.map((m) => m.id);
        if (mediaIds.length > 0) {
          await tx.media.deleteMany({
            where: {
              id: { in: mediaIds },
              posts: { none: {} },
              galleries: { none: {} },
              players: { none: {} },
              coaches: { none: {} },
              products: { none: {} },
            },
          });
        }

        const orphanedUrls = await findOrphanedMediaUrls(
          tx,
          existing.media.map((m) => m.url),
        );

        return {
          status: "deleted" as const,
          slug: existing.slug,
          playerSlugs: existing.relatedPlayers.map((p) => p.slug),
          orphanedUrls,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_archived") {
      return {
        success: false,
        message: "Товар не знайдено або він не знаходиться в кошику",
      };
    }
    if (txResult.status === "has_orders") {
      return {
        success: false,
        message:
          "Не вдалося видалити товар. Він прив'язаний до існуючих замовлень.",
      };
    }

    await deleteUploadThingFilesByUrls(txResult.orphanedUrls);
    revalidateProductPaths(txResult.slug, txResult.playerSlugs);

    return {
      success: true,
      message: "Товар остаточно видалено з бази даних!",
    };
  } catch (error) {
    console.error("[products] hardDeleteProduct failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2003") {
        return {
          success: false,
          message:
            "Не вдалося видалити товар. Він прив'язаний до існуючих замовлень.",
        };
      }
      if (error.code === "P2034") {
        return {
          success: false,
          message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
        };
      }
    }
    return {
      success: false,
      message: "Сталася помилка при остаточному видаленні товару.",
    };
  }
}

export async function createProduct(
  boundData: BoundProductData,
  _prevState: ProductFormState | undefined,
  _formData: FormData,
): Promise<ProductFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const validatedFields = productSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів форми",
    };
  }

  const data = validatedFields.data;
  const sanitized = sanitizeProductDescriptions(
    data.description_uk,
    data.description_en,
  );
  if (!sanitized.ok) {
    return {
      success: false,
      errors: sanitized.errors,
      message: "Перевірте правильність заповнення полів форми",
    };
  }

  const slug = buildProductSlug(data.name_en);
  const finalSalePrice = data.isOnSale ? data.salePrice : null;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const relations = await validateActiveRelations(tx, data);
        if (!relations.ok) {
          return {
            status: "validation_error" as const,
            field: relations.field,
            message: relations.message,
          };
        }

        const baseMediaTime = Date.now();

        await tx.product.create({
          data: {
            slug,
            price: data.price,
            salePrice: finalSalePrice,
            isOnSale: data.isOnSale,
            isFeatured: data.isFeatured,
            isArchived: data.isArchived,
            demographic: data.demographic,
            colorId: data.color,
            categoryId: data.categoryId,
            apparelTypeId: data.apparelType,
            seasonYear: data.seasonYear,
            matchType: data.matchType,
            translations: {
              create: [
                {
                  language: "uk",
                  name: data.name_uk,
                  description: sanitized.cleanDescriptionUk,
                },
                {
                  language: "en",
                  name: data.name_en,
                  description: sanitized.cleanDescriptionEn,
                },
              ],
            },
            variants: {
              create: data.variants.map((variant, index) => ({
                size: variant.size,
                stock: variant.stock,
                sku: variant.sku,
                position: index,
              })),
            },
            media:
              data.mediaUrls.length > 0
                ? {
                    create: data.mediaUrls.map((url, idx) => ({
                      url,
                      type: "IMAGE",
                      createdAt: new Date(baseMediaTime + idx),
                    })),
                  }
                : undefined,
            relatedPlayers:
              data.relatedPlayerIds.length > 0
                ? { connect: data.relatedPlayerIds.map((pId) => ({ id: pId })) }
                : undefined,
          },
          select: { id: true },
        });

        return {
          status: "created" as const,
          playerSlugs: relations.playerSlugs,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "validation_error") {
      return {
        success: false,
        errors: { [txResult.field]: [txResult.message] },
        message: txResult.message,
      };
    }

    revalidateProductPaths(slug, txResult.playerSlugs);
    return {
      success: true,
      message: "Товар успішно додано до каталогу!",
    };
  } catch (error) {
    console.error("[products] createProduct failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        const targets = getUniqueTargets(error);
        if (targets.some((t) => t.includes("sku"))) {
          return {
            success: false,
            errors: {
              variants: [
                "Один із вказаних SKU вже використовується іншим товаром",
              ],
            },
            message: "Один із вказаних SKU вже використовується іншим товаром",
          };
        }
        return {
          success: false,
          message:
            "Конфлікт унікальності (слаг або варіант). Спробуйте ще раз.",
        };
      }
      if (error.code === "P2003") {
        return {
          success: false,
          message: "Один із пов'язаних записів не знайдено.",
        };
      }
      if (error.code === "P2034") {
        return {
          success: false,
          message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
        };
      }
    }
    return {
      success: false,
      message: "Сталася системна помилка при створенні товару",
    };
  }
}

export async function updateProduct(
  id: string,
  boundData: BoundProductData,
  _prevState: ProductFormState | undefined,
  _formData: FormData,
): Promise<ProductFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор товару" };
  }

  const validatedFields = productSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів форми",
    };
  }

  const validId = parsedId.data;
  const data = validatedFields.data;
  const sanitized = sanitizeProductDescriptions(
    data.description_uk,
    data.description_en,
  );
  if (!sanitized.ok) {
    return {
      success: false,
      errors: sanitized.errors,
      message: "Перевірте правильність заповнення полів форми",
    };
  }

  const finalSalePrice = data.isOnSale ? data.salePrice : null;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existingProduct = await tx.product.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            deletedAt: true,
            relatedPlayers: { select: { slug: true } },
            media: {
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              select: { id: true, url: true, createdAt: true },
            },
            variants: {
              select: { id: true, size: true, sku: true },
            },
          },
        });

        if (!existingProduct) {
          return { status: "not_found" as const };
        }
        if (existingProduct.deletedAt) {
          return { status: "archived" as const };
        }

        const relations = await validateActiveRelations(tx, data);
        if (!relations.ok) {
          return {
            status: "validation_error" as const,
            field: relations.field,
            message: relations.message,
          };
        }

        const matchedIds = new Set<string>();
        const existingByNormalizedSize = new Map<
          string,
          { id: string; size: string; sku: string | null }
        >();
        for (const existingVar of existingProduct.variants) {
          const norm = existingVar.size.toUpperCase().trim();
          if (!existingByNormalizedSize.has(norm)) {
            existingByNormalizedSize.set(norm, existingVar);
          }
        }

        const variantsToUpdate: Array<{
          existing: { id: string; size: string; sku: string | null };
          next: (typeof data.variants)[number];
          position: number;
        }> = [];
        const variantsToCreate: Array<{
          productId: string;
          size: string;
          stock: number;
          sku: string | null;
          position: number;
        }> = [];

        data.variants.forEach((variant, index) => {
          const match = existingByNormalizedSize.get(variant.size);
          if (match) {
            matchedIds.add(match.id);
            variantsToUpdate.push({
              existing: match,
              next: variant,
              position: index,
            });
          } else {
            variantsToCreate.push({
              productId: validId,
              size: variant.size,
              stock: variant.stock,
              sku: variant.sku,
              position: index,
            });
          }
        });

        const removedVariantIds = existingProduct.variants
          .filter((v) => !matchedIds.has(v.id))
          .map((v) => v.id);

        if (removedVariantIds.length > 0) {
          const usedInOrders = await tx.orderItem.count({
            where: { variantId: { in: removedVariantIds } },
          });
          if (usedInOrders > 0) {
            return {
              status: "validation_error" as const,
              field: "variants" as const,
              message:
                "Неможливо видалити розмір, який уже використовувався в замовленнях. Встановіть для нього залишок 0.",
            };
          }
          await tx.productVariant.deleteMany({
            where: { id: { in: removedVariantIds } },
          });
        }

        const skuChangedIds = variantsToUpdate
          .filter(
            (u) => u.existing.sku !== null && u.existing.sku !== u.next.sku,
          )
          .map((u) => u.existing.id);

        if (skuChangedIds.length > 0) {
          await tx.productVariant.updateMany({
            where: { id: { in: skuChangedIds } },
            data: { sku: null },
          });
        }

        for (const item of variantsToUpdate) {
          await tx.productVariant.update({
            where: { id: item.existing.id },
            data: {
              size: item.next.size,
              stock: item.next.stock,
              sku: item.next.sku,
              position: item.position,
            },
            select: { id: true },
          });
        }

        if (variantsToCreate.length > 0) {
          await tx.productVariant.createMany({ data: variantsToCreate });
        }

        const existingUrls = existingProduct.media.map((m) => m.url);
        const nextUrls = data.mediaUrls;
        const nextUrlSet = new Set(nextUrls);
        const existingUrlSet = new Set(existingUrls);

        const isMediaUnchanged =
          existingUrls.length === nextUrls.length &&
          existingUrls.every((url, idx) => url === nextUrls[idx]);

        let mediaMutation:
          | Prisma.MediaUpdateManyWithoutProductsNestedInput
          | undefined;
        let mediaIdsToPrune: string[] = [];

        if (!isMediaUnchanged) {
          const keptExisting = existingProduct.media.filter((m) =>
            nextUrlSet.has(m.url),
          );
          const keptNext = nextUrls.filter((u) => existingUrlSet.has(u));
          const orderPreserved =
            keptExisting.length === keptNext.length &&
            keptExisting.every((m, idx) => m.url === keptNext[idx]);
          const onlyAppendedAtEnd = nextUrls
            .slice(0, keptNext.length)
            .every((u) => existingUrlSet.has(u));

          const lastExistingTime =
            existingProduct.media.at(-1)?.createdAt.getTime() ?? 0;
          const baseMediaTime = Math.max(Date.now(), lastExistingTime + 1);

          if (orderPreserved && onlyAppendedAtEnd) {
            const removedIds = existingProduct.media
              .filter((m) => !nextUrlSet.has(m.url))
              .map((m) => m.id);
            const addedUrls = nextUrls.filter((u) => !existingUrlSet.has(u));

            mediaIdsToPrune = removedIds;
            mediaMutation = {
              ...(removedIds.length > 0
                ? { disconnect: removedIds.map((mId) => ({ id: mId })) }
                : {}),
              ...(addedUrls.length > 0
                ? {
                    create: addedUrls.map((url, idx) => ({
                      url,
                      type: "IMAGE",
                      createdAt: new Date(baseMediaTime + idx),
                    })),
                  }
                : {}),
            };
          } else {
            const allExistingIds = existingProduct.media.map((m) => m.id);
            mediaIdsToPrune = allExistingIds;
            mediaMutation = {
              ...(allExistingIds.length > 0
                ? { disconnect: allExistingIds.map((mId) => ({ id: mId })) }
                : {}),
              ...(nextUrls.length > 0
                ? {
                    create: nextUrls.map((url, idx) => ({
                      url,
                      type: "IMAGE",
                      createdAt: new Date(baseMediaTime + idx),
                    })),
                  }
                : {}),
            };
          }
        }

        await tx.product.update({
          where: { id: validId },
          data: {
            price: data.price,
            salePrice: finalSalePrice,
            isOnSale: data.isOnSale,
            isFeatured: data.isFeatured,
            isArchived: data.isArchived,
            demographic: data.demographic,
            colorId: data.color,
            categoryId: data.categoryId,
            apparelTypeId: data.apparelType,
            seasonYear: data.seasonYear,
            matchType: data.matchType,
            relatedPlayers: {
              set: data.relatedPlayerIds.map((pId) => ({ id: pId })),
            },
            translations: {
              upsert: [
                {
                  where: {
                    productId_language: { productId: validId, language: "uk" },
                  },
                  update: {
                    name: data.name_uk,
                    description: sanitized.cleanDescriptionUk,
                  },
                  create: {
                    language: "uk",
                    name: data.name_uk,
                    description: sanitized.cleanDescriptionUk,
                  },
                },
                {
                  where: {
                    productId_language: { productId: validId, language: "en" },
                  },
                  update: {
                    name: data.name_en,
                    description: sanitized.cleanDescriptionEn,
                  },
                  create: {
                    language: "en",
                    name: data.name_en,
                    description: sanitized.cleanDescriptionEn,
                  },
                },
              ],
            },
            ...(mediaMutation ? { media: mediaMutation } : {}),
          },
          select: { id: true },
        });

        if (mediaIdsToPrune.length > 0) {
          await tx.media.deleteMany({
            where: {
              id: { in: mediaIdsToPrune },
              posts: { none: {} },
              galleries: { none: {} },
              players: { none: {} },
              coaches: { none: {} },
              products: { none: {} },
            },
          });
        }

        const removedUrls = existingUrls.filter((url) => !nextUrlSet.has(url));
        const orphanedUrls = await findOrphanedMediaUrls(tx, removedUrls);

        return {
          status: "updated" as const,
          slug: existingProduct.slug,
          playerSlugs: [
            ...existingProduct.relatedPlayers.map((p) => p.slug),
            ...relations.playerSlugs,
          ],
          orphanedUrls,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5000,
        timeout: 15000,
      },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Товар не знайдено в базі даних" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message:
          "Неможливо редагувати архівний товар. Спочатку відновіть його.",
      };
    }
    if (txResult.status === "validation_error") {
      return {
        success: false,
        errors: { [txResult.field]: [txResult.message] },
        message: txResult.message,
      };
    }

    await deleteUploadThingFilesByUrls(txResult.orphanedUrls);
    revalidateProductPaths(txResult.slug, txResult.playerSlugs);

    return {
      success: true,
      message: "Товар успішно оновлено!",
    };
  } catch (error) {
    console.error("[products] updateProduct failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        const targets = getUniqueTargets(error);
        if (targets.some((t) => t.includes("sku"))) {
          return {
            success: false,
            errors: {
              variants: [
                "Один із вказаних SKU вже використовується іншим товаром",
              ],
            },
            message: "Один із вказаних SKU вже використовується іншим товаром",
          };
        }
        return {
          success: false,
          message: "Конфлікт унікальності (розмір або SKU). Спробуйте ще раз.",
        };
      }
      if (error.code === "P2003") {
        return {
          success: false,
          message: "Один із пов'язаних записів не знайдено.",
        };
      }
      if (error.code === "P2025") {
        return { success: false, message: "Товар не знайдено в базі даних" };
      }
      if (error.code === "P2034") {
        return {
          success: false,
          message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
        };
      }
    }
    return {
      success: false,
      message: "Сталася системна помилка при оновленні товару",
    };
  }
}
