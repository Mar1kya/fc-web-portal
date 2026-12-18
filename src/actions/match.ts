"use server";

import { revalidatePath } from "next/cache";
import { LOCALES } from "@/lib/constants";
import { prisma } from "@/lib/prisma";
import { processMatchSync } from "@/lib/services/match-details.service";
import { MatchStatus, Prisma, TeamContext } from "../../generated/prisma";
import {
  createManualMatchSchema,
  entityIdSchema,
  teamContextSchema,
  updateMatchSchema,
} from "@/lib/schemas";
import { z } from "zod";
import { getVerifiedAdmin } from "@/lib/dal";
import { executeMatchSync, MatchSyncResult } from "@/lib/sync/match-sync";

function revalidateMatchPaths(
  slug?: string,
  oldSlug?: string,
  playerSlugs?: string[],
) {
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin`);
    revalidatePath(`/${locale}/admin/tournaments/matches`);
    revalidatePath(`/${locale}/matches`, "layout");
    revalidatePath(`/${locale}`);

    if (slug) {
      revalidatePath(`/${locale}/matches/${slug}`);
    }
    if (oldSlug && oldSlug !== slug) {
      revalidatePath(`/${locale}/matches/${oldSlug}`);
    }

    if (playerSlugs && playerSlugs.length > 0) {
      playerSlugs.forEach((playerSlug) => {
        revalidatePath(`/${locale}/team/${playerSlug}`);
      });
    }
  });
}

async function validateMatchDateWithinSeason(
  tx: Prisma.TransactionClient,
  seasonId: string,
  date: Date,
): Promise<{ field: "seasonId" | "date"; message: string } | null> {
  const season = await tx.season.findFirst({
    where: { id: seasonId, deletedAt: null },
    select: { name: true, startDate: true, endDate: true },
  });

  if (!season) {
    return {
      field: "seasonId",
      message: "Обраний сезон не знайдено або його видалено",
    };
  }

  const minDate = new Date(season.startDate);
  const maxDate = new Date(season.endDate);
  maxDate.setUTCHours(23, 59, 59, 999);

  if (date < minDate || date > maxDate) {
    return {
      field: "date",
      message: `Дата повинна бути в межах сезону ${season.name}`,
    };
  }

  return null;
}

async function getMatchRevalidationMeta(matchId: string) {
  const match = await prisma.match.findUnique({
    where: { id: matchId },
    select: {
      slug: true,
      lineup: { select: { player: { select: { slug: true } } } },
      events: {
        where: { playerId: { not: null } },
        select: { player: { select: { slug: true } } },
      },
    },
  });

  if (!match) return null;

  const playerSlugs = [
    ...new Set(
      [
        ...match.lineup.map((l) => l.player.slug),
        ...match.events
          .map((e) => e.player?.slug)
          .filter((s): s is string => Boolean(s)),
      ].filter(Boolean),
    ),
  ];

  return { slug: match.slug, playerSlugs };
}

export type BoundMatchData = z.input<typeof createManualMatchSchema>;
export type BoundMatchUpdateData = z.input<typeof updateMatchSchema>;

export type MatchFormState = {
  success?: boolean;
  message?: string;
  errors?: Record<string, string[]>;
};

export async function forceSyncMatchDetails(matchId: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(matchId);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ID матчу" };
  }

  try {
    const result = await processMatchSync(parsedId.data);

    if (result.success) {
      const meta = await getMatchRevalidationMeta(parsedId.data);
      revalidateMatchPaths(meta?.slug, undefined, meta?.playerSlugs);
      return { success: true, message: "Деталі матчу успішно синхронізовано!" };
    }

    console.error(
      "[matches] forceSyncMatchDetails failed:",
      parsedId.data,
      result.error,
    );
    return {
      success: false,
      message: result.error || "Не вдалося синхронізувати деталі матчу.",
    };
  } catch (error) {
    console.error("[matches] forceSyncMatchDetails error:", error);
    return {
      success: false,
      message: "Внутрішня помилка сервера при синхронізації",
    };
  }
}

export async function softDeleteMatch(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ID матчу" };
  }

  try {
    const meta = await getMatchRevalidationMeta(parsedId.data);

    const archived = await prisma.match.updateMany({
      where: { id: parsedId.data, deletedAt: null },
      data: { deletedAt: new Date() },
    });

    if (archived.count === 0) {
      return {
        success: false,
        message: "Матч не знайдено або він вже у кошику",
      };
    }

    revalidateMatchPaths(meta?.slug, undefined, meta?.playerSlugs);
    return { success: true, message: "Матч переміщено в кошик" };
  } catch (error) {
    console.error("[matches] softDeleteMatch failed:", error);
    return { success: false, message: "Помилка архівації матчу" };
  }
}

export async function restoreMatch(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ID матчу" };
  }

  try {
    const restored = await prisma.match.updateMany({
      where: { id: parsedId.data, deletedAt: { not: null } },
      data: { deletedAt: null },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Матч не знайдено або він вже активний",
      };
    }

    const meta = await getMatchRevalidationMeta(parsedId.data);
    revalidateMatchPaths(meta?.slug, undefined, meta?.playerSlugs);
    return { success: true, message: "Матч успішно відновлено!" };
  } catch (error) {
    console.error("[matches] restoreMatch failed:", error);
    return { success: false, message: "Помилка відновлення матчу" };
  }
}

export async function hardDeleteMatch(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ID матчу" };
  }

  try {
    const meta = await getMatchRevalidationMeta(parsedId.data);

    const deleted = await prisma.match.deleteMany({
      where: { id: parsedId.data, deletedAt: { not: null } },
    });

    if (deleted.count === 0) {
      return {
        success: false,
        message: "Матч не знайдено або він не знаходиться в кошику",
      };
    }

    revalidateMatchPaths(meta?.slug, undefined, meta?.playerSlugs);
    return { success: true, message: "Матч остаточно видалено з бази даних!" };
  } catch (error) {
    console.error("[matches] hardDeleteMatch failed:", error);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2003"
    ) {
      return {
        success: false,
        message:
          "Неможливо остаточно видалити матч: до нього прив'язані інші записи.",
      };
    }
    return {
      success: false,
      message: "Помилка при остаточному видаленні.",
    };
  }
}

export async function syncMatchScheduleAction(
  teamContext: TeamContext = TeamContext.MAIN_TEAM,
): Promise<MatchSyncResult> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, error: "Немає прав доступу" };
  }

  const parsedContext = teamContextSchema.safeParse(teamContext);
  if (!parsedContext.success) {
    return { success: false, error: "Некоректний контекст команди." };
  }

  const result = await executeMatchSync(parsedContext.data);
  if (result.success) {
    revalidateMatchPaths();
  }
  return result;
}

export async function createManualMatch(
  boundData: BoundMatchData,
  _prevState: MatchFormState | undefined,
  _formData: FormData,
): Promise<MatchFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const validatedFields = createManualMatchSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const data = validatedFields.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const seasonError = await validateMatchDateWithinSeason(
          tx,
          data.seasonId,
          data.date,
        );
        if (seasonError) {
          return { status: "validation_error" as const, ...seasonError };
        }

        const [opponent, tournament] = await Promise.all([
          tx.opponent.findFirst({
            where: { id: data.opponentId, deletedAt: null },
            select: { slug: true },
          }),
          tx.tournament.findFirst({
            where: { id: data.tournamentId, deletedAt: null },
            select: { id: true },
          }),
        ]);

        if (!opponent) {
          return {
            status: "validation_error" as const,
            field: "opponentId" as const,
            message: "Обраного суперника не знайдено або його видалено",
          };
        }

        if (!tournament) {
          return {
            status: "validation_error" as const,
            field: "tournamentId" as const,
            message: "Обраний турнір не знайдено або його видалено",
          };
        }

        const dateUnix = Math.floor(data.date.getTime() / 1000);
        const slug = data.isHomeGame
          ? `emeraldgang-vs-${opponent.slug}-${dateUnix}`
          : `${opponent.slug}-vs-emeraldgang-${dateUnix}`;

        await tx.match.create({
          data: {
            slug,
            date: data.date,
            startTimestamp: dateUnix,
            status: MatchStatus.SCHEDULED,
            isHomeGame: data.isHomeGame,
            teamContext: data.teamContext,
            opponent: { connect: { id: data.opponentId } },
            season: { connect: { id: data.seasonId } },
            tournament: { connect: { id: data.tournamentId } },
            stadium: data.stadium,
            homeCoachName: data.homeCoachName,
            awayCoachName: data.awayCoachName,
            round: data.round,
          },
          select: { id: true },
        });

        return { status: "created" as const, slug };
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

    revalidateMatchPaths(txResult.slug);
    return {
      success: true,
      message: "Матч успішно створено!",
    };
  } catch (error) {
    console.error("[matches] createManualMatch failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        return {
          success: false,
          message: "Матч із цим суперником на цей самий час вже існує.",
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
      message: "Сталася помилка при створенні матчу",
    };
  }
}

export async function updateMatch(
  matchId: string,
  boundData: BoundMatchUpdateData,
  _prevState: MatchFormState | undefined,
  _formData: FormData,
): Promise<MatchFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(matchId);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ID матчу" };
  }

  const validatedFields = updateMatchSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const validId = parsedId.data;
  const data = validatedFields.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existingMatch = await tx.match.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            sofascoreId: true,
            deletedAt: true,
            lineup: { select: { playerId: true } },
            events: {
              where: { playerId: { not: null } },
              select: { playerId: true },
            },
          },
        });

        if (!existingMatch) {
          return { status: "not_found" as const };
        }
        if (existingMatch.deletedAt) {
          return { status: "archived" as const };
        }

        const seasonError = await validateMatchDateWithinSeason(
          tx,
          data.seasonId,
          data.date,
        );
        if (seasonError) {
          return { status: "validation_error" as const, ...seasonError };
        }

        const [opponent, tournament] = await Promise.all([
          tx.opponent.findFirst({
            where: { id: data.opponentId, deletedAt: null },
            select: { slug: true },
          }),
          tx.tournament.findFirst({
            where: { id: data.tournamentId, deletedAt: null },
            select: { id: true },
          }),
        ]);

        if (!opponent) {
          return {
            status: "validation_error" as const,
            field: "opponentId" as const,
            message: "Обраного суперника не знайдено або його видалено",
          };
        }

        if (!tournament) {
          return {
            status: "validation_error" as const,
            field: "tournamentId" as const,
            message: "Обраний турнір не знайдено або його видалено",
          };
        }

        const dateUnix = Math.floor(data.date.getTime() / 1000);
        const newSlug =
          existingMatch.sofascoreId !== null
            ? existingMatch.slug
            : data.isHomeGame
              ? `emeraldgang-vs-${opponent.slug}-${dateUnix}`
              : `${opponent.slug}-vs-emeraldgang-${dateUnix}`;

        await tx.match.update({
          where: { id: validId },
          data: {
            slug: newSlug,
            date: data.date,
            startTimestamp: dateUnix,
            status: data.status,
            round: data.round,
            isHomeGame: data.isHomeGame,
            teamContext: data.teamContext,
            homeScore: data.homeScore,
            awayScore: data.awayScore,
            stadium: data.stadium,
            homeCoachName: data.homeCoachName,
            awayCoachName: data.awayCoachName,
            highlightsUrl: data.highlightsUrl,
            postMatchUrl: data.postMatchUrl,
            season: { connect: { id: data.seasonId } },
            tournament: { connect: { id: data.tournamentId } },
            opponent: { connect: { id: data.opponentId } },
            lineup: data.emeraldGangLineup
              ? {
                  deleteMany: {},
                  create: data.emeraldGangLineup.map((player) => ({
                    playerId: player.playerId,
                    isStarter: player.isStarter,
                    played: player.played,
                  })),
                }
              : undefined,
            events: data.events
              ? {
                  deleteMany: {},
                  create: data.events.map((event) => ({
                    type: event.type,
                    minute: event.minute,
                    playerId: event.isOpponent ? null : event.playerId,
                    customPlayerName: event.customPlayerName,
                    isOpponent: event.isOpponent,
                  })),
                }
              : undefined,
          },
          select: { id: true },
        });

        const affectedPlayerIds = new Set<string>();
        existingMatch.lineup.forEach((p) => affectedPlayerIds.add(p.playerId));
        existingMatch.events.forEach((e) => {
          if (e.playerId) affectedPlayerIds.add(e.playerId);
        });
        data.emeraldGangLineup?.forEach((p) =>
          affectedPlayerIds.add(p.playerId),
        );
        data.events?.forEach((e) => {
          if (e.playerId) affectedPlayerIds.add(e.playerId);
        });

        let playerSlugs: string[] = [];
        if (affectedPlayerIds.size > 0) {
          const players = await tx.player.findMany({
            where: { id: { in: Array.from(affectedPlayerIds) } },
            select: { slug: true },
          });
          playerSlugs = players.map((p) => p.slug);
        }

        return {
          status: "updated" as const,
          newSlug,
          oldSlug: existingMatch.slug,
          playerSlugs,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Матч не знайдено" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message: "Неможливо редагувати архівний матч. Спочатку відновіть його.",
      };
    }
    if (txResult.status === "validation_error") {
      return {
        success: false,
        errors: { [txResult.field]: [txResult.message] },
        message: txResult.message,
      };
    }

    revalidateMatchPaths(
      txResult.newSlug,
      txResult.oldSlug,
      txResult.playerSlugs,
    );

    return {
      success: true,
      message: "Матч успішно оновлено!",
    };
  } catch (error) {
    console.error("[matches] updateMatch failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        return {
          success: false,
          message: "Матч із таким слагом або дублікатом гравця вже існує.",
        };
      }
      if (error.code === "P2003") {
        return {
          success: false,
          message:
            "Один із пов'язаних записів (гравець, турнір чи суперник) не знайдено.",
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
      message: "Сталася помилка при оновленні матчу",
    };
  }
}
