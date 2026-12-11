"use server";

import { revalidatePath } from "next/cache";
import { LOCALES } from "@/lib/constants";
import { prisma } from "@/lib/prisma";
import { processMatchSync } from "@/lib/services/match-details.service";
import { MatchStatus, TeamContext } from "../../generated/prisma";
import {
  createManualMatchSchema,
  teamContextSchema,
  updateMatchSchema,
} from "@/lib/schemas";
import { z } from "zod";
import { getVerifiedAdmin } from "@/lib/dal";
import { executeMatchSync, MatchSyncResult } from "@/lib/sync/match-sync";

const entityIdSchema = z.string().trim().min(1);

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
  seasonId: string,
  date: Date,
): Promise<string | null> {
  const season = await prisma.season.findUnique({
    where: { id: seasonId },
    select: { name: true, startDate: true, endDate: true },
  });

  if (season && season.startDate && season.endDate) {
    const minDate = new Date(season.startDate);
    const maxDate = new Date(season.endDate);
    maxDate.setUTCHours(23, 59, 59, 999);

    if (date < minDate || date > maxDate) {
      return `Дата повинна бути в межах сезону ${season.name}`;
    }
  }

  return null;
}

export type BoundMatchData = z.infer<typeof createManualMatchSchema>;
export type BoundMatchUpdateData = z.infer<typeof updateMatchSchema>;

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
      revalidateMatchPaths();
      return { success: true, message: "Деталі матчу успішно синхронізовано!" };
    } else {
      return {
        success: false,
        message: result.error || "Не вдалося синхронізувати матч",
      };
    }
  } catch (error) {
    console.error("Force sync error:", error);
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
    await prisma.match.update({
      where: { id: parsedId.data },
      data: { deletedAt: new Date() },
    });
    revalidateMatchPaths();
    return { success: true, message: "Матч переміщено в кошик" };
  } catch {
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
    await prisma.match.update({
      where: { id: parsedId.data },
      data: { deletedAt: null },
    });

    revalidateMatchPaths();
    return { success: true, message: "Матч успішно відновлено!" };
  } catch {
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
    await prisma.match.delete({
      where: { id: parsedId.data },
    });

    revalidateMatchPaths();
    return { success: true, message: "Матч остаточно видалено з бази даних!" };
  } catch (error) {
    console.error("Hard delete match error:", error);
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
    return { message: "Немає прав для виконання цієї дії" };
  }

  try {
    const validatedFields = createManualMatchSchema.safeParse(boundData);

    if (!validatedFields.success) {
      const flattened = validatedFields.error.flatten();
      return {
        errors: flattened.fieldErrors,
        message: "Перевірте правильність заповнення полів",
      };
    }

    const data = validatedFields.data;

    const dateError = await validateMatchDateWithinSeason(
      data.seasonId,
      data.date,
    );
    if (dateError) {
      return {
        errors: { date: [dateError] },
        message: "Перевірте дату матчу",
      };
    }

    const opponent = await prisma.opponent.findUnique({
      where: { id: data.opponentId },
      select: { slug: true },
    });

    if (!opponent) {
      return { message: "Обраного суперника не знайдено" };
    }

    const dateUnix = Math.floor(data.date.getTime() / 1000);
    const slug = data.isHomeGame
      ? `emeraldgang-vs-${opponent.slug}-${dateUnix}`
      : `${opponent.slug}-vs-emeraldgang-${dateUnix}`;

    await prisma.match.create({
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
        stadium:
          data.stadium && data.stadium.trim() !== "" ? data.stadium : null,
        homeCoachName:
          data.homeCoachName && data.homeCoachName.trim() !== ""
            ? data.homeCoachName
            : null,
        awayCoachName:
          data.awayCoachName && data.awayCoachName.trim() !== ""
            ? data.awayCoachName
            : null,
        round: data.round || null,
      },
    });
    revalidateMatchPaths();
    return {
      success: true,
      message: "Матч успішно створено!",
    };
  } catch (error) {
    console.error("Error creating manual match:", error);
    return {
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
    return { message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(matchId);
  if (!parsedId.success) {
    return { message: "Некоректний ID матчу" };
  }

  try {
    const existingMatch = await prisma.match.findUnique({
      where: { id: parsedId.data },
      select: { slug: true, isDetailsSynced: true },
    });

    if (!existingMatch) {
      return { message: "Матч не знайдено" };
    }

    const validatedFields = updateMatchSchema.safeParse(boundData);

    if (!validatedFields.success) {
      const flattened = validatedFields.error.flatten();
      return {
        errors: flattened.fieldErrors,
        message: "Перевірте правильність заповнення полів",
      };
    }

    const data = validatedFields.data;

    const dateError = await validateMatchDateWithinSeason(
      data.seasonId,
      data.date,
    );
    if (dateError) {
      return {
        errors: { date: [dateError] },
        message: "Перевірте дату матчу",
      };
    }

    const opponent = await prisma.opponent.findUnique({
      where: { id: data.opponentId },
      select: { slug: true },
    });

    if (!opponent) {
      return { message: "Обраного суперника не знайдено" };
    }

    const dateUnix = Math.floor(data.date.getTime() / 1000);
    const newSlug = data.isHomeGame
      ? `emeraldgang-vs-${opponent.slug}-${dateUnix}`
      : `${opponent.slug}-vs-emeraldgang-${dateUnix}`;

    await prisma.match.update({
      where: { id: matchId },
      data: {
        slug: newSlug,
        date: data.date,
        startTimestamp: dateUnix,
        status: data.status,
        round: data.round || null,
        isHomeGame: data.isHomeGame,
        teamContext: data.teamContext,
        homeScore: data.homeScore ?? null,
        awayScore: data.awayScore ?? null,
        stadium:
          data.stadium && data.stadium.trim() !== "" ? data.stadium : null,
        homeCoachName:
          data.homeCoachName && data.homeCoachName.trim() !== ""
            ? data.homeCoachName
            : null,
        awayCoachName:
          data.awayCoachName && data.awayCoachName.trim() !== ""
            ? data.awayCoachName
            : null,
        highlightsUrl:
          data.highlightsUrl && data.highlightsUrl.trim() !== ""
            ? data.highlightsUrl
            : null,
        postMatchUrl:
          data.postMatchUrl && data.postMatchUrl.trim() !== ""
            ? data.postMatchUrl
            : null,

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
                playerId: event.playerId || null,
                customPlayerName: event.customPlayerName || null,
                isOpponent: event.isOpponent,
              })),
            }
          : undefined,
      },
    });

    const playerIds = new Set<string>();

    if (data.emeraldGangLineup) {
      data.emeraldGangLineup
        .filter((p) => p.played)
        .forEach((p) => playerIds.add(p.playerId));
    }
    if (data.events) {
      data.events.forEach((e) => {
        if (e.playerId) playerIds.add(e.playerId);
      });
    }

    let playerSlugs: string[] = [];
    if (playerIds.size > 0) {
      const players = await prisma.player.findMany({
        where: { id: { in: Array.from(playerIds) } },
        select: { slug: true },
      });
      playerSlugs = players.map((p) => p.slug);
    }

    revalidateMatchPaths(newSlug, existingMatch.slug, playerSlugs);

    return {
      success: true,
      message: "Матч успішно оновлено!",
    };
  } catch (error) {
    console.error("Error updating match:", error);
    return {
      message: "Сталася помилка при оновленні матчу",
    };
  }
}
