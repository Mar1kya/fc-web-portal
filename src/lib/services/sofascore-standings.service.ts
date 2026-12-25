import "server-only";

import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { Season, Tournament } from "../../../generated/prisma";
import { getRapidApiKey, SOFA_FETCH_TIMEOUT_MS } from "@/lib/sofascore-config";
import { sofascoreSeasonRowSchema } from "../schemas";

type SofascoreSeasonRow = z.infer<typeof sofascoreSeasonRowSchema>;
type SeasonLookupFields = Pick<Season, "id" | "name" | "startDate" | "endDate">;

function normalizeSeasonYear(rawYear: string): string {
  return rawYear.trim().replace(/\s*[-/]\s*/g, "/");
}

function findMatchingSofascoreSeason(
  seasons: SofascoreSeasonRow[],
  season: SeasonLookupFields,
): SofascoreSeasonRow | undefined {
  const startFull = season.startDate.getUTCFullYear();
  const endFull = season.endDate.getUTCFullYear();
  const startShort = String(startFull).slice(-2);
  const endShort = String(endFull).slice(-2);

  if (startFull !== endFull) {
    const splitCandidates = new Set([
      `${startShort}/${endShort}`,
      `${startFull}/${endFull}`,
      `${startFull}/${endShort}`,
    ]);

    const splitMatch = seasons.find((s) =>
      splitCandidates.has(normalizeSeasonYear(s.year)),
    );
    if (splitMatch) return splitMatch;

    return (
      seasons.find((s) => normalizeSeasonYear(s.year) === String(startFull)) ??
      seasons.find((s) => normalizeSeasonYear(s.year) === String(endFull))
    );
  }

  return seasons.find((s) => normalizeSeasonYear(s.year) === String(startFull));
}

export async function resolveSofascoreSeasonId(
  tournament: Pick<Tournament, "id" | "slug" | "sofascoreId">,
  season: SeasonLookupFields,
): Promise<{ sofascoreSeasonId: number; year: string } | null> {
  if (!tournament.sofascoreId) return null;

  try {
    const apiKey = getRapidApiKey();
    const response = await fetch(
      `https://sofascore.p.rapidapi.com/tournaments/get-seasons?tournamentId=${tournament.sofascoreId}`,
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
        `[season-resolver] HTTP ${response.status} для get-seasons турніру ${tournament.slug}`,
      );
      return null;
    }

    const data: unknown = await response.json();
    const rawSeasons: unknown[] =
      typeof data === "object" &&
      data !== null &&
      "seasons" in data &&
      Array.isArray(data.seasons)
        ? data.seasons
        : [];

    const seasons: SofascoreSeasonRow[] = rawSeasons.flatMap((item) => {
      const parsed = sofascoreSeasonRowSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });

    if (seasons.length === 0) {
      console.error(
        `[season-resolver] Порожній або невалідний список сезонів для ${tournament.slug}`,
      );
      return null;
    }

    const match = findMatchingSofascoreSeason(seasons, season);

    if (!match) {
      console.error(
        `[season-resolver] Не знайдено сезон для ${tournament.slug} (шукали під ${season.name}). Доступні: ${seasons
          .slice(0, 5)
          .map((s) => s.year)
          .join(", ")}`,
      );
      return null;
    }

    return { sofascoreSeasonId: match.id, year: match.year };
  } catch (error) {
    console.error(
      `[season-resolver] Помилка отримання сезонів для ${tournament.slug}:`,
      error,
    );
    return null;
  }
}

export async function resolveAndSaveTournamentSeason(
  tournament: Pick<Tournament, "id" | "slug" | "sofascoreId">,
  season: SeasonLookupFields,
) {
  const resolved = await resolveSofascoreSeasonId(tournament, season);
  if (!resolved) return null;

  try {
    return await prisma.tournamentSeason.upsert({
      where: {
        tournamentId_seasonId: {
          tournamentId: tournament.id,
          seasonId: season.id,
        },
      },
      create: {
        tournamentId: tournament.id,
        seasonId: season.id,
        sofascoreSeasonId: resolved.sofascoreSeasonId,
      },
      update: {
        sofascoreSeasonId: resolved.sofascoreSeasonId,
      },
    });
  } catch (error) {
    console.error(
      `[season-resolver] Помилка збереження TournamentSeason для ${tournament.slug}:`,
      error,
    );
    return null;
  }
}
