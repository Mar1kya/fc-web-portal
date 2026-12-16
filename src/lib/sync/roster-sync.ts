import "server-only";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { PlayerPosition, TeamContext } from "../../../generated/prisma";
import {
  LOCALES,
  SOFASCORE_TEAM_IDS,
  TEAM_CONTEXT_PRIORITY,
} from "@/lib/constants";
import { teamContextSchema } from "@/lib/schemas";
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

    const data = await response.json();
    const playersData = data.players || [];

    if (playersData.length === 0) {
      return {
        success: false,
        message: "Гравців не знайдено.",
      };
    }

    let createdCount = 0;
    let updatedCount = 0;
    let removedCount = 0;

    const affectedSlugs: string[] = [];
    const currentSquadSofaIds = new Set<number>(
      playersData.map((item: { player: { id: number } }) => item.player.id),
    );

    await prisma.$transaction(
      async (tx) => {
        for (const item of playersData) {
          const playerData = item.player;
          const sofascoreId = playerData.id;
          const name = playerData.name;
          const position = mapPosition(playerData.position);
          const number = Number(playerData.jerseyNumber) || 0;
          const height = playerData.height || null;
          const birthDate = playerData.dateOfBirthTimestamp
            ? new Date(playerData.dateOfBirthTimestamp * 1000)
            : null;
          const nationality = playerData.country?.alpha3 || null;
          const avatar = `https://img.sofascore.com/api/v1/player/${sofascoreId}/image`;

          const slug = generatePlayerSlug(name, number);

          const existingPlayer = await tx.player.findUnique({
            where: { sofascoreId },
          });

          if (existingPlayer) {
            const newAvatar = !existingPlayer.isManualAvatar
              ? avatar
              : existingPlayer.avatar;

            const isBeingRestored = existingPlayer.deletedAt !== null;
            const shouldUpgradeTeamContext =
              existingPlayer.teamContext !== teamContext &&
              TEAM_CONTEXT_PRIORITY[teamContext] <
                TEAM_CONTEXT_PRIORITY[existingPlayer.teamContext];

            const hasChanges =
              existingPlayer.number !== number ||
              existingPlayer.position !== position ||
              existingPlayer.height !== height ||
              existingPlayer.nationality !== nationality ||
              existingPlayer.avatar !== newAvatar ||
              existingPlayer.birthDate?.getTime() !== birthDate?.getTime() ||
              shouldUpgradeTeamContext ||
              isBeingRestored;

            if (hasChanges) {
              await tx.player.update({
                where: { id: existingPlayer.id },
                data: {
                  number,
                  position,
                  height,
                  birthDate,
                  nationality,
                  ...(shouldUpgradeTeamContext ? { teamContext } : {}),
                  deletedAt: null,
                  ...(!existingPlayer.isManualAvatar ? { avatar } : {}),
                },
              });
              updatedCount++;
              affectedSlugs.push(existingPlayer.slug);
            }
          } else {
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
            });
            createdCount++;
            affectedSlugs.push(slug);
          }
        }

        const playersNoLongerInSquad = await tx.player.findMany({
          where: {
            teamContext,
            deletedAt: null,
            sofascoreId: { not: null },
            NOT: { sofascoreId: { in: Array.from(currentSquadSofaIds) } },
          },
          select: { id: true, slug: true },
        });

        if (playersNoLongerInSquad.length > 0) {
          await tx.player.updateMany({
            where: { id: { in: playersNoLongerInSquad.map((p) => p.id) } },
            data: { deletedAt: new Date() },
          });
          removedCount = playersNoLongerInSquad.length;
          affectedSlugs.push(...playersNoLongerInSquad.map((p) => p.slug));
        }
      },
      { maxWait: 10000, timeout: 30000 },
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