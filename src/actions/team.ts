"use server";

import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import {
  LOCALES,
  ROSTER_SYNC_ADMIN_LIMIT,
  ROSTER_SYNC_ADMIN_WINDOW_MS,
  VALID_SLUG_RE,
} from "@/lib/constants";
import { PlayerPosition, Prisma, TeamContext } from "../../generated/prisma";
import {
  createCoachSchema,
  createPlayerSchema,
  entityIdSchema,
} from "@/lib/schemas";
import { generatePlayerSlug } from "@/lib/utils/slugify";
import slugify from "slugify";
import {
  executeRosterSync,
  revalidatePlayerPaths,
  SyncRosterResult,
} from "@/lib/sync/roster-sync";
import { getVerifiedAdmin } from "@/lib/dal";
import { z } from "zod";
import {
  deleteUploadThingFilesByUrls,
  extractUploadThingFileKey,
} from "@/lib/uploadthing-server";
import { checkRateLimit, formatRetryAfter } from "@/lib/rate-limit";
import {
  sanitizeRichText,
  stripHtmlToText,
} from "@/lib/utils/sanitize-rich-text";

export type PlayerFormState = {
  errors?: Record<string, string[]>;
  message?: string | null;
  success?: boolean;
  newSlug?: string;
};

export type BoundPlayerData = z.input<typeof createPlayerSchema>;

export type CoachFormState = {
  errors?: Record<string, string[]>;
  message?: string | null;
  success?: boolean;
  newSlug?: string;
};

export type BoundCoachData = z.input<typeof createCoachSchema>;

const uniqueSlugs = (items: Array<string | null | undefined>) => [
  ...new Set(items.filter((s): s is string => Boolean(s))),
];

function revalidateCoachPaths(slugs: Array<string | null | undefined> = []) {
  const coachSlugs = uniqueSlugs(slugs);

  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin/team`);
    revalidatePath(`/${locale}/admin/team/staff`);
    revalidatePath(`/${locale}/team`);

    coachSlugs.forEach((slug) => {
      revalidatePath(`/${locale}/team/staff/${slug}`);
    });
  });
}

function buildCoachSlug(name: string): string {
  return slugify(name, {
    lower: true,
    strict: true,
    locale: "uk",
    trim: true,
  }).replace(/-+$/g, "");
}

function isValidGeneratedSlug(slug: string): boolean {
  return slug.length > 0 && VALID_SLUG_RE.test(slug);
}

function sanitizeOptionalBio(raw: string | null): string | null {
  if (!raw) return null;
  const clean = sanitizeRichText(raw);
  return stripHtmlToText(clean).length > 0 ? clean : null;
}

function resolveManualAvatarFlag(
  avatarUrl: string | null,
  requestedManual: boolean,
): boolean {
  if (!avatarUrl) return false;
  return requestedManual;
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
      if ("originalCode" in cause && cause.originalCode === "23505")
        return true;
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
      if ("originalCode" in cause && cause.originalCode === "40001")
        return true;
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
      if ("originalCode" in cause && cause.originalCode === "23503")
        return true;
      if ("kind" in cause && cause.kind === "ForeignKeyConstraintViolation") {
        return true;
      }
    }
  }
  return false;
}

async function findOrphanedUploadThingUrls(
  tx: Prisma.TransactionClient,
  candidateUrls: Array<string | null | undefined>,
): Promise<string[]> {
  const uniqueUploadUrls = [
    ...new Set(
      candidateUrls.filter(
        (url): url is string =>
          typeof url === "string" && Boolean(extractUploadThingFileKey(url)),
      ),
    ),
  ];

  if (uniqueUploadUrls.length === 0) return [];

  const [
    remainingMedia,
    remainingCovers,
    remainingLogos,
    remainingPlayerAvatars,
    remainingCoachAvatars,
    remainingUserAvatars,
  ] = await Promise.all([
    tx.media.findMany({
      where: { url: { in: uniqueUploadUrls } },
      select: { url: true },
    }),
    tx.gallery.findMany({
      where: { coverUrl: { in: uniqueUploadUrls } },
      select: { coverUrl: true },
    }),
    tx.opponent.findMany({
      where: { logoUrl: { in: uniqueUploadUrls } },
      select: { logoUrl: true },
    }),
    tx.player.findMany({
      where: { avatar: { in: uniqueUploadUrls } },
      select: { avatar: true },
    }),
    tx.coach.findMany({
      where: { avatar: { in: uniqueUploadUrls } },
      select: { avatar: true },
    }),
    tx.user.findMany({
      where: { image: { in: uniqueUploadUrls } },
      select: { image: true },
    }),
  ]);

  const stillUsed = new Set<string>();
  remainingMedia.forEach((m) => stillUsed.add(m.url));
  remainingCovers.forEach((g) => stillUsed.add(g.coverUrl));
  remainingLogos.forEach((o) => {
    if (o.logoUrl) stillUsed.add(o.logoUrl);
  });
  remainingPlayerAvatars.forEach((p) => {
    if (p.avatar) stillUsed.add(p.avatar);
  });
  remainingCoachAvatars.forEach((c) => {
    if (c.avatar) stillUsed.add(c.avatar);
  });
  remainingUserAvatars.forEach((u) => {
    if (u.image) stillUsed.add(u.image);
  });

  return uniqueUploadUrls.filter((url) => !stillUsed.has(url));
}

function buildMediaDiff(
  existingMedia: Array<{ id: string; url: string; createdAt: Date }>,
  nextUrls: string[],
) {
  const existingUrls = existingMedia.map((m) => m.url);
  const nextUrlSet = new Set(nextUrls);
  const existingUrlSet = new Set(existingUrls);
  const removedUrls = existingUrls.filter((url) => !nextUrlSet.has(url));

  const isUnchanged =
    existingUrls.length === nextUrls.length &&
    existingUrls.every((url, idx) => url === nextUrls[idx]);

  if (isUnchanged) {
    return {
      disconnectIds: [] as string[],
      createItems: [] as Array<{ url: string; type: "IMAGE"; createdAt: Date }>,
      mediaIdsToPrune: [] as string[],
      removedUrls,
    };
  }

  const keptExisting = existingMedia.filter((m) => nextUrlSet.has(m.url));
  const keptNext = nextUrls.filter((u) => existingUrlSet.has(u));
  const orderPreserved =
    keptExisting.length === keptNext.length &&
    keptExisting.every((m, idx) => m.url === keptNext[idx]);
  const onlyAppendedAtEnd = nextUrls
    .slice(0, keptNext.length)
    .every((u) => existingUrlSet.has(u));

  const lastExistingTime = existingMedia.at(-1)?.createdAt.getTime() ?? 0;
  const baseMediaTime = Math.max(Date.now(), lastExistingTime + 1);

  if (orderPreserved && onlyAppendedAtEnd) {
    const removedIds = existingMedia
      .filter((m) => !nextUrlSet.has(m.url))
      .map((m) => m.id);
    const addedUrls = nextUrls.filter((u) => !existingUrlSet.has(u));

    return {
      disconnectIds: removedIds,
      createItems: addedUrls.map((url, idx) => ({
        url,
        type: "IMAGE" as const,
        createdAt: new Date(baseMediaTime + idx),
      })),
      mediaIdsToPrune: removedIds,
      removedUrls,
    };
  }

  const allExistingIds = existingMedia.map((m) => m.id);
  return {
    disconnectIds: allExistingIds,
    createItems: nextUrls.map((url, idx) => ({
      url,
      type: "IMAGE" as const,
      createdAt: new Date(baseMediaTime + idx),
    })),
    mediaIdsToPrune: allExistingIds,
    removedUrls,
  };
}

async function pruneOrphanedMediaRows(
  tx: Prisma.TransactionClient,
  mediaIds: string[],
) {
  if (mediaIds.length === 0) return;
  await tx.media.deleteMany({
    where: {
      id: { in: mediaIds },
      posts: { none: {} },
      galleries: { none: {} },
      players: { none: {} },
      coaches: { none: {} },
      products: { none: {} },
    },
  });
}

export async function softDeletePlayer(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор гравця" };
  }

  const validId = parsedId.data;

  try {
    const existing = await prisma.player.findUnique({
      where: { id: validId },
      select: { slug: true, deletedAt: true },
    });

    if (!existing) {
      return { success: false, message: "Гравця не знайдено" };
    }
    if (existing.deletedAt) {
      return { success: false, message: "Профіль гравця вже в архіві" };
    }

    const archived = await prisma.player.updateMany({
      where: { id: validId, deletedAt: null },
      data: { deletedAt: new Date() },
    });

    if (archived.count === 0) {
      return {
        success: false,
        message: "Стан профілю щойно змінився. Оновіть сторінку",
      };
    }

    revalidatePlayerPaths([existing.slug]);

    return {
      success: true,
      message: "Профіль гравця переміщено в архів",
    };
  } catch (error) {
    console.error("[team] softDeletePlayer failed:", error);
    return {
      success: false,
      message: "Сталася помилка при видаленні профілю",
    };
  }
}

export async function restorePlayer(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор гравця" };
  }

  const validId = parsedId.data;

  try {
    const restored = await prisma.player.updateMany({
      where: { id: validId, deletedAt: { not: null } },
      data: { deletedAt: null },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Гравця не знайдено або профіль вже активний",
      };
    }

    const player = await prisma.player.findUnique({
      where: { id: validId },
      select: { slug: true },
    });

    revalidatePlayerPaths([player?.slug]);

    return {
      success: true,
      message: "Профіль гравця успішно відновлено!",
    };
  } catch (error) {
    console.error("[team] restorePlayer failed:", error);
    return {
      success: false,
      message: "Сталася помилка при відновленні профілю",
    };
  }
}

export async function hardDeletePlayer(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор гравця" };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.player.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            avatar: true,
            deletedAt: true,
            media: { select: { id: true, url: true } },
          },
        });

        if (!existing) return { status: "not_found" as const };
        if (!existing.deletedAt) return { status: "not_archived" as const };

        const [lineupsCount, eventsCount] = await Promise.all([
          tx.matchLineup.count({ where: { playerId: validId } }),
          tx.matchEvent.count({ where: { playerId: validId } }),
        ]);

        if (lineupsCount > 0 || eventsCount > 0) {
          return {
            status: "has_match_history" as const,
            lineupsCount,
            eventsCount,
          };
        }

        const deleted = await tx.player.deleteMany({
          where: { id: validId, deletedAt: { not: null } },
        });

        if (deleted.count === 0) {
          return { status: "not_archived" as const };
        }

        await pruneOrphanedMediaRows(
          tx,
          existing.media.map((m) => m.id),
        );

        const orphanedUrls = await findOrphanedUploadThingUrls(tx, [
          existing.avatar,
          ...existing.media.map((m) => m.url),
        ]);

        return {
          status: "deleted" as const,
          slug: existing.slug,
          orphanedUrls,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Гравця не знайдено" };
    }
    if (txResult.status === "not_archived") {
      return {
        success: false,
        message:
          "Спочатку перемістіть профіль гравця в архів перед остаточним видаленням",
      };
    }
    if (txResult.status === "has_match_history") {
      return {
        success: false,
        message: `Неможливо видалити гравця: є історія в матчах (заявок: ${txResult.lineupsCount}, подій: ${txResult.eventsCount}). Залиште профіль в архіві.`,
      };
    }

    await deleteUploadThingFilesByUrls(txResult.orphanedUrls);
    revalidatePlayerPaths([txResult.slug]);

    return {
      success: true,
      message: "Профіль гравця видалено назавжди",
    };
  } catch (error) {
    console.error("[team] hardDeletePlayer failed:", error);
    if (isForeignKeyError(error)) {
      return {
        success: false,
        message:
          "Неможливо видалити гравця: до нього прив'язані матчі або інші записи.",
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
      message: "Сталася помилка при остаточному видаленні",
    };
  }
}

export async function createPlayer(
  boundData: BoundPlayerData,
  _prevState: PlayerFormState | undefined,
  _formData: FormData,
): Promise<PlayerFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const validatedFields = createPlayerSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const data = validatedFields.data;
  const nameForSlug = data.name_en ?? data.name_uk;
  const slug = generatePlayerSlug(nameForSlug, data.number).trim();

  if (!isValidGeneratedSlug(slug)) {
    return {
      success: false,
      errors: {
        name_uk: ["Ім'я повинне містити літери або цифри для формування слага"],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  const cleanBioUk = sanitizeOptionalBio(data.bio_uk);
  const cleanBioEn = sanitizeOptionalBio(data.bio_en);

  const translations = [
    {
      language: "uk",
      name: data.name_uk,
      bio: cleanBioUk,
    },
    ...(data.name_en
      ? [
          {
            language: "en",
            name: data.name_en,
            bio: cleanBioEn,
          },
        ]
      : []),
  ];

  const isGoalkeeper = data.position === PlayerPosition.GOALKEEPER;
  const cleanSheets = isGoalkeeper ? data.initialCleanSheets : 0;
  const goalsConceded = isGoalkeeper ? data.initialGoalsConceded : 0;
  const goals = isGoalkeeper ? 0 : data.initialGoals;
  const isManualAvatar = resolveManualAvatarFlag(
    data.avatarUrl,
    data.isManualAvatar,
  );

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existingPlayer = await tx.player.findUnique({
          where: { slug },
          select: { id: true },
        });
        if (existingPlayer) {
          return { status: "slug_conflict" as const };
        }

        const baseMediaTime = Date.now();

        await tx.player.create({
          data: {
            slug,
            number: data.number,
            position: data.position,
            teamContext: data.teamContext,
            avatar: data.avatarUrl,
            isManualAvatar,
            birthDate: data.birthDate,
            height: data.height,
            weight: data.weight,
            nationality: data.nationality,
            initialMatches: data.initialMatches,
            initialGoals: goals,
            initialAssists: data.initialAssists,
            initialCleanSheets: cleanSheets,
            initialGoalsConceded: goalsConceded,
            translations: {
              create: translations,
            },
            media:
              data.mediaUrls.length > 0
                ? {
                    create: data.mediaUrls.map((url, idx) => ({
                      url,
                      type: "IMAGE",
                      createdAt: new Date(baseMediaTime + idx),
                    })),
                  }
                : undefined,
          },
          select: { id: true },
        });

        return { status: "created" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "slug_conflict") {
      const msg = `Гравець з таким slug (${slug}) вже існує (перевірте архів). Змініть ім'я або номер.`;
      return {
        success: false,
        errors: { name_uk: [msg] },
        message: msg,
      };
    }

    revalidatePlayerPaths([slug]);

    return {
      success: true,
      message: "Профіль гравця успішно створено!",
      newSlug: slug,
    };
  } catch (error) {
    console.error("[team] createPlayer failed:", error);
    if (isUniqueConstraintError(error)) {
      return {
        success: false,
        message: `Гравець з таким slug (${slug}) вже існує. Змініть ім'я або номер.`,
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
      message: "Сталася помилка при створенні гравця",
    };
  }
}

export async function updatePlayer(
  playerId: string,
  boundData: BoundPlayerData,
  _prevState: PlayerFormState | undefined,
  _formData: FormData,
): Promise<PlayerFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(playerId);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор гравця" };
  }

  const validatedFields = createPlayerSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const validId = parsedId.data;
  const data = validatedFields.data;
  const nameForSlug = data.name_en ?? data.name_uk;
  const newSlug = generatePlayerSlug(nameForSlug, data.number).trim();

  if (!isValidGeneratedSlug(newSlug)) {
    return {
      success: false,
      errors: {
        name_uk: ["Ім'я повинне містити літери або цифри для формування слага"],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  const isGoalkeeper = data.position === PlayerPosition.GOALKEEPER;
  const cleanSheets = isGoalkeeper ? data.initialCleanSheets : 0;
  const goalsConceded = isGoalkeeper ? data.initialGoalsConceded : 0;
  const goals = isGoalkeeper ? 0 : data.initialGoals;
  const cleanBioUk = sanitizeOptionalBio(data.bio_uk);
  const cleanBioEn = sanitizeOptionalBio(data.bio_en);

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existingPlayer = await tx.player.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            avatar: true,
            deletedAt: true,
            media: {
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              select: { id: true, url: true, createdAt: true },
            },
          },
        });

        if (!existingPlayer) return { status: "not_found" as const };
        if (existingPlayer.deletedAt) return { status: "archived" as const };

        if (existingPlayer.slug !== newSlug) {
          const slugConflict = await tx.player.findUnique({
            where: { slug: newSlug },
            select: { id: true },
          });
          if (slugConflict) {
            return { status: "slug_conflict" as const };
          }
        }
        const isManualAvatar = resolveManualAvatarFlag(
          data.avatarUrl,
          data.isManualAvatar,
        );

        const mediaDiff = buildMediaDiff(existingPlayer.media, data.mediaUrls);
        const hasMediaMutation =
          mediaDiff.disconnectIds.length > 0 ||
          mediaDiff.createItems.length > 0;

        await tx.player.update({
          where: { id: validId },
          data: {
            slug: newSlug,
            number: data.number,
            position: data.position,
            teamContext: data.teamContext,
            avatar: data.avatarUrl,
            isManualAvatar,
            birthDate: data.birthDate,
            height: data.height,
            weight: data.weight,
            nationality: data.nationality,
            initialMatches: data.initialMatches,
            initialGoals: goals,
            initialAssists: data.initialAssists,
            initialCleanSheets: cleanSheets,
            initialGoalsConceded: goalsConceded,
            translations: {
              upsert: [
                {
                  where: {
                    playerId_language: { playerId: validId, language: "uk" },
                  },
                  update: {
                    name: data.name_uk,
                    bio: cleanBioUk,
                  },
                  create: {
                    language: "uk",
                    name: data.name_uk,
                    bio: cleanBioUk,
                  },
                },
                ...(data.name_en
                  ? [
                      {
                        where: {
                          playerId_language: {
                            playerId: validId,
                            language: "en",
                          },
                        },
                        update: {
                          name: data.name_en,
                          bio: cleanBioEn,
                        },
                        create: {
                          language: "en",
                          name: data.name_en,
                          bio: cleanBioEn,
                        },
                      },
                    ]
                  : []),
              ],
              ...(!data.name_en ? { deleteMany: { language: "en" } } : {}),
            },
            ...(hasMediaMutation
              ? {
                  media: {
                    ...(mediaDiff.disconnectIds.length > 0
                      ? {
                          disconnect: mediaDiff.disconnectIds.map((mId) => ({
                            id: mId,
                          })),
                        }
                      : {}),
                    ...(mediaDiff.createItems.length > 0
                      ? { create: mediaDiff.createItems }
                      : {}),
                  },
                }
              : {}),
          },
          select: { id: true },
        });

        await pruneOrphanedMediaRows(tx, mediaDiff.mediaIdsToPrune);

        const removedAvatar =
          existingPlayer.avatar && existingPlayer.avatar !== data.avatarUrl
            ? existingPlayer.avatar
            : null;
        const orphanedUrls = await findOrphanedUploadThingUrls(tx, [
          removedAvatar,
          ...mediaDiff.removedUrls,
        ]);

        return {
          status: "updated" as const,
          oldSlug: existingPlayer.slug,
          orphanedUrls,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5000,
        timeout: 15000,
      },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Гравця не знайдено" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message:
          "Неможливо редагувати архівний профіль. Спочатку відновіть його.",
      };
    }
    if (txResult.status === "slug_conflict") {
      const msg = `Гравець з таким ім'ям та номером (${newSlug}) вже існує (перевірте архів). Змініть дані.`;
      return {
        success: false,
        errors: { name_uk: [msg] },
        message: msg,
      };
    }

    await deleteUploadThingFilesByUrls(txResult.orphanedUrls);
    revalidatePlayerPaths([txResult.oldSlug, newSlug]);

    return {
      success: true,
      message: "Профіль гравця успішно оновлено!",
      newSlug,
    };
  } catch (error) {
    console.error("[team] updatePlayer failed:", error);
    if (isUniqueConstraintError(error)) {
      return {
        success: false,
        message: `Гравець з таким ім'ям та номером (${newSlug}) вже існує. Змініть дані.`,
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
      message: "Сталася помилка при оновленні гравця",
    };
  }
}

export async function softDeleteCoach(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return {
      success: false,
      message: "Некоректний ідентифікатор співробітника",
    };
  }

  const validId = parsedId.data;

  try {
    const existing = await prisma.coach.findUnique({
      where: { id: validId },
      select: { slug: true, deletedAt: true },
    });

    if (!existing) {
      return { success: false, message: "Співробітника не знайдено" };
    }
    if (existing.deletedAt) {
      return { success: false, message: "Профіль тренера вже в архіві" };
    }

    const archived = await prisma.coach.updateMany({
      where: { id: validId, deletedAt: null },
      data: { deletedAt: new Date() },
    });

    if (archived.count === 0) {
      return {
        success: false,
        message: "Стан профілю щойно змінився. Оновіть сторінку",
      };
    }

    revalidateCoachPaths([existing.slug]);

    return {
      success: true,
      message: "Профіль тренера переміщено в архів",
    };
  } catch (error) {
    console.error("[team] softDeleteCoach failed:", error);
    return {
      success: false,
      message: "Сталася помилка при видаленні профілю",
    };
  }
}

export async function restoreCoach(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return {
      success: false,
      message: "Некоректний ідентифікатор співробітника",
    };
  }

  const validId = parsedId.data;

  try {
    const restored = await prisma.coach.updateMany({
      where: { id: validId, deletedAt: { not: null } },
      data: { deletedAt: null },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Співробітника не знайдено або профіль вже активний",
      };
    }

    const coach = await prisma.coach.findUnique({
      where: { id: validId },
      select: { slug: true },
    });

    revalidateCoachPaths([coach?.slug]);

    return {
      success: true,
      message: "Профіль тренера успішно відновлено!",
    };
  } catch (error) {
    console.error("[team] restoreCoach failed:", error);
    return {
      success: false,
      message: "Сталася помилка при відновленні профілю",
    };
  }
}

export async function hardDeleteCoach(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return {
      success: false,
      message: "Некоректний ідентифікатор співробітника",
    };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.coach.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            avatar: true,
            deletedAt: true,
            media: { select: { id: true, url: true } },
          },
        });

        if (!existing) return { status: "not_found" as const };
        if (!existing.deletedAt) return { status: "not_archived" as const };

        const deleted = await tx.coach.deleteMany({
          where: { id: validId, deletedAt: { not: null } },
        });

        if (deleted.count === 0) {
          return { status: "not_archived" as const };
        }

        await pruneOrphanedMediaRows(
          tx,
          existing.media.map((m) => m.id),
        );

        const orphanedUrls = await findOrphanedUploadThingUrls(tx, [
          existing.avatar,
          ...existing.media.map((m) => m.url),
        ]);

        return {
          status: "deleted" as const,
          slug: existing.slug,
          orphanedUrls,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Співробітника не знайдено" };
    }
    if (txResult.status === "not_archived") {
      return {
        success: false,
        message:
          "Спочатку перемістіть профіль тренера в архів перед остаточним видаленням",
      };
    }

    await deleteUploadThingFilesByUrls(txResult.orphanedUrls);
    revalidateCoachPaths([txResult.slug]);

    return {
      success: true,
      message: "Профіль тренера видалено назавжди",
    };
  } catch (error) {
    console.error("[team] hardDeleteCoach failed:", error);
    if (isForeignKeyError(error)) {
      return {
        success: false,
        message:
          "Неможливо видалити співробітника: до нього прив'язані інші записи.",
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
      message: "Сталася помилка при остаточному видаленні",
    };
  }
}

export async function createCoach(
  boundData: BoundCoachData,
  _prevState: CoachFormState | undefined,
  _formData: FormData,
): Promise<CoachFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const validatedFields = createCoachSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const data = validatedFields.data;
  const nameForSlug = data.name_en ?? data.name_uk;
  const slug = buildCoachSlug(nameForSlug);

  if (!isValidGeneratedSlug(slug)) {
    return {
      success: false,
      errors: {
        name_uk: ["Ім'я повинне містити літери або цифри для формування слага"],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  const cleanBioUk = sanitizeOptionalBio(data.bio_uk);
  const cleanBioEn = sanitizeOptionalBio(data.bio_en);

  const translations = [
    {
      language: "uk",
      name: data.name_uk,
      role: data.role_uk,
      bio: cleanBioUk,
    },
    ...(data.name_en
      ? [
          {
            language: "en",
            name: data.name_en,
            role: data.role_en ?? data.role_uk,
            bio: cleanBioEn,
          },
        ]
      : []),
  ];

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existingCoach = await tx.coach.findUnique({
          where: { slug },
          select: { id: true },
        });
        if (existingCoach) {
          return { status: "slug_conflict" as const };
        }

        const baseMediaTime = Date.now();

        await tx.coach.create({
          data: {
            slug,
            teamContext: data.teamContext,
            avatar: data.avatarUrl,
            birthDate: data.birthDate,
            nationality: data.nationality,
            translations: {
              create: translations,
            },
            media:
              data.mediaUrls.length > 0
                ? {
                    create: data.mediaUrls.map((url, idx) => ({
                      url,
                      type: "IMAGE",
                      createdAt: new Date(baseMediaTime + idx),
                    })),
                  }
                : undefined,
          },
          select: { id: true },
        });

        return { status: "created" as const };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "slug_conflict") {
      const msg = `Співробітник з таким slug (${slug}) вже існує (перевірте архів). Змініть ім'я або додайте ініціал.`;
      return {
        success: false,
        errors: { name_uk: [msg] },
        message: msg,
      };
    }

    revalidateCoachPaths([slug]);

    return {
      success: true,
      message: "Профіль співробітника успішно створено!",
      newSlug: slug,
    };
  } catch (error) {
    console.error("[team] createCoach failed:", error);
    if (isUniqueConstraintError(error)) {
      return {
        success: false,
        message: `Співробітник з таким slug (${slug}) вже існує. Змініть ім'я або додайте ініціал.`,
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
      message: "Сталася помилка при створенні профілю",
    };
  }
}

export async function updateCoach(
  coachId: string,
  boundData: BoundCoachData,
  _prevState: CoachFormState | undefined,
  _formData: FormData,
): Promise<CoachFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(coachId);
  if (!parsedId.success) {
    return {
      success: false,
      message: "Некоректний ідентифікатор співробітника",
    };
  }

  const validatedFields = createCoachSchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const validId = parsedId.data;
  const data = validatedFields.data;
  const nameForSlug = data.name_en ?? data.name_uk;
  const newSlug = buildCoachSlug(nameForSlug);

  if (!isValidGeneratedSlug(newSlug)) {
    return {
      success: false,
      errors: {
        name_uk: ["Ім'я повинне містити літери або цифри для формування слага"],
      },
      message: "Перевірте правильність заповнення полів",
    };
  }

  const cleanBioUk = sanitizeOptionalBio(data.bio_uk);
  const cleanBioEn = sanitizeOptionalBio(data.bio_en);

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existingCoach = await tx.coach.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            avatar: true,
            deletedAt: true,
            media: {
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              select: { id: true, url: true, createdAt: true },
            },
          },
        });

        if (!existingCoach) return { status: "not_found" as const };
        if (existingCoach.deletedAt) return { status: "archived" as const };

        if (existingCoach.slug !== newSlug) {
          const slugConflict = await tx.coach.findUnique({
            where: { slug: newSlug },
            select: { id: true },
          });
          if (slugConflict) {
            return { status: "slug_conflict" as const };
          }
        }

        const mediaDiff = buildMediaDiff(existingCoach.media, data.mediaUrls);
        const hasMediaMutation =
          mediaDiff.disconnectIds.length > 0 ||
          mediaDiff.createItems.length > 0;

        await tx.coach.update({
          where: { id: validId },
          data: {
            slug: newSlug,
            teamContext: data.teamContext,
            avatar: data.avatarUrl,
            birthDate: data.birthDate,
            nationality: data.nationality,
            translations: {
              upsert: [
                {
                  where: {
                    coachId_language: { coachId: validId, language: "uk" },
                  },
                  update: {
                    name: data.name_uk,
                    role: data.role_uk,
                    bio: cleanBioUk,
                  },
                  create: {
                    language: "uk",
                    name: data.name_uk,
                    role: data.role_uk,
                    bio: cleanBioUk,
                  },
                },
                ...(data.name_en
                  ? [
                      {
                        where: {
                          coachId_language: {
                            coachId: validId,
                            language: "en",
                          },
                        },
                        update: {
                          name: data.name_en,
                          role: data.role_en ?? data.role_uk,
                          bio: cleanBioEn,
                        },
                        create: {
                          language: "en",
                          name: data.name_en,
                          role: data.role_en ?? data.role_uk,
                          bio: cleanBioEn,
                        },
                      },
                    ]
                  : []),
              ],
              ...(!data.name_en ? { deleteMany: { language: "en" } } : {}),
            },
            ...(hasMediaMutation
              ? {
                  media: {
                    ...(mediaDiff.disconnectIds.length > 0
                      ? {
                          disconnect: mediaDiff.disconnectIds.map((mId) => ({
                            id: mId,
                          })),
                        }
                      : {}),
                    ...(mediaDiff.createItems.length > 0
                      ? { create: mediaDiff.createItems }
                      : {}),
                  },
                }
              : {}),
          },
          select: { id: true },
        });

        await pruneOrphanedMediaRows(tx, mediaDiff.mediaIdsToPrune);

        const removedAvatar =
          existingCoach.avatar && existingCoach.avatar !== data.avatarUrl
            ? existingCoach.avatar
            : null;
        const orphanedUrls = await findOrphanedUploadThingUrls(tx, [
          removedAvatar,
          ...mediaDiff.removedUrls,
        ]);

        return {
          status: "updated" as const,
          oldSlug: existingCoach.slug,
          orphanedUrls,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5000,
        timeout: 15000,
      },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Співробітника не знайдено" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message:
          "Неможливо редагувати архівний профіль. Спочатку відновіть його.",
      };
    }
    if (txResult.status === "slug_conflict") {
      const msg = `Співробітник з таким ім'ям (${newSlug}) вже існує (перевірте архів). Змініть дані.`;
      return {
        success: false,
        errors: { name_uk: [msg] },
        message: msg,
      };
    }

    await deleteUploadThingFilesByUrls(txResult.orphanedUrls);
    revalidateCoachPaths([txResult.oldSlug, newSlug]);

    return {
      success: true,
      message: "Профіль співробітника успішно оновлено!",
      newSlug,
    };
  } catch (error) {
    console.error("[team] updateCoach failed:", error);
    if (isUniqueConstraintError(error)) {
      return {
        success: false,
        message: `Співробітник з таким ім'ям (${newSlug}) вже існує. Змініть дані.`,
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
      message: "Сталася помилка при оновленні профілю",
    };
  }
}

export async function syncPlayersRoster(
  teamContext: TeamContext = TeamContext.MAIN_TEAM,
): Promise<SyncRosterResult> {
  const admin = await getVerifiedAdmin();
  if (!admin) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const limit = await checkRateLimit(
    `sync:roster:admin:${admin.id}`,
    ROSTER_SYNC_ADMIN_LIMIT,
    ROSTER_SYNC_ADMIN_WINDOW_MS,
  );
  if (!limit.allowed) {
    return {
      success: false,
      message: `Занадто багато запитів синхронізації складу. Спробуйте через ${formatRetryAfter(limit.retryAfterMs ?? 0)}.`,
    };
  }

  return executeRosterSync(teamContext);
}
