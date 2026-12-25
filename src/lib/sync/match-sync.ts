import "server-only";
import { TeamContext, MatchStatus, Prisma } from "../../../generated/prisma";
import {
  LOCALES,
  POSTGRES_INT4_MAX,
  SOFASCORE_SYNC_MAX_PAGES,
  SOFASCORE_TEAM_IDS,
  VALID_SLUG_RE,
} from "../constants";
import { revalidatePath } from "next/cache";
import { teamContextSchema } from "../schemas";
import { prisma } from "../prisma";
import { getRapidApiKey, SOFA_FETCH_TIMEOUT_MS } from "../sofascore-config";
import slugify from "slugify";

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

function isSofaNotFoundError(errorField: unknown): boolean {
  if (!isRecord(errorField)) return false;
  if (errorField.code === 404) return true;
  return (
    typeof errorField.message === "string" &&
    errorField.message.trim().toLowerCase() === "not found"
  );
}

function isValidPositiveInt4(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= POSTGRES_INT4_MAX
  );
}

function sanitizeSlug(raw: string, fallback: string): string {
  const normalized = slugify(raw, {
    lower: true,
    strict: true,
    trim: true,
  }).replace(/-+$/g, "");
  return normalized && VALID_SLUG_RE.test(normalized) ? normalized : fallback;
}

function isValidTeamRef(value: unknown): value is SofaScoreTeamRef {
  return (
    isRecord(value) &&
    isValidPositiveInt4(value.id) &&
    typeof value.slug === "string" &&
    value.slug.trim().length > 0 &&
    typeof value.name === "string" &&
    value.name.trim().length > 0
  );
}

function isValidSofaEvent(value: unknown): value is SofaScoreEvent {
  if (!isRecord(value)) return false;
  if (
    !isValidPositiveInt4(value.id) ||
    typeof value.slug !== "string" ||
    value.slug.trim().length === 0 ||
    !isValidPositiveInt4(value.startTimestamp)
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
    !isValidPositiveInt4(value.tournament.uniqueTournament.id) ||
    typeof value.tournament.uniqueTournament.name !== "string" ||
    value.tournament.uniqueTournament.name.trim().length === 0
  ) {
    return false;
  }
  return true;
}

function parseNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= POSTGRES_INT4_MAX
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
      if (response.status === 404) break;
      if (pageIndex === 0) {
        throw new Error(
          `API error fetching ${endpoint}: ${response.status} ${response.statusText}`,
        );
      }
      break;
    }

    const rawJson: unknown = await response.json();
    if (!isRecord(rawJson)) {
      if (pageIndex === 0) {
        throw new Error(`API returned non-object payload for ${endpoint}`);
      }
      break;
    }

    if (rawJson.error) {
      if (isSofaNotFoundError(rawJson.error)) break;
      if (pageIndex === 0) {
        throw new Error(`API returned error payload for ${endpoint}`);
      }
      break;
    }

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
    const teamIdNum = Number(sofascoreTeamId);
    if (!isValidPositiveInt4(teamIdNum)) {
      return {
        success: false,
        error: `Некоректний sofascoreId для команди "${teamContext}".`,
      };
    }

    const activeSeason = await prisma.season.findFirst({
      where: { isActive: true, deletedAt: null },
      orderBy: { startDate: "desc" },
      select: { id: true, name: true, startDate: true, endDate: true },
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
      if (totalPages === 0 && !seasonNotStarted && !seasonEnded) {
        return {
          success: false,
          error: `API не повернув жодного матчу (teamId: ${sofascoreTeamId})`,
        };
      }
      return {
        success: true,
        processed: 0,
        skipped: 0,
        created: 0,
        updated: 0,
        apiRequests: totalPages,
      };
    }

    const { createdCount, updatedCount, skippedCount, tournamentsCreated } =
      await prisma.$transaction(
        async (tx) => {
          let created = 0;
          let updated = 0;
          let skipped = 0;
          let createdTournaments = 0;

          for (const event of allMatches) {
            const matchDate = new Date(event.startTimestamp * 1000);

            if (
              matchDate < activeSeason.startDate ||
              matchDate > seasonEndOfDay
            ) {
              skipped++;
              continue;
            }

            if (
              event.homeTeam.id !== teamIdNum &&
              event.awayTeam.id !== teamIdNum
            ) {
              skipped++;
              continue;
            }

            const sofascoreId = event.id;
            const matchStatus = mapMatchStatus(event.status.type);
            const rawRound = event.roundInfo?.round;
            const round = isValidPositiveInt4(rawRound) ? rawRound : null;
            const homeScore = parseNonNegativeInt(event.homeScore?.current);
            const awayScore = parseNonNegativeInt(event.awayScore?.current);
            const uniqueMatchSlug = `${sanitizeSlug(event.slug, "match")}-${sofascoreId}`;

            const existingMatch = await tx.match.findUnique({
              where: { sofascoreId },
              select: {
                id: true,
                deletedAt: true,
                slug: true,
                date: true,
                startTimestamp: true,
                status: true,
                round: true,
                homeScore: true,
                awayScore: true,
              },
            });

            if (existingMatch) {
              if (existingMatch.deletedAt) {
                skipped++;
                continue;
              }

              const hasChanges =
                existingMatch.slug !== uniqueMatchSlug ||
                existingMatch.date.getTime() !== matchDate.getTime() ||
                existingMatch.startTimestamp !== event.startTimestamp ||
                existingMatch.status !== matchStatus ||
                existingMatch.round !== round ||
                existingMatch.homeScore !== homeScore ||
                existingMatch.awayScore !== awayScore;

              if (hasChanges) {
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
                skipped++;
              }
              continue;
            }

            const isHomeGame = event.homeTeam.id === teamIdNum;
            const opponentData = isHomeGame ? event.awayTeam : event.homeTeam;
            const sofaTournamentId = event.tournament.uniqueTournament.id;
            const baseTournamentSlug = sanitizeSlug(
              event.tournament.slug,
              `tournament-${sofaTournamentId}`,
            );
            const tournamentName = event.tournament.uniqueTournament.name
              .trim()
              .slice(0, 150);

            const sofaOpponentId = opponentData.id;
            const baseOpponentSlug = sanitizeSlug(
              opponentData.slug,
              `opponent-${sofaOpponentId}`,
            );
            const opponentName = opponentData.name.trim().slice(0, 150);

            let tournament = await tx.tournament.findUnique({
              where: { sofascoreId: sofaTournamentId },
              select: { id: true },
            });

            if (!tournament) {
              const bySlug = await tx.tournament.findUnique({
                where: { slug: baseTournamentSlug },
                select: { id: true, sofascoreId: true },
              });

              if (bySlug && bySlug.sofascoreId === null) {
                tournament = await tx.tournament.update({
                  where: { id: bySlug.id },
                  data: { sofascoreId: sofaTournamentId },
                  select: { id: true },
                });
              } else {
                const finalTournamentSlug = bySlug
                  ? `${baseTournamentSlug}-${sofaTournamentId}`
                  : baseTournamentSlug;

                tournament = await tx.tournament.create({
                  data: {
                    slug: finalTournamentSlug,
                    sofascoreId: sofaTournamentId,
                    teamContext,
                    translations: {
                      create: [
                        { language: "uk", name: tournamentName },
                        { language: "en", name: tournamentName },
                      ],
                    },
                  },
                  select: { id: true },
                });
                createdTournaments++;
              }
            }

            let opponent = await tx.opponent.findUnique({
              where: { sofascoreId: sofaOpponentId },
              select: { id: true },
            });

            if (!opponent) {
              const bySlug = await tx.opponent.findUnique({
                where: { slug: baseOpponentSlug },
                select: { id: true, sofascoreId: true },
              });

              if (bySlug && bySlug.sofascoreId === null) {
                opponent = await tx.opponent.update({
                  where: { id: bySlug.id },
                  data: { sofascoreId: sofaOpponentId },
                  select: { id: true },
                });
              } else {
                const finalOpponentSlug = bySlug
                  ? `${baseOpponentSlug}-${sofaOpponentId}`
                  : baseOpponentSlug;

                opponent = await tx.opponent.create({
                  data: {
                    slug: finalOpponentSlug,
                    sofascoreId: sofaOpponentId,
                    logoUrl: `https://img.sofascore.com/api/v1/team/${sofaOpponentId}/image`,
                    translations: {
                      create: [
                        { language: "uk", name: opponentName },
                        { language: "en", name: opponentName },
                      ],
                    },
                  },
                  select: { id: true },
                });
              }
            }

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

          return {
            createdCount: created,
            updatedCount: updated,
            skippedCount: skipped,
            tournamentsCreated: createdTournaments,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10000,
          timeout: 30000,
        },
      );

    if (createdCount > 0 || updatedCount > 0) {
      LOCALES.forEach((locale) => {
        revalidatePath(`/${locale}/admin`);
        revalidatePath(`/${locale}/admin/tournaments/matches`);
        if (tournamentsCreated > 0) {
          revalidatePath(`/${locale}/admin/tournaments/competitions`);
        }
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
