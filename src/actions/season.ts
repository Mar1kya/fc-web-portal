"use server";

import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { LOCALES } from "@/lib/constants";
import { entityIdSchema, seasonSchema } from "@/lib/schemas";
import slugify from "slugify";
import { Prisma } from "../../generated/prisma";
import { getVerifiedAdmin } from "@/lib/dal";

export type BoundSeasonData = z.input<typeof seasonSchema>;

export type SeasonFormState = {
  errors?: {
    name?: string[];
    sofascoreId?: string[];
    startDate?: string[];
    endDate?: string[];
  };
  message?: string | null;
  success?: boolean;
};

function revalidateSeasonPaths() {
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}`);
    revalidatePath(`/${locale}/admin`);
    revalidatePath(`/${locale}/admin/tournaments/seasons`);
    revalidatePath(`/${locale}/matches`, "layout");
    revalidatePath(`/${locale}/news`);
    revalidatePath(`/${locale}/standings`, "layout");
  });
}

function buildSeasonSlug(name: string): string {
  return slugify(name.replace(/\//g, "-"), {
    lower: true,
    strict: true,
    trim: true,
  }).replace(/-+$/g, "");
}

function isUniqueConstraintError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return error.code === "P2002";
  }
  if (error instanceof Error) {
    if (
      error.name === "DriverAdapterError" &&
      error.message.includes("UniqueConstraintViolation")
    ) {
      return true;
    }
    const cause = "cause" in error ? error.cause : undefined;
    if (typeof cause === "object" && cause !== null) {
      if ("originalCode" in cause && cause.originalCode === "23505")
        return true;
      if ("kind" in cause && cause.kind === "UniqueConstraintViolation") {
        return true;
      }
    }
  }
  return false;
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
      if ("originalCode" in cause && cause.originalCode === "40001")
        return true;
      if ("kind" in cause && cause.kind === "TransactionWriteConflict") {
        return true;
      }
    }
  }
  return false;
}

export async function createSeason(
  boundData: BoundSeasonData,
  _prevState: SeasonFormState | undefined,
  _formData: FormData,
): Promise<SeasonFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const validatedFields = seasonSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const data = validatedFields.data;
  const slug = buildSeasonSlug(data.name);

  if (!slug) {
    return {
      success: false,
      errors: {
        name: ["Назва повинна містити літери або цифри для формування слага"],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const orConditions: Prisma.SeasonWhereInput[] = [
          { slug },
          { name: { equals: data.name, mode: "insensitive" } },
        ];

        if (data.sofascoreId != null) {
          orConditions.push({ sofascoreId: data.sofascoreId });
        }

        const existing = await tx.season.findFirst({
          where: { OR: orConditions },
          select: { id: true, sofascoreId: true },
        });

        if (existing) {
          if (
            data.sofascoreId != null &&
            existing.sofascoreId === data.sofascoreId
          ) {
            return { status: "conflict_sofascore" as const };
          }
          return { status: "conflict_name" as const };
        }

        if (data.isActive) {
          await tx.season.updateMany({
            where: { isActive: true },
            data: { isActive: false },
          });
        }

        await tx.season.create({
          data: {
            slug,
            name: data.name,
            sofascoreId: data.sofascoreId,
            startDate: data.startDate,
            endDate: data.endDate,
            isActive: data.isActive,
          },
          select: { id: true },
        });

        return { status: "created" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "conflict_sofascore") {
      const msg = `Сезон з SofaScore ID ${data.sofascoreId} вже існує (можливо, в архіві).`;
      return {
        success: false,
        errors: { sofascoreId: [msg] },
        message: msg,
      };
    }

    if (txResult.status === "conflict_name") {
      const msg = `Сезон з такою назвою або слагом (${slug}) вже існує (перевірте архів).`;
      return {
        success: false,
        errors: { name: [msg] },
        message: msg,
      };
    }

    revalidateSeasonPaths();
    return { success: true, message: "Сезон успішно створено!" };
  } catch (error) {
    console.error("[seasons] createSeason failed:", error);
    if (isUniqueConstraintError(error)) {
      return {
        success: false,
        message:
          "Сезон із такою назвою, слагом або SofaScore ID вже існує (перевірте архів).",
      };
    }
    if (isTransactionConflictError(error)) {
      return {
        success: false,
        message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
      };
    }
    return { success: false, message: "Помилка при створенні сезону" };
  }
}

export async function updateSeason(
  seasonId: string,
  boundData: BoundSeasonData,
  _prevState: SeasonFormState | undefined,
  _formData: FormData,
): Promise<SeasonFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(seasonId);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор сезону" };
  }

  const validatedFields = seasonSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const validId = parsedId.data;
  const data = validatedFields.data;
  const newSlug = buildSeasonSlug(data.name);

  if (!newSlug) {
    return {
      success: false,
      errors: {
        name: ["Назва повинна містити літери або цифри для формування слага"],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.season.findUnique({
          where: { id: validId },
          select: {
            id: true,
            isActive: true,
            deletedAt: true,
          },
        });

        if (!existing) {
          return { status: "not_found" as const };
        }
        if (existing.deletedAt) {
          return { status: "archived" as const };
        }
        if (existing.isActive && !data.isActive) {
          return { status: "cannot_deactivate_active" as const };
        }

        const orConditions: Prisma.SeasonWhereInput[] = [
          { slug: newSlug },
          { name: { equals: data.name, mode: "insensitive" } },
        ];
        if (data.sofascoreId != null) {
          orConditions.push({ sofascoreId: data.sofascoreId });
        }

        const conflict = await tx.season.findFirst({
          where: {
            id: { not: validId },
            OR: orConditions,
          },
          select: { id: true, sofascoreId: true },
        });

        if (conflict) {
          if (
            data.sofascoreId != null &&
            conflict.sofascoreId === data.sofascoreId
          ) {
            return { status: "conflict_sofascore" as const };
          }
          return { status: "conflict_name" as const };
        }

        if (data.isActive && !existing.isActive) {
          await tx.season.updateMany({
            where: { isActive: true, id: { not: validId } },
            data: { isActive: false },
          });
        }

        await tx.season.update({
          where: { id: validId },
          data: {
            slug: newSlug,
            name: data.name,
            sofascoreId: data.sofascoreId,
            startDate: data.startDate,
            endDate: data.endDate,
            isActive: data.isActive,
          },
          select: { id: true },
        });

        return { status: "updated" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Сезон не знайдено" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message:
          "Неможливо редагувати архівний сезон. Спочатку відновіть його.",
      };
    }
    if (txResult.status === "cannot_deactivate_active") {
      return {
        success: false,
        message:
          "Не можна деактивувати поточний активний сезон. Зробіть активним інший сезон.",
      };
    }
    if (txResult.status === "conflict_sofascore") {
      const msg = `SofaScore ID ${data.sofascoreId} вже використовується іншим сезоном (перевірте архів).`;
      return {
        success: false,
        errors: { sofascoreId: [msg] },
        message: msg,
      };
    }
    if (txResult.status === "conflict_name") {
      const msg = `Сезон з такою назвою або слагом (${newSlug}) вже існує (перевірте архів).`;
      return {
        success: false,
        errors: { name: [msg] },
        message: msg,
      };
    }

    revalidateSeasonPaths();
    return { success: true, message: "Сезон успішно оновлено!" };
  } catch (error) {
    console.error("[seasons] updateSeason failed:", error);
    if (isUniqueConstraintError(error)) {
      return {
        success: false,
        message:
          "Сезон із такою назвою, слагом або SofaScore ID вже існує (перевірте архів).",
      };
    }
    if (isTransactionConflictError(error)) {
      return {
        success: false,
        message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
      };
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      return { success: false, message: "Сезон не знайдено" };
    }
    return { success: false, message: "Помилка при оновленні сезону" };
  }
}

export async function toggleActiveSeason(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор сезону" };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const target = await tx.season.findUnique({
          where: { id: validId },
          select: { id: true, isActive: true, deletedAt: true },
        });

        if (!target) return { status: "not_found" as const };
        if (target.deletedAt) return { status: "archived" as const };
        if (target.isActive) return { status: "already_active" as const };

        await tx.season.updateMany({
          where: { isActive: true, id: { not: validId } },
          data: { isActive: false },
        });

        const activated = await tx.season.updateMany({
          where: { id: validId, deletedAt: null },
          data: { isActive: true },
        });

        if (activated.count === 0) {
          return { status: "not_found" as const };
        }

        return { status: "activated" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Сезон не знайдено" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message:
          "Неможливо активувати архівний сезон. Спочатку відновіть його.",
      };
    }
    if (txResult.status === "already_active") {
      return { success: true, message: "Цей сезон вже є активним" };
    }

    revalidateSeasonPaths();
    return { success: true, message: "Активний сезон змінено!" };
  } catch (error) {
    console.error("[seasons] toggleActiveSeason failed:", error);
    if (isTransactionConflictError(error)) {
      return {
        success: false,
        message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
      };
    }
    return { success: false, message: "Помилка при зміні статусу" };
  }
}

export async function softDeleteSeason(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор сезону" };
  }

  const validId = parsedId.data;

  try {
    const archived = await prisma.season.updateMany({
      where: {
        id: validId,
        isActive: false,
        deletedAt: null,
      },
      data: { deletedAt: new Date() },
    });

    if (archived.count === 0) {
      const existing = await prisma.season.findUnique({
        where: { id: validId },
        select: { isActive: true, deletedAt: true },
      });

      if (!existing) {
        return { success: false, message: "Сезон не знайдено" };
      }
      if (existing.deletedAt) {
        return { success: false, message: "Сезон вже знаходиться в архіві" };
      }
      if (existing.isActive) {
        return {
          success: false,
          message:
            "Не можна архівувати активний сезон! Зробіть активним інший.",
        };
      }
      return {
        success: false,
        message: "Стан сезону щойно змінився. Оновіть сторінку",
      };
    }

    revalidateSeasonPaths();
    return { success: true, message: "Сезон переміщено в архів" };
  } catch (error) {
    console.error("[seasons] softDeleteSeason failed:", error);
    return { success: false, message: "Помилка архівації" };
  }
}

export async function restoreSeason(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор сезону" };
  }

  const validId = parsedId.data;

  try {
    const restored = await prisma.season.updateMany({
      where: { id: validId, deletedAt: { not: null } },
      data: { deletedAt: null, isActive: false },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Сезон не знайдено або він не знаходиться в архіві",
      };
    }

    revalidateSeasonPaths();
    return { success: true, message: "Сезон відновлено!" };
  } catch (error) {
    console.error("[seasons] restoreSeason failed:", error);
    return { success: false, message: "Помилка відновлення" };
  }
}

export async function hardDeleteSeason(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор сезону" };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.season.findUnique({
          where: { id: validId },
          select: { id: true, isActive: true, deletedAt: true },
        });

        if (!existing) return { status: "not_found" as const };
        if (existing.isActive) return { status: "is_active" as const };
        if (!existing.deletedAt) return { status: "not_archived" as const };

        const [matchesCount, tournamentSeasonsCount] = await Promise.all([
          tx.match.count({ where: { seasonId: validId } }),
          tx.tournamentSeason.count({ where: { seasonId: validId } }),
        ]);

        if (matchesCount > 0 || tournamentSeasonsCount > 0) {
          return {
            status: "has_relations" as const,
            matchesCount,
            tournamentSeasonsCount,
          };
        }

        const deleted = await tx.season.deleteMany({
          where: {
            id: validId,
            isActive: false,
            deletedAt: { not: null },
          },
        });

        if (deleted.count === 0) {
          return { status: "not_archived" as const };
        }

        return { status: "deleted" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Сезон не знайдено" };
    }
    if (txResult.status === "is_active") {
      return {
        success: false,
        message: "Не можна видалити активний сезон! Зробіть активним інший.",
      };
    }
    if (txResult.status === "not_archived") {
      return {
        success: false,
        message:
          "Спочатку перемістіть сезон в архів перед остаточним видаленням.",
      };
    }
    if (txResult.status === "has_relations") {
      return {
        success: false,
        message: `Неможливо видалити сезон: до нього прив'язано матчів (${txResult.matchesCount}) та турнірних зв'язків (${txResult.tournamentSeasonsCount}).`,
      };
    }

    revalidateSeasonPaths();
    return { success: true, message: "Сезон остаточно видалено!" };
  } catch (error) {
    console.error("[seasons] hardDeleteSeason failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2003") {
        return {
          success: false,
          message:
            "Неможливо видалити сезон: до нього все ще прив'язані інші записи.",
        };
      }
    }
    if (isTransactionConflictError(error)) {
      return {
        success: false,
        message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
      };
    }
    return {
      success: false,
      message: "Сталася помилка при остаточному видаленні сезону.",
    };
  }
}
