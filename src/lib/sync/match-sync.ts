import "server-only";
import { TeamContext, MatchStatus } from "../../../generated/prisma";
import {
  LOCALES,
  SOFASCORE_SYNC_MAX_PAGES,
  SOFASCORE_TEAM_IDS,
} from "../constants";
import { revalidatePath } from "next/cache";
import { teamContextSchema } from "../schemas";
import { prisma } from "../prisma";
import { getRapidApiKey, SOFA_FETCH_TIMEOUT_MS } from "../sofascore-config";

type SeasonBounds = { startDate: Date; endDate: Date };

type SofaScoreTeamRef = {
  id: number;
  slug: string;
  name: string;
};

type SofaScoreEvent = {
  id: number;
  slug: string;
  startTimestamp: number;
  homeTeam: SofaScoreTeamRef;
  awayTeam: SofaScoreTeamRef;
  status: { type: string };
  roundInfo?: { round?: number };
  homeScore?: { current?: number };
  awayScore?: { current?: number };
  tournament: {
    slug: string;
    uniqueTournament: { id: number; name: string };
  };
};

type SofaScorePageResponse = {
  events?: SofaScoreEvent[];
  hasNextPage?: boolean;
  error?: unknown;
};

export type MatchSyncResult =
  | {
      success: true;
      processed: number;
      skipped: number;
      created: number;
      updated: number;
      apiRequests: number;
    }
  | {
      success: false;
      error: string;
    };

const mapMatchStatus = (sofaStatus: string): MatchStatus => {
  switch (sofaStatus) {
    case "finished":
      return MatchStatus.FINISHED;
    case "notstarted":
      return MatchStatus.SCHEDULED;
    case "inprogress":
      return MatchStatus.LIVE;
    case "postponed":
      return MatchStatus.POSTPONED;
    case "canceled":
      return MatchStatus.CANCELED;
    default:
      return MatchStatus.SCHEDULED;
  }
};

function getSeasonEndOfDay(endDate: Date): Date {
  const maxDate = new Date(endDate);
  maxDate.setUTCHours(23, 59, 59, 999);
  return maxDate;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isValidTeamRef(value: unknown): value is SofaScoreTeamRef {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    typeof value.slug === "string" &&
    value.slug.trim().length > 0 &&
    typeof value.name === "string" &&
    value.name.trim().length > 0
  );
}

function isValidSofaEvent(value: unknown): value is SofaScoreEvent {
  if (!isRecord(value)) return false;
  if (
    typeof value.id !== "number" ||
    typeof value.slug !== "string" ||
    value.slug.trim().length === 0 ||
    typeof value.startTimestamp !== "number" ||
    !Number.isFinite(value.startTimestamp)
  ) {
    return false;
  }
  if (!isValidTeamRef(value.homeTeam) || !isValidTeamRef(value.awayTeam)) {
    return false;
  }
  if (!isRecord(value.status) || typeof value.status.type !== "string") {
    return false;
  }
  if (
    !isRecord(value.tournament) ||
    typeof value.tournament.slug !== "string" ||
    value.tournament.slug.trim().length === 0 ||
    !isRecord(value.tournament.uniqueTournament) ||
    typeof value.tournament.uniqueTournament.id !== "number" ||
    typeof value.tournament.uniqueTournament.name !== "string" ||
    value.tournament.uniqueTournament.name.trim().length === 0
  ) {
    return false;
  }
  return true;
}

function parseNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

async function fetchMatchesFromSofaScore(
  endpoint: "get-last-matches" | "get-next-matches",
  sofascoreTeamId: string,
  season: SeasonBounds,
) {
  const collected: SofaScoreEvent[] = [];

  const minDate = new Date(season.startDate);
  const maxDate = getSeasonEndOfDay(season.endDate);

  let pagesFetched = 0;
  const apiKey = getRapidApiKey();

  for (let pageIndex = 0; pageIndex < SOFASCORE_SYNC_MAX_PAGES; pageIndex++) {
    const response = await fetch(
      `https://sofascore.p.rapidapi.com/teams/${endpoint}?teamId=${sofascoreTeamId}&pageIndex=${pageIndex}`,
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
      if (pageIndex === 0) {
        throw new Error(
          `API error fetching ${endpoint}: ${response.statusText}`,
        );
      }
      break;
    }

    const rawJson: unknown = await response.json();
    if (!isRecord(rawJson) || rawJson.error) break;

    const rawEvents = Array.isArray(rawJson.events) ? rawJson.events : [];
    if (rawEvents.length === 0) break;

    pagesFetched++;

    const events = rawEvents.filter(isValidSofaEvent);
    if (events.length === 0) {
      if (rawJson.hasNextPage !== true) break;
      continue;
    }

    const timestamps = events.map((e) => e.startTimestamp * 1000);
    const pageOldest = new Date(Math.min(...timestamps));
    const pageNewest = new Date(Math.max(...timestamps));

    collected.push(
      ...events.filter((e) => {
        const d = new Date(e.startTimestamp * 1000);
        return d >= minDate && d <= maxDate;
      }),
    );

    if (rawJson.hasNextPage !== true) break;

    if (endpoint === "get-last-matches" && pageOldest <= minDate) break;

    if (endpoint === "get-next-matches" && pageNewest >= maxDate) break;
  }

  return { events: collected, pagesFetched };
}

export async function executeMatchSync(
  rawTeamContext: TeamContext = TeamContext.MAIN_TEAM,
): Promise<MatchSyncResult> {
  const parsedContext = teamContextSchema.safeParse(rawTeamContext);
  if (!parsedContext.success) {
    return { success: false, error: "Некоректний контекст команди." };
  }

  const teamContext = parsedContext.data;
  const sofascoreTeamId = Object.hasOwn(SOFASCORE_TEAM_IDS, teamContext)
    ? SOFASCORE_TEAM_IDS[teamContext]
    : undefined;

  if (!sofascoreTeamId) {
    return {
      success: false,
      error: `Для команди "${teamContext}" не задано sofascoreId у SOFASCORE_TEAM_IDS.`,
    };
  }

  try {
    const activeSeason = await prisma.season.findFirst({
      where: { isActive: true, deletedAt: null },
    });

    if (!activeSeason) {
      return { success: false, error: "Не знайдено активного сезону в базі." };
    }

    const seasonEndOfDay = getSeasonEndOfDay(activeSeason.endDate);
    const now = new Date();
    const seasonEnded = seasonEndOfDay < now;
    const seasonNotStarted = new Date(activeSeason.startDate) > now;

    const past = seasonNotStarted
      ? { events: [], pagesFetched: 0 }
      : await fetchMatchesFromSofaScore(
          "get-last-matches",
          sofascoreTeamId,
          activeSeason,
        );

    const future = seasonEnded
      ? { events: [], pagesFetched: 0 }
      : await fetchMatchesFromSofaScore(
          "get-next-matches",
          sofascoreTeamId,
          activeSeason,
        );

    const rawMatches = [...past.events, ...future.events];
    const totalPages = past.pagesFetched + future.pagesFetched;
    const uniqueMatchesMap = new Map<number, SofaScoreEvent>();
    for (const match of rawMatches) {
      uniqueMatchesMap.set(match.id, match);
    }
    const allMatches = Array.from(uniqueMatchesMap.values());

    if (allMatches.length === 0) {
      return {
        success: false,
        error:
          totalPages === 0
            ? `API не повернув жодного матчу (teamId: ${sofascoreTeamId})`
            : `Переглянуто ${totalPages} стор., але жодного матчу в межах сезону ${activeSeason.name} (${activeSeason.startDate.toISOString().slice(0, 10)} – ${activeSeason.endDate.toISOString().slice(0, 10)})`,
      };
    }

    const { createdCount, updatedCount, skippedCount } =
      await prisma.$transaction(
        async (tx) => {
          let created = 0;
          let updated = 0;
          let skipped = 0;

          for (const event of allMatches) {
            const matchDate = new Date(event.startTimestamp * 1000);

            if (
              matchDate < activeSeason.startDate ||
              matchDate > seasonEndOfDay
            ) {
              skipped++;
              continue;
            }

            const isHomeGame =
              Number(event.homeTeam.id) === Number(sofascoreTeamId);
            const opponentData = isHomeGame ? event.awayTeam : event.homeTeam;
            const tournamentSlug = event.tournament.slug.trim();
            const tournamentName =
              event.tournament.uniqueTournament.name.trim();
            const opponentSlug = opponentData.slug.trim();
            const opponentName = opponentData.name.trim();

            let tournament = await tx.tournament.findFirst({
              where: {
                OR: [
                  { sofascoreId: event.tournament.uniqueTournament.id },
                  { slug: tournamentSlug },
                ],
              },
              select: { id: true, sofascoreId: true },
            });

            if (!tournament) {
              tournament = await tx.tournament.create({
                data: {
                  slug: tournamentSlug,
                  sofascoreId: event.tournament.uniqueTournament.id,
                  teamContext,
                  translations: {
                    create: [
                      { language: "uk", name: tournamentName },
                      { language: "en", name: tournamentName },
                    ],
                  },
                },
                select: { id: true, sofascoreId: true },
              });
            } else if (tournament.sofascoreId === null) {
              tournament = await tx.tournament.update({
                where: { id: tournament.id },
                data: { sofascoreId: event.tournament.uniqueTournament.id },
                select: { id: true, sofascoreId: true },
              });
            }

            let opponent = await tx.opponent.findFirst({
              where: {
                OR: [{ sofascoreId: opponentData.id }, { slug: opponentSlug }],
              },
              select: { id: true, sofascoreId: true },
            });

            if (!opponent) {
              opponent = await tx.opponent.create({
                data: {
                  slug: opponentSlug,
                  sofascoreId: opponentData.id,
                  logoUrl: `https://img.sofascore.com/api/v1/team/${opponentData.id}/image`,
                  translations: {
                    create: [
                      { language: "uk", name: opponentName },
                      { language: "en", name: opponentName },
                    ],
                  },
                },
                select: { id: true, sofascoreId: true },
              });
            } else if (opponent.sofascoreId === null) {
              opponent = await tx.opponent.update({
                where: { id: opponent.id },
                data: { sofascoreId: opponentData.id },
                select: { id: true, sofascoreId: true },
              });
            }

            const sofascoreId = event.id;
            const matchStatus = mapMatchStatus(event.status.type);
            const rawRound = event.roundInfo?.round;
            const round =
              typeof rawRound === "number" &&
              Number.isInteger(rawRound) &&
              rawRound >= 1
                ? rawRound
                : null;
            const homeScore = parseNonNegativeInt(event.homeScore?.current);
            const awayScore = parseNonNegativeInt(event.awayScore?.current);
            const uniqueMatchSlug = `${event.slug.trim()}-${sofascoreId}`;

            const existingMatch = await tx.match.findUnique({
              where: { sofascoreId },
              select: { id: true, deletedAt: true },
            });

            if (existingMatch) {
              if (existingMatch.deletedAt) {
                skipped++;
                continue;
              }
              await tx.match.update({
                where: { id: existingMatch.id },
                data: {
                  slug: uniqueMatchSlug,
                  date: matchDate,
                  startTimestamp: event.startTimestamp,
                  status: matchStatus,
                  round,
                  homeScore,
                  awayScore,
                },
                select: { id: true },
              });
              updated++;
            } else {
              await tx.match.create({
                data: {
                  slug: uniqueMatchSlug,
                  sofascoreId,
                  date: matchDate,
                  startTimestamp: event.startTimestamp,
                  status: matchStatus,
                  round,
                  isHomeGame,
                  homeScore,
                  awayScore,
                  teamContext,
                  seasonId: activeSeason.id,
                  tournamentId: tournament.id,
                  opponentId: opponent.id,
                },
                select: { id: true },
              });
              created++;
            }
          }

          return {
            createdCount: created,
            updatedCount: updated,
            skippedCount: skipped,
          };
        },
        { maxWait: 10000, timeout: 30000 },
      );

    if (createdCount > 0 || updatedCount > 0) {
      LOCALES.forEach((locale) => {
        revalidatePath(`/${locale}/admin`);
        revalidatePath(`/${locale}/admin/tournaments/matches`);
        revalidatePath(`/${locale}/matches`, "layout");
        revalidatePath(`/${locale}`);
      });
    }

    return {
      success: true,
      processed: allMatches.length,
      skipped: skippedCount,
      created: createdCount,
      updated: updatedCount,
      apiRequests: totalPages,
    };
  } catch (error: unknown) {
    console.error("Sync Matches Error:", error, "teamContext:", teamContext);
    return { success: false, error: "Помилка синхронізації матчів." };
  }
}
