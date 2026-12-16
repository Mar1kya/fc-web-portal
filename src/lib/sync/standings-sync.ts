import "server-only";

import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { LOCALES } from "@/lib/constants";
import { TeamContext } from "../../../generated/prisma";
import { resolveAndSaveTournamentSeason } from "@/lib/services/sofascore-standings.service";
import { getRapidApiKey, SOFA_FETCH_TIMEOUT_MS } from "@/lib/sofascore-config";
import {
  bootstrapInputSchema,
  sofascoreStandingsResponseSchema,
  standingsSyncInputSchema,
} from "@/lib/schemas";

export type StandingsSyncResult =
  | { success: true; updated: number; message: string }
  | { success: false; message: string };

export type TournamentBootstrapItem = {
  slug: string;
  success: boolean;
  sofascoreSeasonId?: number;
};

export type TournamentSeasonsBootstrapResult =
  | { success: true; message: string; results: TournamentBootstrapItem[] }
  | { success: false; message: string };

export async function executeStandingsSync(
  teamContext?: TeamContext,
  tournamentId?: string,
  seasonId?: string,
): Promise<StandingsSyncResult> {
  const parsedInput = standingsSyncInputSchema.safeParse({
    teamContext,
    tournamentId,
    seasonId,
  });
  if (!parsedInput.success) {
    return { success: false, message: "Некоректні параметри синхронізації." };
  }

  const {
    teamContext: validTeamContext,
    tournamentId: validTournamentId,
    seasonId: validSeasonId,
  } = parsedInput.data;

  try {
    const activeSeason = validSeasonId
      ? await prisma.season.findFirst({
          where: { id: validSeasonId, deletedAt: null },
        })
      : await prisma.season.findFirst({
          where: { isActive: true, deletedAt: null },
        });

    if (!activeSeason) {
      return {
        success: false,
        message: "Не знайдено сезону для синхронізації.",
      };
    }

    const tournaments = await prisma.tournament.findMany({
      where: {
        hasStandings: true,
        deletedAt: null,
        ...(validTournamentId ? { id: validTournamentId } : {}),
        ...(validTeamContext ? { teamContext: validTeamContext } : {}),
      },
      include: {
        tournamentSeasons: {
          where: { seasonId: activeSeason.id },
        },
      },
    });

    if (tournaments.length === 0) {
      return {
        success: true,
        updated: 0,
        message: "Немає турнірів для оновлення таблиць.",
      };
    }

    const apiKey = getRapidApiKey();
    let totalUpdated = 0;
    const skippedTournaments: string[] = [];

    for (const tournament of tournaments) {
      if (!tournament.sofascoreId) continue;

      let tournamentSeason = tournament.tournamentSeasons[0];

      if (!tournamentSeason) {
        const saved = await resolveAndSaveTournamentSeason(
          tournament,
          activeSeason,
        );

        if (!saved) {
          console.error(
            `[standings] Не вдалося автоматично резолвити сезон для ${tournament.slug}. Пропускаю.`,
          );
          skippedTournaments.push(tournament.slug);
          continue;
        }
        tournamentSeason = saved;
      }

     let rawData: unknown;
      try {
        const response = await fetch(
          `https://sofascore.p.rapidapi.com/tournaments/get-standings?tournamentId=${tournament.sofascoreId}&seasonId=${tournamentSeason.sofascoreSeasonId}&type=total`,
          {
            headers: {
              "x-rapidapi-host": "sofascore.p.rapidapi.com",
              "x-rapidapi-key": apiKey,
            },
            cache: "no-store",
            signal: AbortSignal.timeout(SOFA_FETCH_TIMEOUT_MS),
          },
        );

        if (!response.ok) {
          console.error(
            `[standings] HTTP ${response.status} для турніру ${tournament.slug} (sofascoreSeasonId=${tournamentSeason.sofascoreSeasonId})`,
          );
          skippedTournaments.push(tournament.slug);
          continue;
        }

        rawData = await response.json();
      } catch (fetchError) {
        console.error(
          `[standings] Мережева помилка або битий JSON для турніру ${tournament.slug}:`,
          fetchError,
        );
        skippedTournaments.push(tournament.slug);
        continue;
      }

      const parsedStandings =
        sofascoreStandingsResponseSchema.safeParse(rawData);
      const firstStanding = parsedStandings.success
        ? parsedStandings.data.standings[0]
        : undefined;

      if (!firstStanding || firstStanding.rows.length === 0) {
        console.error(
          `[standings] Невалідний або порожній body для турніру ${tournament.slug}: ${JSON.stringify(rawData).slice(0, 300)}`,
        );
        skippedTournaments.push(tournament.slug);
        continue;
      }

      const rows = firstStanding.rows;
      const tournamentSeasonId = tournamentSeason.id;

      await prisma.$transaction(
        async (tx) => {
          const teamIds = rows.map((r) => r.team.id);

          const existingDictionary = await tx.teamDictionary.findMany({
            where: { sofascoreId: { in: teamIds } },
            include: { translations: true },
          });
          const dictionaryMap = new Map<
            number,
            (typeof existingDictionary)[0]
          >();
          existingDictionary.forEach((item) => {
            dictionaryMap.set(item.sofascoreId, item);
          });

          await tx.standing.deleteMany({
            where: { tournamentSeasonId },
          });

          const insertData = [];

          for (const row of rows) {
            const teamId = row.team.id;
            const originalName = row.team.name;
            let localizedName = originalName;
            const dictEntry = dictionaryMap.get(teamId);

            if (dictEntry) {
              const ukTranslation = dictEntry.translations.find(
                (t) => t.language === "uk",
              );
              if (ukTranslation) localizedName = ukTranslation.name;
            } else {
              const newDictEntry = await tx.teamDictionary.upsert({
                where: { sofascoreId: teamId },
                create: {
                  sofascoreId: teamId,
                  originalName,
                  teamContext: tournament.teamContext,
                  translations: {
                    create: [
                      { language: "uk", name: originalName },
                      { language: "en", name: originalName },
                    ],
                  },
                },
                update: {},
                include: { translations: true },
              });
              dictionaryMap.set(teamId, newDictEntry);
            }

            insertData.push({
              rank: row.position,
              teamName: localizedName,
              teamLogo: `https://img.sofascore.com/api/v1/team/${row.team.id}/image`,
              points: row.points,
              played: row.matches,
              win: row.wins,
              draw: row.draws,
              lose: row.losses,
              goalsFor: row.scoresFor,
              goalsAgainst: row.scoresAgainst,
              goalsDiff: row.scoresFor - row.scoresAgainst,
              tournamentSeasonId,
            });
          }

          await tx.standing.createMany({ data: insertData });
          totalUpdated += rows.length;
        },
        { maxWait: 10000, timeout: 30000 },
      );
    }

    if (totalUpdated > 0) {
      LOCALES.forEach((locale) => {
        revalidatePath(`/${locale}/standings`, "layout");
        revalidatePath(`/${locale}/admin/tournaments/standings`);
        revalidatePath(`/${locale}/`);
      });
    }

    if (totalUpdated === 0 && skippedTournaments.length > 0) {
      return {
        success: false,
        message: `Не вдалося оновити жодну таблицю. Пропущено: ${skippedTournaments.join(", ")} (див. логи сервера).`,
      };
    }

    return {
      success: true,
      updated: totalUpdated,
      message:
        skippedTournaments.length > 0
          ? `Оновлено ${totalUpdated} команд. Пропущено: ${skippedTournaments.join(", ")} (див. логи сервера).`
          : `Оновлено ${totalUpdated} команд у таблицях!`,
    };
  } catch (error) {
    console.error("Sync Standings Error:", error);
    return {
      success: false,
      message: "Помилка синхронізації турнірних таблиць.",
    };
  }
}

export async function executeTournamentSeasonsBootstrap(
  seasonId?: string,
): Promise<TournamentSeasonsBootstrapResult> {
  const parsedInput = bootstrapInputSchema.safeParse({ seasonId });
  if (!parsedInput.success) {
    return { success: false, message: "Некоректний ID сезону." };
  }

  const { seasonId: validSeasonId } = parsedInput.data;

  try {
    const season = validSeasonId
      ? await prisma.season.findFirst({
          where: { id: validSeasonId, deletedAt: null },
        })
      : await prisma.season.findFirst({
          where: { isActive: true, deletedAt: null },
        });

    if (!season) {
      return { success: false, message: "Сезон не знайдено." };
    }

    const tournaments = await prisma.tournament.findMany({
      where: {
        hasStandings: true,
        sofascoreId: { not: null },
        deletedAt: null,
      },
    });

    if (tournaments.length === 0) {
      return {
        success: true,
        message: "Немає турнірів для резолву.",
        results: [],
      };
    }

    const results: TournamentBootstrapItem[] = [];

    for (const tournament of tournaments) {
      const saved = await resolveAndSaveTournamentSeason(tournament, season);

      results.push(
        saved
          ? {
              slug: tournament.slug,
              success: true,
              sofascoreSeasonId: saved.sofascoreSeasonId,
            }
          : { slug: tournament.slug, success: false },
      );
    }

    const failed = results.filter((r) => !r.success);

    if (results.some((r) => r.success)) {
      LOCALES.forEach((locale) => {
        revalidatePath(`/${locale}/admin/tournaments/standings`);
        revalidatePath(`/${locale}/standings`, "layout");
      });
    }

    return {
      success: true,
      message:
        failed.length > 0
          ? `Резолвлено ${results.length - failed.length}/${results.length}. Не вдалося: ${failed
              .map((f) => f.slug)
              .join(", ")} (див. логи сервера).`
          : `Успішно резолвлено всі ${results.length} турнірів для сезону ${season.name}.`,
      results,
    };
  } catch (error) {
    console.error("Tournament Seasons Bootstrap Error:", error);
    return {
      success: false,
      message: "Помилка резолву турнірних сезонів.",
    };
  }
}
