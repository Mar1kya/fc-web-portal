"use server";

import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { LOCALES } from "@/lib/constants";
import { colorSchema, apparelTypeSchema, entityIdSchema } from "@/lib/schemas";
import slugify from "slugify";
import { getVerifiedAdmin } from "@/lib/dal";
import { Prisma } from "../../generated/prisma";
import { randomBytes } from "node:crypto";

type AttributeActionState = {
  success: boolean;
  message: string;
  errors?: Record<string, string[]>;
  item?: { id: string };
};

function revalidateAttributePaths() {
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin/shop/attributes`);
    revalidatePath(`/${locale}/admin/shop/products`);
    revalidatePath(`/${locale}/shop`, "layout");
  });
}

function buildAttributeSlug(rawName: string, fallbackPrefix: string): string {
  const base = slugify(rawName, { lower: true, strict: true }).slice(0, 64);
  const suffix = randomBytes(4).toString("hex");
  return `${base || fallbackPrefix}-${suffix}`;
}

export async function createColor(
  data: unknown,
): Promise<AttributeActionState> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsed = colorSchema.safeParse(data);
  if (!parsed.success) {
    return {
      success: false,
      message: "Перевірте введені дані",
      errors: parsed.error.flatten().fieldErrors,
    };
  }

  try {
    const slug = buildAttributeSlug(parsed.data.name_en, "color");
    const color = await prisma.color.create({
      data: {
        slug,
        hexCode: parsed.data.hexCode,
        translations: {
          create: [
            { language: "uk", name: parsed.data.name_uk },
            { language: "en", name: parsed.data.name_en },
          ],
        },
      },
      select: { id: true },
    });

    revalidateAttributePaths();
    return { success: true, message: "Колір додано", item: { id: color.id } };
  } catch (error) {
    console.error("[attributes] createColor failed:", error);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return { success: false, message: "Такий колір уже існує" };
    }
    return { success: false, message: "Помилка створення кольору" };
  }
}

export async function deleteColor(id: string): Promise<AttributeActionState> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор кольору" };
  }

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const productsCount = await tx.product.count({
          where: { colorId: parsedId.data },
        });
        if (productsCount > 0) {
          return { status: "in_use" as const, productsCount };
        }

        const deleted = await tx.color.deleteMany({
          where: { id: parsedId.data },
        });
        if (deleted.count === 0) {
          return { status: "not_found" as const };
        }

        return { status: "deleted" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "in_use") {
      return {
        success: false,
        message: `Колір використовується у ${txResult.productsCount} товар(ах). Спочатку зніміть прив'язку.`,
      };
    }

    if (txResult.status === "not_found") {
      return { success: false, message: "Колір не знайдено" };
    }

    revalidateAttributePaths();
    return { success: true, message: "Колір видалено" };
  } catch (error) {
    console.error("[attributes] deleteColor failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2003") {
        return {
          success: false,
          message: "Колір використовується у товарах і не може бути видалений",
        };
      }
      if (error.code === "P2034") {
        return {
          success: false,
          message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
        };
      }
    }
    return { success: false, message: "Помилка видалення кольору" };
  }
}

export async function createApparelType(
  data: unknown,
): Promise<AttributeActionState> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsed = apparelTypeSchema.safeParse(data);
  if (!parsed.success) {
    return {
      success: false,
      message: "Перевірте введені дані",
      errors: parsed.error.flatten().fieldErrors,
    };
  }

  try {
    const slug = buildAttributeSlug(parsed.data.name_en, "apparel-type");
    const apparelType = await prisma.apparelType.create({
      data: {
        slug,
        translations: {
          create: [
            { language: "uk", name: parsed.data.name_uk },
            { language: "en", name: parsed.data.name_en },
          ],
        },
      },
      select: { id: true },
    });

    revalidateAttributePaths();
    return {
      success: true,
      message: "Тип одягу додано",
      item: { id: apparelType.id },
    };
  } catch (error) {
    console.error("[attributes] createApparelType failed:", error);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return { success: false, message: "Такий тип одягу вже існує" };
    }
    return { success: false, message: "Помилка створення типу одягу" };
  }
}

export async function deleteApparelType(
  id: string,
): Promise<AttributeActionState> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return {
      success: false,
      message: "Некоректний ідентифікатор типу одягу",
    };
  }

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const productsCount = await tx.product.count({
          where: { apparelTypeId: parsedId.data },
        });
        if (productsCount > 0) {
          return { status: "in_use" as const, productsCount };
        }

        const deleted = await tx.apparelType.deleteMany({
          where: { id: parsedId.data },
        });
        if (deleted.count === 0) {
          return { status: "not_found" as const };
        }

        return { status: "deleted" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "in_use") {
      return {
        success: false,
        message: `Тип одягу використовується у ${txResult.productsCount} товар(ах). Спочатку зніміть прив'язку.`,
      };
    }

    if (txResult.status === "not_found") {
      return { success: false, message: "Тип одягу не знайдено" };
    }

    revalidateAttributePaths();
    return { success: true, message: "Тип одягу видалено" };
  } catch (error) {
    console.error("[attributes] deleteApparelType failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2003") {
        return {
          success: false,
          message:
            "Тип одягу використовується у товарах і не може бути видалений",
        };
      }
      if (error.code === "P2034") {
        return {
          success: false,
          message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
        };
      }
    }
    return { success: false, message: "Помилка видалення типу одягу" };
  }
}
