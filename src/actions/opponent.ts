"use server";

import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { auth } from "@/auth";
import { revalidatePath } from "next/cache";
import { LOCALES, MAX_SLUG_BASE_LENGTH } from "@/lib/constants";
import slugify from "slugify";
import { entityIdSchema, opponentSchema } from "@/lib/schemas";
import { Prisma } from "../../generated/prisma";
import { deleteUploadThingFilesByUrls, extractUploadThingFileKey } from "@/lib/uploadthing-server";
import { getVerifiedAdmin } from "@/lib/dal";

export type BoundOpponentData = z.input<typeof opponentSchema>;

export type OpponentFormState = {
  errors?: {
    name_uk?: string[];
    name_en?: string[];
    sofascoreId?: string[];
    logoUrl?: string[];
  };
  message?: string | null;
  success?: boolean;
};

function revalidateOpponentPaths() {
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin/tournaments/opponents`);
    revalidatePath(`/${locale}/admin/tournaments/opponents/archive`);
    revalidatePath(`/${locale}/admin/tournaments/matches`);
    revalidatePath(`/${locale}/matches`, "layout");
    revalidatePath(`/${locale}`);
  });
}

function buildOpponentSlug(nameEn: string): string {
  return slugify(nameEn, { lower: true, strict: true, trim: true })
    .slice(0, MAX_SLUG_BASE_LENGTH)
    .replace(/-+$/, "");
}

function getUniqueConstraintField(
  error: Prisma.PrismaClientKnownRequestError,
): "sofascoreId" | "slug" | null {
  const target = error.meta?.target;
  const fields = Array.isArray(target)
    ? target.map(String)
    : typeof target === "string"
      ? [target]
      : [];

  if (fields.some((f) => f.includes("sofascoreId"))) return "sofascoreId";
  if (fields.some((f) => f.includes("slug"))) return "slug";
  return null;
}

async function isUploadThingLogoOrphaned(
  tx: Prisma.TransactionClient,
  logoUrl: string | null | undefined,
): Promise<boolean> {
  if (!logoUrl || !extractUploadThingFileKey(logoUrl)) {
    return false;
  }

  const [opponentRef, mediaRef, galleryRef] = await Promise.all([
    tx.opponent.findFirst({
      where: { logoUrl },
      select: { id: true },
    }),
    tx.media.findFirst({
      where: { url: logoUrl },
      select: { id: true },
    }),
    tx.gallery.findFirst({
      where: { coverUrl: logoUrl },
      select: { id: true },
    }),
  ]);

  return !opponentRef && !mediaRef && !galleryRef;
}

export async function createOpponent(
  boundData: BoundOpponentData,
  _prevState: OpponentFormState | undefined,
  _formData: FormData,
): Promise<OpponentFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const validatedFields = opponentSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const data = validatedFields.data;
  const slug = buildOpponentSlug(data.name_en);
  if (!slug) {
    return {
      success: false,
      errors: {
        name_en: ["Англійська назва має містити літери або цифри для слага"],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const orConditions: Prisma.OpponentWhereInput[] = [{ slug }];
        if (data.sofascoreId !== null) {
          orConditions.push({ sofascoreId: data.sofascoreId });
        }

        const existing = await tx.opponent.findFirst({
          where: { OR: orConditions },
          select: { slug: true, sofascoreId: true },
        });

        if (existing) {
          if (
            data.sofascoreId !== null &&
            existing.sofascoreId === data.sofascoreId
          ) {
            return {
              status: "conflict" as const,
              field: "sofascoreId" as const,
              message: `Суперник з SofaScore ID ${data.sofascoreId} вже існує (можливо, в архіві).`,
            };
          }
          return {
            status: "conflict" as const,
            field: "name_en" as const,
            message: `Суперник із такою назвою або слагом (${slug}) вже існує (можливо, в архіві).`,
          };
        }

        await tx.opponent.create({
          data: {
            slug,
            sofascoreId: data.sofascoreId,
            logoUrl: data.logoUrl,
            translations: {
              create: [
                { language: "uk", name: data.name_uk },
                { language: "en", name: data.name_en },
              ],
            },
          },
          select: { id: true },
        });

        return { status: "created" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "conflict") {
      return {
        success: false,
        errors: { [txResult.field]: [txResult.message] },
        message: txResult.message,
      };
    }

    revalidateOpponentPaths();
    return { success: true, message: "Суперника успішно створено!" };
  } catch (error) {
    console.error("[opponents] createOpponent failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        const field = getUniqueConstraintField(error);
        if (field === "sofascoreId") {
          const message = `Суперник з SofaScore ID ${data.sofascoreId} вже існує (можливо, в архіві).`;
          return {
            success: false,
            errors: { sofascoreId: [message] },
            message,
          };
        }
        const message = `Суперник із такою назвою або слагом (${slug}) вже існує.`;
        return { success: false, errors: { name_en: [message] }, message };
      }
      if (error.code === "P2034") {
        return {
          success: false,
          message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
        };
      }
    }
    return { success: false, message: "Помилка при створенні суперника" };
  }
}

export async function updateOpponent(
  opponentId: string,
  boundData: BoundOpponentData,
  _prevState: OpponentFormState | undefined,
  _formData: FormData,
): Promise<OpponentFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(opponentId);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор суперника" };
  }

  const validatedFields = opponentSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const validId = parsedId.data;
  const data = validatedFields.data;
  const newSlug = buildOpponentSlug(data.name_en);
  if (!newSlug) {
    return {
      success: false,
      errors: {
        name_en: ["Англійська назва має містити літери або цифри для слага"],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.opponent.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            sofascoreId: true,
            logoUrl: true,
            deletedAt: true,
          },
        });

        if (!existing) {
          return { status: "not_found" as const };
        }
        if (existing.deletedAt) {
          return { status: "archived" as const };
        }

        if (existing.slug !== newSlug) {
          const conflict = await tx.opponent.findUnique({
            where: { slug: newSlug },
            select: { id: true },
          });
          if (conflict) {
            return {
              status: "conflict" as const,
              field: "name_en" as const,
              message: "Суперник з такою англійською назвою вже існує.",
            };
          }
        }

        if (
          data.sofascoreId !== null &&
          data.sofascoreId !== existing.sofascoreId
        ) {
          const conflictId = await tx.opponent.findUnique({
            where: { sofascoreId: data.sofascoreId },
            select: { id: true },
          });
          if (conflictId) {
            return {
              status: "conflict" as const,
              field: "sofascoreId" as const,
              message: `SofaScore ID ${data.sofascoreId} вже використовується іншим суперником (перевірте архів).`,
            };
          }
        }

        await tx.opponent.update({
          where: { id: validId },
          data: {
            slug: newSlug,
            sofascoreId: data.sofascoreId,
            logoUrl: data.logoUrl,
            translations: {
              upsert: [
                {
                  where: {
                    opponentId_language: {
                      opponentId: validId,
                      language: "uk",
                    },
                  },
                  update: { name: data.name_uk },
                  create: { language: "uk", name: data.name_uk },
                },
                {
                  where: {
                    opponentId_language: {
                      opponentId: validId,
                      language: "en",
                    },
                  },
                  update: { name: data.name_en },
                  create: { language: "en", name: data.name_en },
                },
              ],
            },
          },
          select: { id: true },
        });

        let orphanedLogoUrl: string | null = null;
        if (existing.logoUrl && existing.logoUrl !== data.logoUrl) {
          const orphaned = await isUploadThingLogoOrphaned(
            tx,
            existing.logoUrl,
          );
          if (orphaned) {
            orphanedLogoUrl = existing.logoUrl;
          }
        }

        return { status: "updated" as const, orphanedLogoUrl };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Суперника не знайдено" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message: "Неможливо редагувати архівного суперника. Спочатку відновіть його.",
      };
    }
    if (txResult.status === "conflict") {
      return {
        success: false,
        errors: { [txResult.field]: [txResult.message] },
        message: txResult.message,
      };
    }

    if (txResult.orphanedLogoUrl) {
      await deleteUploadThingFilesByUrls([txResult.orphanedLogoUrl]);
    }

    revalidateOpponentPaths();
    return { success: true, message: "Дані суперника успішно оновлено!" };
  } catch (error) {
    console.error("[opponents] updateOpponent failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        const field = getUniqueConstraintField(error);
        if (field === "sofascoreId") {
          const message = `SofaScore ID ${data.sofascoreId} вже використовується іншим суперником (перевірте архів).`;
          return {
            success: false,
            errors: { sofascoreId: [message] },
            message,
          };
        }
        const message = "Суперник з такою англійською назвою вже існує.";
        return { success: false, errors: { name_en: [message] }, message };
      }
      if (error.code === "P2025") {
        return { success: false, message: "Суперника не знайдено" };
      }
      if (error.code === "P2034") {
        return {
          success: false,
          message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
        };
      }
    }
    return { success: false, message: "Помилка при оновленні суперника" };
  }
}

export async function softDeleteOpponent(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор суперника" };
  }

  try {
    const archived = await prisma.opponent.updateMany({
      where: { id: parsedId.data, deletedAt: null },
      data: { deletedAt: new Date() },
    });

    if (archived.count === 0) {
      return {
        success: false,
        message: "Суперника не знайдено або він вже у кошику",
      };
    }

    revalidateOpponentPaths();
    return { success: true, message: "Суперника переміщено в кошик" };
  } catch (error) {
    console.error("[opponents] softDeleteOpponent failed:", error);
    return { success: false, message: "Помилка архівації суперника" };
  }
}

export async function restoreOpponent(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор суперника" };
  }

  try {
    const restored = await prisma.opponent.updateMany({
      where: { id: parsedId.data, deletedAt: { not: null } },
      data: { deletedAt: null },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Суперника не знайдено або він вже активний",
      };
    }

    revalidateOpponentPaths();
    return { success: true, message: "Суперника успішно відновлено!" };
  } catch (error) {
    console.error("[opponents] restoreOpponent failed:", error);
    return { success: false, message: "Помилка відновлення суперника" };
  }
}

export async function hardDeleteOpponent(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор суперника" };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.opponent.findUnique({
          where: { id: validId },
          select: { logoUrl: true, deletedAt: true },
        });

        if (!existing || !existing.deletedAt) {
          return { status: "not_archived" as const };
        }

        const matchesCount = await tx.match.count({
          where: { opponentId: validId },
        });

        if (matchesCount > 0) {
          return { status: "has_matches" as const, matchesCount };
        }

        const deleted = await tx.opponent.deleteMany({
          where: { id: validId, deletedAt: { not: null } },
        });

        if (deleted.count === 0) {
          return { status: "not_archived" as const };
        }

        const orphanedLogoUrl =
          existing.logoUrl &&
          (await isUploadThingLogoOrphaned(tx, existing.logoUrl))
            ? existing.logoUrl
            : null;

        return { status: "deleted" as const, orphanedLogoUrl };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_archived") {
      return {
        success: false,
        message: "Суперника не знайдено або він не знаходиться в кошику",
      };
    }
    if (txResult.status === "has_matches") {
      return {
        success: false,
        message: `Неможливо видалити суперника: до нього прив'язано ${txResult.matchesCount} матч(ів). Спочатку видаліть або відредагуйте ці матчі.`,
      };
    }

    if (txResult.orphanedLogoUrl) {
      await deleteUploadThingFilesByUrls([txResult.orphanedLogoUrl]);
    }

    revalidateOpponentPaths();
    return {
      success: true,
      message: "Суперника остаточно видалено з бази даних!",
    };
  } catch (error) {
    console.error("[opponents] hardDeleteOpponent failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2003") {
        return {
          success: false,
          message:
            "Неможливо остаточно видалити суперника: до нього прив'язані матчі.",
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
      message: "Невідома помилка при остаточному видаленні.",
    };
  }
}