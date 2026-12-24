"use server";

import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { auth } from "@/auth";
import { revalidatePath } from "next/cache";
import { LOCALES, VALID_SLUG_RE } from "@/lib/constants";
import {
  entityIdSchema,
  toggleTournamentStandingsSchema,
  tournamentSchema,
  upsertTournamentSeasonSchema,
} from "@/lib/schemas";
import slugify from "slugify";
import { Prisma } from "../../generated/prisma";
import { getVerifiedAdmin } from "@/lib/dal";

export type TournamentFormState = {
  errors?: {
    name_uk?: string[];
    name_en?: string[];
    sofascoreId?: string[];
    hasStandings?: string[];
    teamContext?: string[];
  };
  message?: string | null;
  success?: boolean;
};

export type BoundTournamentData = z.input<typeof tournamentSchema>;

function revalidateTournamentPaths() {
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}`);
    revalidatePath(`/${locale}/admin`);
    revalidatePath(`/${locale}/admin/tournaments/competitions`);
    revalidatePath(`/${locale}/admin/tournaments/standings`);
    revalidatePath(`/${locale}/matches`, "layout");
    revalidatePath(`/${locale}/standings`, "layout");
  });
}

function buildTournamentSlug(nameEn: string): string {
  return slugify(nameEn, {
    lower: true,
    strict: true,
    trim: true,
  }).replace(/-+$/g, "");
}

function isValidGeneratedSlug(slug: string): boolean {
  return slug.length > 0 && VALID_SLUG_RE.test(slug);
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
      if ("originalCode" in cause && cause.originalCode === "23505") {
        return true;
      }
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

function isForeignKeyError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return error.code === "P2003";
  }
  if (error instanceof Error) {
    if (
      error.name === "DriverAdapterError" &&
      error.message.includes("ForeignKeyConstraintViolation")
    ) {
      return true;
    }
    const cause = "cause" in error ? error.cause : undefined;
    if (typeof cause === "object" && cause !== null) {
      if ("originalCode" in cause && cause.originalCode === "23503") {
        return true;
      }
      if ("kind" in cause && cause.kind === "ForeignKeyConstraintViolation") {
        return true;
      }
    }
  }
  return false;
}

export async function createTournament(
  boundData: BoundTournamentData,
  _prevState: TournamentFormState | undefined,
  _formData: FormData,
): Promise<TournamentFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const validatedFields = tournamentSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const data = validatedFields.data;
  const slug = buildTournamentSlug(data.name_en);

  if (!isValidGeneratedSlug(slug)) {
    return {
      success: false,
      errors: {
        name_en: [
          "Англійська назва повинна містити латинські літери або цифри для формування слага",
        ],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const orConditions: Prisma.TournamentWhereInput[] = [{ slug }];
        if (data.sofascoreId != null) {
          orConditions.push({ sofascoreId: data.sofascoreId });
        }

        const existing = await tx.tournament.findFirst({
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
          return { status: "conflict_slug" as const };
        }

        await tx.tournament.create({
          data: {
            slug,
            sofascoreId: data.sofascoreId,
            hasStandings: data.hasStandings,
            teamContext: data.teamContext,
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

    if (txResult.status === "conflict_sofascore") {
      const msg = `Турнір з SofaScore ID ${data.sofascoreId} вже існує (можливо, в архіві).`;
      return {
        success: false,
        errors: { sofascoreId: [msg] },
        message: msg,
      };
    }

    if (txResult.status === "conflict_slug") {
      const msg = `Турнір із назвою "${data.name_en}" (слаг ${slug}) вже існує (перевірте архів).`;
      return {
        success: false,
        errors: { name_en: [msg] },
        message: msg,
      };
    }

    revalidateTournamentPaths();
    return { success: true, message: "Турнір успішно створено!" };
  } catch (error) {
    console.error("[tournaments] createTournament failed:", error);
    if (isUniqueConstraintError(error)) {
      return {
        success: false,
        message:
          "Турнір із такою англійською назвою або SofaScore ID вже існує (перевірте архів).",
      };
    }
    if (isTransactionConflictError(error)) {
      return {
        success: false,
        message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
      };
    }
    return { success: false, message: "Помилка при створенні турніру" };
  }
}

export async function updateTournament(
  id: string,
  boundData: BoundTournamentData,
  _prevState: TournamentFormState | undefined,
  _formData: FormData,
): Promise<TournamentFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор турніру" };
  }

  const validatedFields = tournamentSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const validId = parsedId.data;
  const data = validatedFields.data;
  const newSlug = buildTournamentSlug(data.name_en);

  if (!isValidGeneratedSlug(newSlug)) {
    return {
      success: false,
      errors: {
        name_en: [
          "Англійська назва повинна містити латинські літери або цифри для формування слага",
        ],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.tournament.findUnique({
          where: { id: validId },
          select: { id: true, deletedAt: true },
        });

        if (!existing) return { status: "not_found" as const };
        if (existing.deletedAt) return { status: "archived" as const };

        const orConditions: Prisma.TournamentWhereInput[] = [{ slug: newSlug }];
        if (data.sofascoreId != null) {
          orConditions.push({ sofascoreId: data.sofascoreId });
        }

        const conflict = await tx.tournament.findFirst({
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
          return { status: "conflict_slug" as const };
        }

        await tx.tournament.update({
          where: { id: validId },
          data: {
            slug: newSlug,
            sofascoreId: data.sofascoreId,
            hasStandings: data.hasStandings,
            teamContext: data.teamContext,
            translations: {
              upsert: [
                {
                  where: {
                    tournamentId_language: {
                      tournamentId: validId,
                      language: "uk",
                    },
                  },
                  update: { name: data.name_uk },
                  create: { language: "uk", name: data.name_uk },
                },
                {
                  where: {
                    tournamentId_language: {
                      tournamentId: validId,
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

        return { status: "updated" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Турнір не знайдено" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message:
          "Неможливо редагувати архівний турнір. Спочатку відновіть його.",
      };
    }
    if (txResult.status === "conflict_sofascore") {
      const msg = `SofaScore ID ${data.sofascoreId} вже використовується іншим турніром (перевірте архів).`;
      return {
        success: false,
        errors: { sofascoreId: [msg] },
        message: msg,
      };
    }
    if (txResult.status === "conflict_slug") {
      const msg = `Турнір з такою англійською назвою (слаг ${newSlug}) вже існує (перевірте архів).`;
      return {
        success: false,
        errors: { name_en: [msg] },
        message: msg,
      };
    }

    revalidateTournamentPaths();
    return { success: true, message: "Турнір успішно оновлено!" };
  } catch (error) {
    console.error("[tournaments] updateTournament failed:", error);
    if (isUniqueConstraintError(error)) {
      return {
        success: false,
        message:
          "Турнір із такою англійською назвою або SofaScore ID вже існує (перевірте архів).",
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
      return { success: false, message: "Турнір не знайдено" };
    }
    return { success: false, message: "Помилка при оновленні турніру" };
  }
}

export async function softDeleteTournament(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор турніру" };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.tournament.findUnique({
          where: { id: validId },
          select: { id: true, deletedAt: true },
        });

        if (!existing) return { status: "not_found" as const };
        if (existing.deletedAt) return { status: "already_archived" as const };

        const activeMatchesCount = await tx.match.count({
          where: { tournamentId: validId, deletedAt: null },
        });

        if (activeMatchesCount > 0) {
          return {
            status: "has_active_matches" as const,
            activeMatchesCount,
          };
        }

        const archived = await tx.tournament.updateMany({
          where: { id: validId, deletedAt: null },
          data: { deletedAt: new Date() },
        });

        if (archived.count === 0) {
          return { status: "already_archived" as const };
        }

        return { status: "archived" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Турнір не знайдено" };
    }
    if (txResult.status === "already_archived") {
      return { success: false, message: "Турнір вже знаходиться в архіві" };
    }
    if (txResult.status === "has_active_matches") {
      return {
        success: false,
        message: `Неможливо архівувати: до цього турніру прив'язано ${txResult.activeMatchesCount} активних матч(ів). Спочатку архівуйте або перенесіть їх.`,
      };
    }

    revalidateTournamentPaths();
    return { success: true, message: "Турнір переміщено в архів" };
  } catch (error) {
    console.error("[tournaments] softDeleteTournament failed:", error);
    if (isTransactionConflictError(error)) {
      return {
        success: false,
        message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
      };
    }
    return { success: false, message: "Помилка архівації" };
  }
}

export async function restoreTournament(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор турніру" };
  }

  const validId = parsedId.data;

  try {
    const restored = await prisma.tournament.updateMany({
      where: { id: validId, deletedAt: { not: null } },
      data: { deletedAt: null },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Турнір не знайдено або він не знаходиться в архіві",
      };
    }

    revalidateTournamentPaths();
    return { success: true, message: "Турнір успішно відновлено!" };
  } catch (error) {
    console.error("[tournaments] restoreTournament failed:", error);
    return { success: false, message: "Помилка відновлення" };
  }
}

export async function hardDeleteTournament(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор турніру" };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.tournament.findUnique({
          where: { id: validId },
          select: { id: true, deletedAt: true },
        });

        if (!existing) return { status: "not_found" as const };
        if (!existing.deletedAt) return { status: "not_archived" as const };

        const [matchesCount, tournamentSeasonsCount] = await Promise.all([
          tx.match.count({ where: { tournamentId: validId } }),
          tx.tournamentSeason.count({ where: { tournamentId: validId } }),
        ]);

        if (matchesCount > 0 || tournamentSeasonsCount > 0) {
          return {
            status: "has_relations" as const,
            matchesCount,
            tournamentSeasonsCount,
          };
        }

        const deleted = await tx.tournament.deleteMany({
          where: { id: validId, deletedAt: { not: null } },
        });

        if (deleted.count === 0) {
          return { status: "not_archived" as const };
        }

        return { status: "deleted" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Турнір не знайдено" };
    }
    if (txResult.status === "not_archived") {
      return {
        success: false,
        message:
          "Спочатку перемістіть турнір в архів перед остаточним видаленням.",
      };
    }
    if (txResult.status === "has_relations") {
      return {
        success: false,
        message: `Неможливо видалити турнір: до нього прив'язано матчів (${txResult.matchesCount}) та сезонних таблиць (${txResult.tournamentSeasonsCount}).`,
      };
    }

    revalidateTournamentPaths();
    return {
      success: true,
      message: "Турнір остаточно видалено з бази даних!",
    };
  } catch (error) {
    console.error("[tournaments] hardDeleteTournament failed:", error);
    if (isForeignKeyError(error)) {
      return {
        success: false,
        message:
          "Неможливо видалити турнір: до нього все ще прив'язані інші записи.",
      };
    }
    if (isTransactionConflictError(error)) {
      return {
        success: false,
        message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
      };
    }
    return {
      success: false,
      message: "Сталася помилка при остаточному видаленні турніру.",
    };
  }
}

export async function toggleTournamentStandings(
  id: string,
  hasStandings: boolean,
) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsed = toggleTournamentStandingsSchema.safeParse({
    id,
    hasStandings,
  });
  if (!parsed.success) {
    return { success: false, message: "Некоректні параметри оновлення" };
  }

  const { id: validId, hasStandings: validHasStandings } = parsed.data;

  try {
    const updated = await prisma.tournament.updateMany({
      where: { id: validId, deletedAt: null },
      data: { hasStandings: validHasStandings },
    });

    if (updated.count === 0) {
      const existing = await prisma.tournament.findUnique({
        where: { id: validId },
        select: { deletedAt: true },
      });

      if (!existing) {
        return { success: false, message: "Турнір не знайдено" };
      }
      if (existing.deletedAt) {
        return {
          success: false,
          message:
            "Неможливо змінити статус таблиці для архівного турніру. Спочатку відновіть його.",
        };
      }
      return {
        success: false,
        message: "Стан турніру щойно змінився. Оновіть сторінку",
      };
    }

    revalidateTournamentPaths();
    return { success: true, message: "Статус турнірної таблиці оновлено" };
  } catch (error) {
    console.error("[tournaments] toggleTournamentStandings failed:", error);
    return { success: false, message: "Помилка оновлення" };
  }
}

export async function upsertTournamentSeason(
  tournamentId: string,
  seasonId: string,
  sofascoreSeasonId: number,
) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsed = upsertTournamentSeasonSchema.safeParse({
    tournamentId,
    seasonId,
    sofascoreSeasonId,
  });
  if (!parsed.success) {
    const firstError =
      Object.values(parsed.error.flatten().fieldErrors).flat()[0] ??
      "Некоректні параметри прив'язки сезону";
    return { success: false, message: firstError };
  }

  const {
    tournamentId: validTournamentId,
    seasonId: validSeasonId,
    sofascoreSeasonId: validSofascoreSeasonId,
  } = parsed.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const [tournament, season] = await Promise.all([
          tx.tournament.findUnique({
            where: { id: validTournamentId },
            select: { id: true, deletedAt: true },
          }),
          tx.season.findUnique({
            where: { id: validSeasonId },
            select: { id: true, deletedAt: true },
          }),
        ]);

        if (!tournament) return { status: "tournament_not_found" as const };
        if (tournament.deletedAt) {
          return { status: "tournament_archived" as const };
        }
        if (!season) return { status: "season_not_found" as const };
        if (season.deletedAt) return { status: "season_archived" as const };

        await tx.tournamentSeason.upsert({
          where: {
            tournamentId_seasonId: {
              tournamentId: validTournamentId,
              seasonId: validSeasonId,
            },
          },
          update: { sofascoreSeasonId: validSofascoreSeasonId },
          create: {
            tournamentId: validTournamentId,
            seasonId: validSeasonId,
            sofascoreSeasonId: validSofascoreSeasonId,
          },
          select: { id: true },
        });

        return { status: "saved" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "tournament_not_found") {
      return { success: false, message: "Турнір не знайдено" };
    }
    if (txResult.status === "tournament_archived") {
      return {
        success: false,
        message: "Неможливо прив'язати сезон до архівного турніру",
      };
    }
    if (txResult.status === "season_not_found") {
      return { success: false, message: "Сезон не знайдено" };
    }
    if (txResult.status === "season_archived") {
      return {
        success: false,
        message: "Неможливо прив'язати архівний сезон до турніру",
      };
    }

    revalidateTournamentPaths();
    return {
      success: true,
      message: "Сезон турніру збережено. Тепер можна синхронізувати таблицю.",
    };
  } catch (error) {
    console.error("[tournaments] upsertTournamentSeason failed:", error);
    if (isForeignKeyError(error)) {
      return {
        success: false,
        message: "Не вдалося знайти вказаний турнір або сезон",
      };
    }
    if (isUniqueConstraintError(error)) {
      return {
        success: false,
        message:
          "Конфлікт збереження зв'язку турніру й сезону. Спробуйте ще раз.",
      };
    }
    if (isTransactionConflictError(error)) {
      return {
        success: false,
        message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
      };
    }
    return {
      success: false,
      message: "Помилка при збереженні сезону турніру",
    };
  }
}
