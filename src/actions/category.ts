"use server";

import { z } from "zod";
import { revalidatePath, updateTag } from "next/cache";
import slugify from "slugify";
import { prisma } from "@/lib/prisma";
import { getVerifiedAdmin } from "@/lib/dal";
import { LOCALES } from "@/lib/constants";
import { categorySchema, entityIdSchema } from "@/lib/schemas";
import { SHOP_ANALYTICS_CACHE_TAG } from "@/lib/analytics/shop-analytics";
import { Prisma } from "../../generated/prisma";

export type CategoryFormState = {
  errors?: {
    name_uk?: string[];
    name_en?: string[];
  };
  message?: string | null;
  success?: boolean;
};

export type BoundCategoryData = z.input<typeof categorySchema>;

function revalidateCategoryPaths() {
  updateTag(SHOP_ANALYTICS_CACHE_TAG);
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin/shop/categories`);
    revalidatePath(`/${locale}/admin/shop/products`);
    revalidatePath(`/${locale}/shop`, "layout");
  });
}

function toCategorySlug(nameEn: string): string {
  return slugify(nameEn, { lower: true, strict: true });
}

export async function createCategory(
  boundData: BoundCategoryData,
  _prevState: CategoryFormState | undefined,
  _formData: FormData,
): Promise<CategoryFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const validatedFields = categorySchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const data = validatedFields.data;
  const slug = toCategorySlug(data.name_en);
  if (!slug) {
    return {
      success: false,
      errors: {
        name_en: ["Англійська назва має містити латинські літери або цифри"],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  try {
    const existing = await prisma.category.findUnique({
      where: { slug },
      select: { id: true, deletedAt: true },
    });

    if (existing) {
      return {
        success: false,
        message: existing.deletedAt
          ? `Категорія зі слагом "${slug}" уже існує в архіві. Відновіть її або оберіть іншу назву.`
          : `Категорія із назвою "${data.name_en}" (або схожим слагом) вже існує.`,
      };
    }

    await prisma.category.create({
      data: {
        slug,
        translations: {
          create: [
            { language: "uk", name: data.name_uk },
            { language: "en", name: data.name_en },
          ],
        },
      },
      select: { id: true },
    });

    revalidateCategoryPaths();
    return { success: true, message: "Категорію успішно створено!" };
  } catch (error) {
    console.error("[categories] createCategory failed:", error);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return {
        success: false,
        message: `Категорія із назвою "${data.name_en}" (або схожим слагом) вже існує.`,
      };
    }
    return { success: false, message: "Помилка при створенні категорії" };
  }
}

export async function updateCategory(
  id: string,
  boundData: BoundCategoryData,
  _prevState: CategoryFormState | undefined,
  _formData: FormData,
): Promise<CategoryFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор категорії" };
  }

  const validatedFields = categorySchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const validId = parsedId.data;
  const data = validatedFields.data;
  const newSlug = toCategorySlug(data.name_en);
  if (!newSlug) {
    return {
      success: false,
      errors: {
        name_en: ["Англійська назва має містити латинські літери або цифри"],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.category.findUnique({
          where: { id: validId },
          select: { id: true, slug: true, deletedAt: true },
        });

        if (!existing) {
          return { status: "not_found" as const };
        }
        if (existing.deletedAt) {
          return { status: "archived" as const };
        }

        if (existing.slug !== newSlug) {
          const conflict = await tx.category.findUnique({
            where: { slug: newSlug },
            select: { id: true },
          });
          if (conflict) {
            return { status: "slug_conflict" as const };
          }
        }

        await tx.category.update({
          where: { id: validId },
          data: {
            slug: newSlug,
            translations: {
              upsert: [
                {
                  where: {
                    categoryId_language: { categoryId: validId, language: "uk" },
                  },
                  update: { name: data.name_uk },
                  create: { language: "uk", name: data.name_uk },
                },
                {
                  where: {
                    categoryId_language: { categoryId: validId, language: "en" },
                  },
                  update: { name: data.name_en },
                  create: { language: "en", name: data.name_en },
                },
              ],
            },
          },
          select: { id: true },
        });

        return { status: "updated" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Категорію не знайдено" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message: "Неможливо редагувати архівну категорію. Спочатку відновіть її.",
      };
    }
    if (txResult.status === "slug_conflict") {
      return {
        success: false,
        message: "Категорія з такою англійською назвою вже існує.",
      };
    }

    revalidateCategoryPaths();
    return { success: true, message: "Категорію успішно оновлено!" };
  } catch (error) {
    console.error("[categories] updateCategory failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        return {
          success: false,
          message: "Категорія з такою англійською назвою вже існує.",
        };
      }
      if (error.code === "P2034") {
        return {
          success: false,
          message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
        };
      }
    }
    return { success: false, message: "Помилка при оновленні категорії" };
  }
}

export async function softDeleteCategory(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор категорії" };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const category = await tx.category.findUnique({
          where: { id: validId },
          select: { id: true, deletedAt: true },
        });

        if (!category) {
          return { status: "not_found" as const };
        }
        if (category.deletedAt) {
          return { status: "already_archived" as const };
        }

        const activeProductsCount = await tx.product.count({
          where: { categoryId: validId, deletedAt: null },
        });

        if (activeProductsCount > 0) {
          return { status: "in_use" as const, count: activeProductsCount };
        }

        await tx.category.update({
          where: { id: validId },
          data: { deletedAt: new Date() },
          select: { id: true },
        });

        return { status: "archived" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Категорію не знайдено" };
    }
    if (txResult.status === "already_archived") {
      return { success: false, message: "Категорія вже знаходиться в архіві" };
    }
    if (txResult.status === "in_use") {
      return {
        success: false,
        message: `Неможливо архівувати: до цієї категорії прив'язано ${txResult.count} активних товар(ів). Спочатку видаліть або перенесіть їх.`,
      };
    }

    revalidateCategoryPaths();
    return { success: true, message: "Категорію переміщено в архів" };
  } catch (error) {
    console.error("[categories] softDeleteCategory failed:", error);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2034"
    ) {
      return {
        success: false,
        message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
      };
    }
    return { success: false, message: "Помилка архівації" };
  }
}

export async function restoreCategory(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор категорії" };
  }

  try {
    const restored = await prisma.category.updateMany({
      where: { id: parsedId.data, deletedAt: { not: null } },
      data: { deletedAt: null },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Категорію не знайдено або вона вже активна",
      };
    }

    revalidateCategoryPaths();
    return { success: true, message: "Категорію успішно відновлено!" };
  } catch (error) {
    console.error("[categories] restoreCategory failed:", error);
    return { success: false, message: "Помилка відновлення" };
  }
}

export async function hardDeleteCategory(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор категорії" };
  }

  try {
    const deleted = await prisma.category.deleteMany({
      where: { id: parsedId.data, deletedAt: { not: null } },
    });

    if (deleted.count === 0) {
      return {
        success: false,
        message: "Категорію не знайдено або вона не знаходиться в архіві",
      };
    }

    revalidateCategoryPaths();
    return {
      success: true,
      message: "Категорію остаточно видалено з бази даних!",
    };
  } catch (error) {
    console.error("[categories] hardDeleteCategory failed:", error);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2003"
    ) {
      return {
        success: false,
        message:
          "Неможливо остаточно видалити категорію: до неї все ще прив'язані товари (зокрема архівні).",
      };
    }
    return {
      success: false,
      message: "Помилка при остаточному видаленні категорії",
    };
  }
}