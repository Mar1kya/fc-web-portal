import "server-only";
import { prisma } from "@/lib/prisma";
import { Prisma, EventType, TeamContext } from "../../../generated/prisma";
import { generatePlayerSlug } from "@/lib/utils/slugify";
import {
  mapSofaPosition,
  sofaAvatarUrl,
  sofaBirthDate,
  sofaJerseyNumberToInt,
  SofaRawPlayer,
} from "@/lib/utils/sofascore";
import { getRapidApiKey, SOFA_FETCH_TIMEOUT_MS } from "../sofascore-config";
import { POSTGRES_INT4_MAX, VALID_SLUG_RE } from "../constants";
import { entityIdSchema } from "../schemas";

type SofaPlayerItem = {
  substitute: boolean;
  player: {
    id: number;
    name: string;
    position: string;
    jerseyNumber: string;
  };
};

type SofaIncidentItem = {
  incidentType: string;
  incidentClass?: string;
  isHome: boolean;
  time: number;
  playerIn?: { id: number; name: string };
  playerOut?: { id: number; name: string };
  player?: { id: number; name: string };
  assist1?: { id: number; name: string };
};

type PlayerIdMap = Map<number, string>;

function isValidSofaId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= POSTGRES_INT4_MAX
  );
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

function isValidSofaPlayerItem(value: unknown): value is SofaPlayerItem {
  if (typeof value !== "object" || value === null || !("player" in value)) {
    return false;
  }
  const { player } = value;
  return (
    typeof player === "object" &&
    player !== null &&
    "id" in player &&
    isValidSofaId(player.id) &&
    "name" in player &&
    typeof player.name === "string" &&
    player.name.trim().length > 0
  );
}

function parseSafeScore(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

function normalizeMinute(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.min(150, Math.max(1, Math.trunc(value)));
}

async function fetchSofaMatchDetails(
  sofascoreId: number,
  endpointPath: string,
) {
  const apiKey = getRapidApiKey();
  const response = await fetch(
    `https://sofascore.p.rapidapi.com/matches/${endpointPath}?matchId=${sofascoreId}`,
    {
      headers: {
        "x-rapidapi-host": "sofascore.p.rapidapi.com",
        "x-rapidapi-key": apiKey,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(SOFA_FETCH_TIMEOUT_MS),
    },
  );

  if (!response.ok) return null;
  return response.json();
}

async function fetchSofaPlayerProfile(
  playerId: number,
): Promise<SofaRawPlayer | null> {
  try {
    const apiKey = getRapidApiKey();
    const response = await fetch(
      `https://sofascore.p.rapidapi.com/players/get-info?playerId=${playerId}`,
      {
        headers: {
          "x-rapidapi-host": "sofascore.p.rapidapi.com",
          "x-rapidapi-key": apiKey,
        },
        cache: "no-store",
        signal: AbortSignal.timeout(SOFA_FETCH_TIMEOUT_MS),
      },
    );

    if (!response.ok) return null;
    const data = await response.json();
    const p = data?.player;
    if (
      !p ||
      !isValidSofaId(p.id) ||
      typeof p.name !== "string" ||
      !p.name.trim()
    ) {
      return null;
    }

    const rawHeight =
      typeof p.height === "number" &&
      Number.isInteger(p.height) &&
      p.height >= 100 &&
      p.height <= 250
        ? p.height
        : null;

    return {
      id: p.id,
      name: p.name.trim(),
      position: typeof p.position === "string" ? p.position : null,
      jerseyNumber: p.jerseyNumber ?? null,
      height: rawHeight,
      dateOfBirthTimestamp:
        typeof p.dateOfBirthTimestamp === "number" &&
        Number.isFinite(p.dateOfBirthTimestamp)
          ? p.dateOfBirthTimestamp
          : null,
      country: p.country ?? null,
    };
  } catch (err) {
    console.error(`Не вдалося отримати профіль гравця ${playerId}:`, err);
    return null;
  }
}

function slugifyPlayerName(name: string, number: number): string {
  return generatePlayerSlug(name, number);
}

async function generateUniquePlayerSlug(
  name: string,
  number: number,
  sofascoreId: number,
): Promise<string> {
  const generated = slugifyPlayerName(name, number).trim();
  const base =
    generated && VALID_SLUG_RE.test(generated)
      ? generated
      : `player-${sofascoreId}`;

  for (let attempt = 1; attempt <= 20; attempt++) {
    const candidate = attempt === 1 ? base : `${base}-${attempt}`;
    const existing = await prisma.player.findUnique({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
  }

  return `player-${sofascoreId}`;
}

async function ensurePlayersExist(
  sofaPlayers: Iterable<SofaRawPlayer>,
  matchTeamContext: TeamContext,
): Promise<PlayerIdMap> {
  const playersList = Array.from(sofaPlayers);
  const playerMap: PlayerIdMap = new Map();
  if (playersList.length === 0) return playerMap;

  const existingPlayers = await prisma.player.findMany({
    where: { sofascoreId: { in: playersList.map((p) => p.id) } },
    select: {
      id: true,
      sofascoreId: true,
      number: true,
      position: true,
      deletedAt: true,
    },
  });

  const existingBySofaId = new Map(
    existingPlayers
      .filter(
        (p): p is typeof p & { sofascoreId: number } => p.sofascoreId !== null,
      )
      .map((p): [number, typeof p] => [p.sofascoreId, p]),
  );

  for (const sofaPlayer of playersList) {
    const existing = existingBySofaId.get(sofaPlayer.id);
    const jerseyNumber = sofaJerseyNumberToInt(sofaPlayer.jerseyNumber);
    const position = sofaPlayer.position
      ? mapSofaPosition(sofaPlayer.position)
      : null;

    if (existing) {
      if (existing.deletedAt) continue;

      const patch: Prisma.PlayerUpdateInput = {};
      if (
        jerseyNumber !== null &&
        jerseyNumber > 0 &&
        jerseyNumber !== existing.number
      ) {
        patch.number = jerseyNumber;
      }
      if (position !== null && position !== existing.position) {
        patch.position = position;
      }

      if (Object.keys(patch).length > 0) {
        await prisma.player.update({
          where: { id: existing.id },
          data: patch,
          select: { id: true },
        });
      }

      playerMap.set(sofaPlayer.id, existing.id);
      continue;
    }

    let enriched = sofaPlayer;
    if (jerseyNumber === null || !sofaPlayer.position) {
      const fetched = await fetchSofaPlayerProfile(sofaPlayer.id);
      if (fetched) {
        enriched = { ...fetched, name: sofaPlayer.name || fetched.name };
      }
    }

    const finalName = (enriched.name || sofaPlayer.name).trim();
    const finalNumber = sofaJerseyNumberToInt(enriched.jerseyNumber) ?? 0;
    const finalPosition = mapSofaPosition(enriched.position);
    const slug = await generateUniquePlayerSlug(
      finalName,
      finalNumber,
      sofaPlayer.id,
    );

    const playerCreateData = {
      sofascoreId: sofaPlayer.id,
      number: finalNumber,
      position: finalPosition,
      teamContext: matchTeamContext,
      height: enriched.height ?? null,
      birthDate: sofaBirthDate(enriched.dateOfBirthTimestamp),
      nationality: enriched.country?.alpha3?.trim().slice(0, 10) ?? null,
      avatar: sofaAvatarUrl(sofaPlayer.id),
      translations: {
        create: [
          { language: "uk", name: finalName },
          { language: "en", name: finalName },
        ],
      },
    };

    try {
      const created = await prisma.player.create({
        data: { slug, ...playerCreateData },
        select: { id: true },
      });
      playerMap.set(sofaPlayer.id, created.id);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const raced = await prisma.player.findUnique({
          where: { sofascoreId: sofaPlayer.id },
          select: { id: true, deletedAt: true },
        });
        if (raced) {
          if (!raced.deletedAt) {
            playerMap.set(sofaPlayer.id, raced.id);
          }
          continue;
        }

        const fallbackSlug = `player-${sofaPlayer.id}`;
        if (slug !== fallbackSlug) {
          try {
            const retried = await prisma.player.create({
              data: { slug: fallbackSlug, ...playerCreateData },
              select: { id: true },
            });
            playerMap.set(sofaPlayer.id, retried.id);
            continue;
          } catch (retryErr) {
            console.error(
              `[match-details] Повторне створення гравця ${finalName} (${sofaPlayer.id}) не вдалося:`,
              retryErr,
            );
            continue;
          }
        }
      }
      console.error(
        `Не вдалося автостворити гравця ${finalName} (${sofaPlayer.id}):`,
        err,
      );
    }
  }

  return playerMap;
}

export async function processMatchSync(matchDbId: string) {
  const parsedMatchId = entityIdSchema.safeParse(matchDbId);
  if (!parsedMatchId.success) {
    return {
      success: false,
      error: "Некоректний ідентифікатор матчу.",
    };
  }
  const validMatchId = parsedMatchId.data;

  try {
    const match = await prisma.match.findUnique({
      where: { id: validMatchId },
      select: {
        id: true,
        deletedAt: true,
        sofascoreId: true,
        isHomeGame: true,
        teamContext: true,
      },
    });

    if (!match || match.deletedAt || !match.sofascoreId) {
      return {
        success: false,
        error: "Матч не знайдено або відсутній ідентифікатор синхронізації.",
      };
    }

    const [lineupsData, incidentsData, defaultData] = await Promise.all([
      fetchSofaMatchDetails(match.sofascoreId, "get-lineups"),
      fetchSofaMatchDetails(match.sofascoreId, "get-incidents"),
      fetchSofaMatchDetails(match.sofascoreId, "detail"),
    ]);

    if (!lineupsData || !incidentsData || !defaultData || !defaultData.event) {
      return {
        success: false,
        error: "Не вдалося отримати дані матчу із зовнішнього API.",
      };
    }

    const eventDetails = defaultData.event;
    const stadiumName =
      eventDetails?.venue?.stadium?.name || eventDetails?.venue?.name || null;
    const homeCoach = eventDetails?.homeTeam?.manager?.name || null;
    const awayCoach = eventDetails?.awayTeam?.manager?.name || null;
    const liveHomeScore =
      parseSafeScore(eventDetails?.homeScore?.current) ??
      parseSafeScore(eventDetails?.homeScore?.display);
    const liveAwayScore =
      parseSafeScore(eventDetails?.awayScore?.current) ??
      parseSafeScore(eventDetails?.awayScore?.display);

    const incidents: SofaIncidentItem[] = Array.isArray(incidentsData.incidents)
      ? incidentsData.incidents.filter(
          (item: unknown): item is SofaIncidentItem =>
            typeof item === "object" &&
            item !== null &&
            "incidentType" in item &&
            typeof item.incidentType === "string",
        )
      : [];
    const isOurHomeGame = match.isHomeGame;

    const ourTeamLineupRaw =
      lineupsData.home && lineupsData.away
        ? isOurHomeGame
          ? lineupsData.home
          : lineupsData.away
        : null;
    const opponentLineupRaw =
      lineupsData.home && lineupsData.away
        ? isOurHomeGame
          ? lineupsData.away
          : lineupsData.home
        : null;

    const ourLineupPlayers: SofaPlayerItem[] = Array.isArray(
      ourTeamLineupRaw?.players,
    )
      ? ourTeamLineupRaw.players.filter(isValidSofaPlayerItem)
      : [];
    const opponentLineupPlayers: SofaPlayerItem[] = Array.isArray(
      opponentLineupRaw?.players,
    )
      ? opponentLineupRaw.players.filter(isValidSofaPlayerItem)
      : [];

    if (
      ourLineupPlayers.length === 0 &&
      opponentLineupPlayers.length === 0 &&
      incidents.length === 0
    ) {
      return {
        success: false,
        error: "Зовнішній API повернув порожні склади та події матчу.",
      };
    }

    const ourSofaPlayersById = new Map<number, SofaRawPlayer>();

    ourLineupPlayers.forEach((p) => {
      ourSofaPlayersById.set(p.player.id, p.player);
    });

    incidents.forEach((inc) => {
      const isOwnGoal =
        inc.incidentType === "goal" && inc.incidentClass === "ownGoal";
      const isOpponentIncident = isOwnGoal
        ? inc.isHome === match.isHomeGame
        : inc.isHome !== match.isHomeGame;

      if (isOpponentIncident) return;

      const addIfMissing = (
        player: { id: number; name: string } | undefined,
      ) => {
        if (
          !player ||
          !isValidSofaId(player.id) ||
          typeof player.name !== "string" ||
          !player.name.trim()
        ) {
          return;
        }
        if (ourSofaPlayersById.has(player.id)) return;
        ourSofaPlayersById.set(player.id, {
          id: player.id,
          name: player.name.trim(),
          position: null,
          jerseyNumber: null,
        });
      };

      addIfMissing(inc.playerIn);
      addIfMissing(inc.playerOut);
      addIfMissing(inc.player);
      if (!isOwnGoal) {
        addIfMissing(inc.assist1);
      }
    });

    const playerMap = await ensurePlayersExist(
      ourSofaPlayersById.values(),
      match.teamContext,
    );

    const syncStatus = await prisma.$transaction(
      async (tx) => {
        const stillActive = await tx.match.findFirst({
          where: { id: validMatchId, deletedAt: null },
          select: { id: true },
        });
        if (!stillActive) {
          return "deleted" as const;
        }

        await tx.matchEvent.deleteMany({ where: { matchId: validMatchId } });
        await tx.matchLineup.deleteMany({ where: { matchId: validMatchId } });

        const opponentPlayersJSON = opponentLineupPlayers.map((p) => ({
          name: p.player.name,
          position: p.player.position ?? null,
          number: p.player.jerseyNumber ?? null,
          isStarter: !p.substitute,
        }));

        const lineupByPlayerId = new Map<
          string,
          {
            matchId: string;
            playerId: string;
            isStarter: boolean;
            played: boolean;
          }
        >();

        for (const item of ourLineupPlayers) {
          const playerDbId = playerMap.get(item.player.id);
          if (!playerDbId) continue;

          lineupByPlayerId.set(playerDbId, {
            matchId: validMatchId,
            playerId: playerDbId,
            isStarter: !item.substitute,
            played: !item.substitute,
          });
        }

        const eventsToCreate: Prisma.MatchEventCreateManyInput[] = [];

        const pushEvent = (
          type: EventType,
          rawMinute: unknown,
          playerIdDb: string | null,
          customName: string,
          isOpponent: boolean,
        ) => {
          eventsToCreate.push({
            matchId: validMatchId,
            type,
            minute: normalizeMinute(rawMinute),
            isOpponent,
            playerId: playerIdDb,
            customPlayerName: playerIdDb
              ? extractGoalModifier(customName)
              : customName || null,
          });
        };

        for (const incident of incidents) {
          if (incident.incidentType === "substitution") {
            const isOpponentSub = incident.isHome !== match.isHomeGame;

            if (incident.playerIn) {
              const playerInDbId =
                typeof incident.playerIn.id === "number"
                  ? playerMap.get(incident.playerIn.id) || null
                  : null;

              if (!isOpponentSub && playerInDbId) {
                const lineupEntry = lineupByPlayerId.get(playerInDbId);
                if (lineupEntry) lineupEntry.played = true;
              }

              pushEvent(
                EventType.SUBSTITUTION_IN,
                incident.time,
                isOpponentSub ? null : playerInDbId,
                incident.playerIn.name || "",
                isOpponentSub,
              );
            }

            if (incident.playerOut) {
              const playerOutDbId =
                typeof incident.playerOut.id === "number"
                  ? playerMap.get(incident.playerOut.id) || null
                  : null;

              pushEvent(
                EventType.SUBSTITUTION_OUT,
                incident.time,
                isOpponentSub ? null : playerOutDbId,
                incident.playerOut.name || "",
                isOpponentSub,
              );
            }
            continue;
          }

          let eventType: EventType | null = null;
          let isOpponentEvent = incident.isHome !== match.isHomeGame;
          let playerName = incident.player?.name || "";

          if (incident.incidentType === "goal") {
            eventType = EventType.GOAL;

            if (incident.incidentClass === "ownGoal") {
              playerName += " (OG)";
              isOpponentEvent = !isOpponentEvent;
            } else if (incident.incidentClass === "penalty") {
              playerName += " (Pen.)";
            }

            const playerDbId =
              typeof incident.player?.id === "number"
                ? playerMap.get(incident.player.id) || null
                : null;

            pushEvent(
              eventType,
              incident.time,
              isOpponentEvent ? null : playerDbId,
              playerName,
              isOpponentEvent,
            );

            if (incident.assist1 && incident.incidentClass !== "ownGoal") {
              const assistDbId =
                typeof incident.assist1.id === "number"
                  ? playerMap.get(incident.assist1.id) || null
                  : null;

              pushEvent(
                EventType.ASSIST,
                incident.time,
                isOpponentEvent ? null : assistDbId,
                incident.assist1.name || "",
                isOpponentEvent,
              );
            }
            continue;
          } else if (
            incident.incidentType === "card" &&
            incident.incidentClass === "yellow"
          ) {
            eventType = EventType.YELLOW_CARD;
          } else if (
            incident.incidentType === "card" &&
            (incident.incidentClass === "red" ||
              incident.incidentClass === "yellowRed")
          ) {
            eventType = EventType.RED_CARD;
          }

          if (eventType) {
            const playerDbId =
              typeof incident.player?.id === "number"
                ? playerMap.get(incident.player.id) || null
                : null;

            pushEvent(
              eventType,
              incident.time,
              isOpponentEvent ? null : playerDbId,
              playerName,
              isOpponentEvent,
            );
          }
        }

        if (lineupByPlayerId.size > 0) {
          await tx.matchLineup.createMany({
            data: Array.from(lineupByPlayerId.values()),
          });
        }

        if (eventsToCreate.length > 0) {
          await tx.matchEvent.createMany({
            data: eventsToCreate,
          });
        }

        await tx.match.update({
          where: { id: validMatchId },
          data: {
            isDetailsSynced: true,
            opponentLineup: opponentPlayersJSON,
            stadium: stadiumName,
            homeCoachName: homeCoach,
            awayCoachName: awayCoach,
            ...(liveHomeScore !== null && { homeScore: liveHomeScore }),
            ...(liveAwayScore !== null && { awayScore: liveAwayScore }),
          },
          select: { id: true },
        });

        return "synced" as const;
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5000,
        timeout: 20000,
      },
    );

    if (syncStatus === "deleted") {
      return {
        success: false,
        error: "Матч було видалено під час синхронізації.",
      };
    }

    return { success: true };
  } catch (error: unknown) {
    console.error(`Match sync failed for ${validMatchId}:`, error);
    return {
      success: false,
      error: "Помилка синхронізації деталей матчу.",
    };
  }
}

function extractGoalModifier(customName: string): string | null {
  if (customName.includes("(OG)")) return "(OG)";
  if (customName.includes("(Pen.)")) return "(Pen.)";
  return null;
}
