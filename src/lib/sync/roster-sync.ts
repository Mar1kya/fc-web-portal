import "server-only";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { PlayerPosition, Prisma, TeamContext } from "../../../generated/prisma";
import {
  LOCALES,
  SOFASCORE_TEAM_IDS,
  TEAM_CONTEXT_PRIORITY,
  VALID_SLUG_RE,
} from "@/lib/constants";
import { sofascoreSquadItemSchema, teamContextSchema } from "@/lib/schemas";
import { getRapidApiKey, SOFA_FETCH_TIMEOUT_MS } from "@/lib/sofascore-config";
import { generatePlayerSlug } from "@/lib/utils/slugify";

export type SyncRosterResult =
  | {
      success: true;
      created: number;
      updated: number;
      removed: number;
    }
  | {
      success: false;
      message: string;
    };

const MIN_EXISTING_FOR_DROP_GUARD = 10;
const MIN_RETENTION_RATIO = 0.5;

const mapPosition = (positionCode?: string | null): PlayerPosition => {
  switch (positionCode) {
    case "G":
      return PlayerPosition.GOALKEEPER;
    case "D":
      return PlayerPosition.DEFENDER;
    case "M":
      return PlayerPosition.MIDFIELDER;
    case "F":
      return PlayerPosition.FORWARD;
    default:
      return PlayerPosition.MIDFIELDER;
  }
};

function parseJerseyNumber(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const num = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < 0 || num > 99) return 0;
  return num;
}

function parseBirthDateTimestamp(ts: number | null | undefined): Date | null {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return null;
  const parsed = new Date(ts * 1000);
  if (Number.isNaN(parsed.getTime())) return null;
  const year = parsed.getUTCFullYear();
  if (year < 1920 || parsed.getTime() > Date.now()) return null;
  return parsed;
}

async function resolveUniqueSyncedSlug(
  tx: Prisma.TransactionClient,
  name: string,
  number: number,
  sofascoreId: number,
): Promise<string> {
  const generated = generatePlayerSlug(name, number).trim();
  const baseSlug =
    generated && VALID_SLUG_RE.test(generated)
      ? generated
      : `player-${sofascoreId}`;

  const existing = await tx.player.findUnique({
    where: { slug: baseSlug },
    select: { id: true },
  });
  if (!existing) return baseSlug;

  const suffixed = `${baseSlug}-${sofascoreId}`;
  const existingSuffixed = await tx.player.findUnique({
    where: { slug: suffixed },
    select: { id: true },
  });
  if (!existingSuffixed) return suffixed;

  return `player-${sofascoreId}`;
}

export function revalidatePlayerPaths(
  slugs: Array<string | null | undefined> = [],
) {
  const playerSlugs = Array.from(
    new Set(
      slugs
        .filter((slug): slug is string => typeof slug === "string")
        .map((slug) => slug.trim())
        .filter(Boolean),
    ),
  );

  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin`);
    revalidatePath(`/${locale}/admin/team`);
    revalidatePath(`/${locale}/admin/team/players`);
    revalidatePath(`/${locale}/team`);
    revalidatePath(`/${locale}/shop/player`);
    revalidatePath(`/${locale}/matches`, "layout");

    playerSlugs.forEach((slug) => {
      revalidatePath(`/${locale}/team/${slug}`);
      revalidatePath(`/${locale}/shop/player/${slug}`);
    });
  });
}

export async function executeRosterSync(
  rawTeamContext: TeamContext = TeamContext.MAIN_TEAM,
): Promise<SyncRosterResult> {
  const parsedContext = teamContextSchema.safeParse(rawTeamContext);
  if (!parsedContext.success) {
    return {
      success: false,
      message: "Некоректний контекст команди.",
    };
  }

  const teamContext = parsedContext.data;
  const sofascoreTeamId = Object.hasOwn(SOFASCORE_TEAM_IDS, teamContext)
    ? SOFASCORE_TEAM_IDS[teamContext]
    : undefined;

  if (!sofascoreTeamId) {
    return {
      success: false,
      message: `Для команди "${teamContext}" не задано sofascoreId. Заповніть SOFASCORE_TEAM_IDS.`,
    };
  }

  try {
    const apiKey = getRapidApiKey();
    const response = await fetch(
      `https://sofascore.p.rapidapi.com/teams/get-squad?teamId=${sofascoreTeamId}`,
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
        `[roster-sync] HTTP ${response.status} для ${teamContext} (teamId=${sofascoreTeamId})`,
      );
      return {
        success: false,
        message: "Помилка API при отриманні складу.",
      };
    }

    const rawData: unknown = await response.json();
    const rawPlayers: unknown[] =
      typeof rawData === "object" &&
      rawData !== null &&
      "players" in rawData &&
      Array.isArray(rawData.players)
        ? rawData.players
        : [];

    const dedupedPlayers = new Map<
      number,
      ReturnType<typeof sofascoreSquadItemSchema.parse>["player"]
    >();

    for (const item of rawPlayers) {
      const parsed = sofascoreSquadItemSchema.safeParse(item);
      if (parsed.success && !dedupedPlayers.has(parsed.data.player.id)) {
        dedupedPlayers.set(parsed.data.player.id, parsed.data.player);
      }
    }

    const validPlayers = Array.from(dedupedPlayers.values());

    if (validPlayers.length === 0) {
      console.error(
        `[roster-sync] Порожній або невалідний склад для ${teamContext}: ${JSON.stringify(rawData).slice(0, 300)}`,
      );
      return {
        success: false,
        message: "Гравців не знайдено або відповідь API некоректна.",
      };
    }

    const currentSquadSofaIds = Array.from(dedupedPlayers.keys());

    const { createdCount, updatedCount, removedCount, affectedSlugs } =
      await prisma.$transaction(
        async (tx) => {
          let created = 0;
          let updated = 0;
          let removed = 0;
          const slugs: string[] = [];

          const [activeSyncedCount, existingPlayers] = await Promise.all([
            tx.player.count({
              where: {
                teamContext,
                deletedAt: null,
                sofascoreId: { not: null },
              },
            }),
            tx.player.findMany({
              where: { sofascoreId: { in: currentSquadSofaIds } },
              select: {
                id: true,
                sofascoreId: true,
                slug: true,
                number: true,
                position: true,
                height: true,
                birthDate: true,
                nationality: true,
                avatar: true,
                isManualAvatar: true,
                teamContext: true,
                deletedAt: true,
              },
            }),
          ]);

          const existingBySofaId = new Map(
            existingPlayers
              .filter(
                (p): p is typeof p & { sofascoreId: number } =>
                  p.sofascoreId !== null,
              )
              .map((p): [number, typeof p] => [p.sofascoreId, p]),
          );

          for (const playerData of validPlayers) {
            const sofascoreId = playerData.id;
            const name = playerData.name;
            const position = mapPosition(playerData.position);
            const number = parseJerseyNumber(playerData.jerseyNumber);
            const height = playerData.height ?? null;
            const birthDate = parseBirthDateTimestamp(
              playerData.dateOfBirthTimestamp,
            );
            const nationality = playerData.country?.alpha3 ?? null;
            const avatar = `https://img.sofascore.com/api/v1/player/${sofascoreId}/image`;

            const existingPlayer = existingBySofaId.get(sofascoreId);

            if (existingPlayer) {
              const resolvedNumber =
                number > 0 ? number : existingPlayer.number;
              const newAvatar = !existingPlayer.isManualAvatar
                ? avatar
                : existingPlayer.avatar;

              const isBeingRestored = existingPlayer.deletedAt !== null;
              const shouldUpdateTeamContext =
                existingPlayer.teamContext !== teamContext &&
                (isBeingRestored ||
                  TEAM_CONTEXT_PRIORITY[teamContext] <
                    TEAM_CONTEXT_PRIORITY[existingPlayer.teamContext]);

              const hasChanges =
                existingPlayer.number !== resolvedNumber ||
                existingPlayer.position !== position ||
                existingPlayer.height !== height ||
                existingPlayer.nationality !== nationality ||
                existingPlayer.avatar !== newAvatar ||
                existingPlayer.birthDate?.getTime() !== birthDate?.getTime() ||
                shouldUpdateTeamContext ||
                isBeingRestored;

              if (hasChanges) {
                await tx.player.update({
                  where: { id: existingPlayer.id },
                  data: {
                    number: resolvedNumber,
                    position,
                    height,
                    birthDate,
                    nationality,
                    ...(shouldUpdateTeamContext ? { teamContext } : {}),
                    deletedAt: null,
                    ...(!existingPlayer.isManualAvatar ? { avatar } : {}),
                  },
                  select: { id: true },
                });
                updated++;
                slugs.push(existingPlayer.slug);
              }
            } else {
              const slug = await resolveUniqueSyncedSlug(
                tx,
                name,
                number,
                sofascoreId,
              );

              await tx.player.create({
                data: {
                  slug,
                  sofascoreId,
                  number,
                  position,
                  height,
                  birthDate,
                  nationality,
                  avatar,
                  teamContext,
                  translations: {
                    create: [
                      { language: "uk", name },
                      { language: "en", name },
                    ],
                  },
                },
                select: { id: true },
              });
              created++;
              slugs.push(slug);
            }
          }

          const isSuspiciouslyTruncated =
            activeSyncedCount >= MIN_EXISTING_FOR_DROP_GUARD &&
            validPlayers.length <
              Math.ceil(activeSyncedCount * MIN_RETENTION_RATIO);

          if (isSuspiciouslyTruncated) {
            console.warn(
              `[roster-sync] Пропущено авто-архівування для ${teamContext}: API повернуло ${validPlayers.length} гравців при ${activeSyncedCount} активних.`,
            );
            return {
              createdCount: created,
              updatedCount: updated,
              removedCount: removed,
              affectedSlugs: slugs,
            };
          }

          const playersNoLongerInSquad = await tx.player.findMany({
            where: {
              teamContext,
              deletedAt: null,
              sofascoreId: { not: null },
              NOT: { sofascoreId: { in: currentSquadSofaIds } },
            },
            select: { id: true, slug: true },
          });

          if (playersNoLongerInSquad.length > 0) {
            await tx.player.updateMany({
              where: { id: { in: playersNoLongerInSquad.map((p) => p.id) } },
              data: { deletedAt: new Date() },
            });
            removed = playersNoLongerInSquad.length;
            slugs.push(...playersNoLongerInSquad.map((p) => p.slug));
          }

          return {
            createdCount: created,
            updatedCount: updated,
            removedCount: removed,
            affectedSlugs: slugs,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10000,
          timeout: 30000,
        },
      );

    if (affectedSlugs.length > 0) {
      revalidatePlayerPaths(affectedSlugs);
    }

    return {
      success: true,
      created: createdCount,
      updated: updatedCount,
      removed: removedCount,
    };
  } catch (error) {
    console.error("Sync Roster Error:", error, "teamContext:", teamContext);
    return {
      success: false,
      message: "Помилка синхронізації складу команди.",
    };
  }
}
