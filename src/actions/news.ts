"use server";

import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { generateSlug } from "@/lib/utils/slugify";
import { PostType, Prisma, TeamContext } from "../../generated/prisma";
import { createPostSchema, entityIdSchema } from "@/lib/schemas";
import { LOCALES } from "@/lib/constants";
import { getVerifiedAdmin } from "@/lib/dal";
import { deleteUploadThingFilesByUrls } from "@/lib/uploadthing-server";
import { sanitizeRichText, stripHtmlToText } from "@/lib/utils/sanitize-rich-text";

export type PostFormState = {
  errors?: {
    title_uk?: string[];
    description_uk?: string[];
    content_uk?: string[];
    title_en?: string[];
    description_en?: string[];
    content_en?: string[];
    type?: string[];
    teamContext?: string[];
    mediaUrls?: string[];
    mentionedPlayers?: string[];
    mentionedCoaches?: string[];
    relatedMatches?: string[];
  };
  message?: string | null;
  success?: boolean;
  newSlug?: string;
};

export type BoundPostData = {
  titleUk: string;
  descriptionUk: string;
  contentUk: string;
  titleEn: string;
  descriptionEn: string;
  contentEn: string;
  type: PostType;
  teamContext: TeamContext;
  mediaUrls: string[];
  isPublished: boolean;
  selectedPlayers: string[];
  selectedCoaches: string[];
  selectedMatches: string[];
};

type Slugged = { slug: string };

type RevalidateNewsOptions = {
  postSlugs?: Array<string | null | undefined>;
  players?: Slugged[];
  coaches?: Slugged[];
  matches?: Slugged[];
};

const uniqueSlugs = (items: Array<string | null | undefined>) => [
  ...new Set(items.filter((s): s is string => Boolean(s))),
];

function revalidateNewsPaths({
  postSlugs = [],
  players = [],
  coaches = [],
  matches = [],
}: RevalidateNewsOptions = {}) {
  const posts = uniqueSlugs(postSlugs);
  const playerSlugs = uniqueSlugs(players.map((p) => p.slug));
  const coachSlugs = uniqueSlugs(coaches.map((c) => c.slug));
  const matchSlugs = uniqueSlugs(matches.map((m) => m.slug));

  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin`);
    revalidatePath(`/${locale}/admin/news`);
    revalidatePath(`/${locale}/admin/news/archive`);
    revalidatePath(`/${locale}`);
    revalidatePath(`/${locale}/news`, "layout");

    posts.forEach((s) => revalidatePath(`/${locale}/news/${s}`));
    playerSlugs.forEach((s) => revalidatePath(`/${locale}/team/${s}`));
    coachSlugs.forEach((s) => revalidatePath(`/${locale}/team/staff/${s}`));
    matchSlugs.forEach((s) => revalidatePath(`/${locale}/matches/${s}`));
  });
}

async function getPostRelationsMeta(id: string) {
  return prisma.post.findUnique({
    where: { id },
    select: {
      slug: true,
      mentionedPlayers: { select: { slug: true } },
      mentionedCoaches: { select: { slug: true } },
      relatedMatches: { select: { slug: true } },
    },
  });
}

async function findOrphanedMediaUrls(
  tx: Prisma.TransactionClient,
  candidateUrls: string[],
): Promise<string[]> {
  const uniqueUrls = [...new Set(candidateUrls.filter(Boolean))];
  if (uniqueUrls.length === 0) return [];

  const [remainingMedia, remainingCovers] = await Promise.all([
    tx.media.findMany({
      where: { url: { in: uniqueUrls } },
      select: { url: true },
    }),
    tx.gallery.findMany({
      where: { coverUrl: { in: uniqueUrls } },
      select: { coverUrl: true },
    }),
  ]);

  const stillUsed = new Set([
    ...remainingMedia.map((m) => m.url),
    ...remainingCovers.map((g) => g.coverUrl),
  ]);

  return uniqueUrls.filter((url) => !stillUsed.has(url));
}

async function validateActiveRelations(
  tx: Prisma.TransactionClient,
  playerIds: string[],
  coachIds: string[],
  matchIds: string[],
) {
  const [players, coaches, matches] = await Promise.all([
    playerIds.length > 0
      ? tx.player.findMany({
          where: { id: { in: playerIds }, deletedAt: null },
          select: { id: true, slug: true },
        })
      : Promise.resolve([]),
    coachIds.length > 0
      ? tx.coach.findMany({
          where: { id: { in: coachIds }, deletedAt: null },
          select: { id: true, slug: true },
        })
      : Promise.resolve([]),
    matchIds.length > 0
      ? tx.match.findMany({
          where: { id: { in: matchIds }, deletedAt: null },
          select: { id: true, slug: true },
        })
      : Promise.resolve([]),
  ]);

  if (players.length !== playerIds.length) {
    return {
      ok: false as const,
      field: "mentionedPlayers" as const,
      message: "Один або кілька обраних гравців не знайдено чи видалено",
    };
  }
  if (coaches.length !== coachIds.length) {
    return {
      ok: false as const,
      field: "mentionedCoaches" as const,
      message: "Одного або кількох обраних тренерів не знайдено чи видалено",
    };
  }
  if (matches.length !== matchIds.length) {
    return {
      ok: false as const,
      field: "relatedMatches" as const,
      message: "Один або кілька обраних матчів не знайдено чи видалено",
    };
  }

  return { ok: true as const, players, coaches, matches };
}

export async function softDeletePost(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор публікації" };
  }

  const validId = parsedId.data;

  try {
    const postMeta = await getPostRelationsMeta(validId);

    const archived = await prisma.post.updateMany({
      where: { id: validId, deletedAt: null },
      data: { deletedAt: new Date() },
    });

    if (archived.count === 0) {
      return {
        success: false,
        message: "Публікацію не знайдено або вона вже в кошику",
      };
    }

    revalidateNewsPaths({
      postSlugs: [postMeta?.slug],
      players: postMeta?.mentionedPlayers,
      coaches: postMeta?.mentionedCoaches,
      matches: postMeta?.relatedMatches,
    });

    return {
      success: true,
      message: "Публікацію переміщено в кошик",
    };
  } catch (error) {
    console.error("[news] softDeletePost failed:", error);
    return { success: false, message: "Сталася помилка при видаленні" };
  }
}

export async function restorePost(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор публікації" };
  }

  const validId = parsedId.data;

  try {
    const restored = await prisma.post.updateMany({
      where: { id: validId, deletedAt: { not: null } },
      data: { deletedAt: null },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Публікацію не знайдено або вона вже активна",
      };
    }

    const postMeta = await getPostRelationsMeta(validId);

    revalidateNewsPaths({
      postSlugs: [postMeta?.slug],
      players: postMeta?.mentionedPlayers,
      coaches: postMeta?.mentionedCoaches,
      matches: postMeta?.relatedMatches,
    });

    return {
      success: true,
      message: "Публікацію успішно відновлено!",
    };
  } catch (error) {
    console.error("[news] restorePost failed:", error);
    return { success: false, message: "Сталася помилка при відновленні" };
  }
}

export async function hardDeletePost(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор публікації" };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const post = await tx.post.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            deletedAt: true,
            media: { select: { id: true, url: true } },
            mentionedPlayers: { select: { slug: true } },
            mentionedCoaches: { select: { slug: true } },
            relatedMatches: { select: { slug: true } },
          },
        });

        if (!post || !post.deletedAt) {
          return { status: "not_archived" as const };
        }

        const deleted = await tx.post.deleteMany({
          where: { id: validId, deletedAt: { not: null } },
        });

        if (deleted.count === 0) {
          return { status: "not_archived" as const };
        }

        const mediaIds = post.media.map((m) => m.id);
        if (mediaIds.length > 0) {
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

        const orphanedUrls = await findOrphanedMediaUrls(
          tx,
          post.media.map((m) => m.url),
        );

        return {
          status: "deleted" as const,
          slug: post.slug,
          players: post.mentionedPlayers,
          coaches: post.mentionedCoaches,
          matches: post.relatedMatches,
          orphanedUrls,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_archived") {
      return {
        success: false,
        message: "Публікацію не знайдено або вона не знаходиться в кошику",
      };
    }

    await deleteUploadThingFilesByUrls(txResult.orphanedUrls);

    revalidateNewsPaths({
      postSlugs: [txResult.slug],
      players: txResult.players,
      coaches: txResult.coaches,
      matches: txResult.matches,
    });

    return {
      success: true,
      message: "Публікацію видалено назавжди",
    };
  } catch (error) {
    console.error("[news] hardDeletePost failed:", error);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2034"
    ) {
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

export async function createPost(
  boundData: BoundPostData,
  _prevState: PostFormState | undefined,
  _formData: FormData,
): Promise<PostFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  if (!boundData || typeof boundData !== "object") {
    return { success: false, message: "Некоректні дані форми" };
  }

  const validatedFields = createPostSchema.safeParse({
    title_uk: boundData.titleUk,
    description_uk: boundData.descriptionUk,
    content_uk: boundData.contentUk,
    title_en: boundData.titleEn,
    description_en: boundData.descriptionEn,
    content_en: boundData.contentEn,
    type: boundData.type,
    teamContext: boundData.teamContext,
    isPublished: boundData.isPublished,
    mentionedPlayers: boundData.selectedPlayers,
    mentionedCoaches: boundData.selectedCoaches,
    relatedMatches: boundData.selectedMatches,
    mediaUrls: boundData.mediaUrls,
  });

  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const data = validatedFields.data;
  const cleanContentUk = sanitizeRichText(data.content_uk);
  if (stripHtmlToText(cleanContentUk).length < 10) {
    return {
      success: false,
      errors: { content_uk: ["Текст новини має містити мінімум 10 символів"] },
      message: "Перевірте правильність заповнення полів",
    };
  }

  let cleanContentEn: string | null = null;
  if (data.title_en && data.content_en) {
    cleanContentEn = sanitizeRichText(data.content_en);
    if (stripHtmlToText(cleanContentEn).length < 10) {
      return {
        success: false,
        errors: {
          content_en: [
            "Для англійської версії введіть текст (мін. 10 символів)",
          ],
        },
        message: "Перевірте правильність заповнення полів",
      };
    }
  }

  const slug = generateSlug(data.title_en ?? data.title_uk);
  const translations = [
    {
      language: "uk",
      title: data.title_uk,
      description: data.description_uk,
      content: cleanContentUk,
    },
    ...(data.title_en && cleanContentEn
      ? [
          {
            language: "en",
            title: data.title_en,
            description: data.description_en,
            content: cleanContentEn,
          },
        ]
      : []),
  ];

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const relations = await validateActiveRelations(
          tx,
          data.mentionedPlayers,
          data.mentionedCoaches,
          data.relatedMatches,
        );
        if (!relations.ok) {
          return {
            status: "validation_error" as const,
            field: relations.field,
            message: relations.message,
          };
        }

        const baseMediaTime = Date.now();

        await tx.post.create({
          data: {
            slug,
            type: data.type,
            teamContext: data.teamContext,
            isPublished: data.isPublished,
            publishedAt: data.publishedAt ?? new Date(),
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
            mentionedPlayers:
              data.mentionedPlayers.length > 0
                ? { connect: data.mentionedPlayers.map((id) => ({ id })) }
                : undefined,
            mentionedCoaches:
              data.mentionedCoaches.length > 0
                ? { connect: data.mentionedCoaches.map((id) => ({ id })) }
                : undefined,
            relatedMatches:
              data.relatedMatches.length > 0
                ? { connect: data.relatedMatches.map((id) => ({ id })) }
                : undefined,
          },
          select: { id: true },
        });

        return {
          status: "created" as const,
          players: relations.players,
          coaches: relations.coaches,
          matches: relations.matches,
        };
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

    revalidateNewsPaths({
      postSlugs: [slug],
      players: txResult.players,
      coaches: txResult.coaches,
      matches: txResult.matches,
    });

    return {
      success: true,
      message: "Публікацію успішно створено!",
      newSlug: slug,
    };
  } catch (error) {
    console.error("[news] createPost failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        return {
          success: false,
          message: "Конфлікт унікальності слага. Спробуйте ще раз.",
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
      message: "Сталася помилка при створенні публікації",
    };
  }
}

export async function updatePost(
  postId: string,
  boundData: BoundPostData,
  _prevState: PostFormState | undefined,
  _formData: FormData,
): Promise<PostFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(postId);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор публікації" };
  }

  if (!boundData || typeof boundData !== "object") {
    return { success: false, message: "Некоректні дані форми" };
  }

  const validatedFields = createPostSchema.safeParse({
    title_uk: boundData.titleUk,
    description_uk: boundData.descriptionUk,
    content_uk: boundData.contentUk,
    title_en: boundData.titleEn,
    description_en: boundData.descriptionEn,
    content_en: boundData.contentEn,
    type: boundData.type,
    teamContext: boundData.teamContext,
    isPublished: boundData.isPublished,
    mentionedPlayers: boundData.selectedPlayers,
    mentionedCoaches: boundData.selectedCoaches,
    relatedMatches: boundData.selectedMatches,
    mediaUrls: boundData.mediaUrls,
  });

  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const validId = parsedId.data;
  const data = validatedFields.data;

  const cleanContentUk = sanitizeRichText(data.content_uk);
  if (stripHtmlToText(cleanContentUk).length < 10) {
    return {
      success: false,
      errors: { content_uk: ["Текст новини має містити мінімум 10 символів"] },
      message: "Перевірте правильність заповнення полів",
    };
  }

  let cleanContentEn: string | null = null;
  if (data.title_en && data.content_en) {
    cleanContentEn = sanitizeRichText(data.content_en);
    if (stripHtmlToText(cleanContentEn).length < 10) {
      return {
        success: false,
        errors: {
          content_en: [
            "Для англійської версії введіть текст (мін. 10 символів)",
          ],
        },
        message: "Перевірте правильність заповнення полів",
      };
    }
  }

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existingPost = await tx.post.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            isPublished: true,
            deletedAt: true,
            media: {
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              select: { id: true, url: true },
            },
            mentionedPlayers: { select: { slug: true } },
            mentionedCoaches: { select: { slug: true } },
            relatedMatches: { select: { slug: true } },
          },
        });

        if (!existingPost) {
          return { status: "not_found" as const };
        }
        if (existingPost.deletedAt) {
          return { status: "archived" as const };
        }

        const relations = await validateActiveRelations(
          tx,
          data.mentionedPlayers,
          data.mentionedCoaches,
          data.relatedMatches,
        );
        if (!relations.ok) {
          return {
            status: "validation_error" as const,
            field: relations.field,
            message: relations.message,
          };
        }

        const existingUrls = existingPost.media.map((m) => m.url);
        const nextUrls = data.mediaUrls;
        const nextUrlSet = new Set(nextUrls);
        const existingUrlSet = new Set(existingUrls);

        const isMediaUnchanged =
          existingUrls.length === nextUrls.length &&
          existingUrls.every((url, idx) => url === nextUrls[idx]);

        let mediaMutation:
          | Prisma.MediaUpdateManyWithoutPostsNestedInput
          | undefined;
        let mediaIdsToPrune: string[] = [];

        if (!isMediaUnchanged) {
          const keptExisting = existingPost.media.filter((m) =>
            nextUrlSet.has(m.url),
          );
          const keptNext = nextUrls.filter((u) => existingUrlSet.has(u));
          const orderPreserved =
            keptExisting.length === keptNext.length &&
            keptExisting.every((m, idx) => m.url === keptNext[idx]);
          const onlyAppendedAtEnd = nextUrls
            .slice(0, keptNext.length)
            .every((u) => existingUrlSet.has(u));

          const baseMediaTime = Date.now();

          if (orderPreserved && onlyAppendedAtEnd) {
            const removedIds = existingPost.media
              .filter((m) => !nextUrlSet.has(m.url))
              .map((m) => m.id);
            const addedUrls = nextUrls.filter((u) => !existingUrlSet.has(u));

            mediaIdsToPrune = removedIds;
            mediaMutation = {
              ...(removedIds.length > 0
                ? { disconnect: removedIds.map((id) => ({ id })) }
                : {}),
              ...(addedUrls.length > 0
                ? {
                    create: addedUrls.map((url, idx) => ({
                      url,
                      type: "IMAGE",
                      createdAt: new Date(baseMediaTime + idx),
                    })),
                  }
                : {}),
            };
          } else {
            // Змінено порядок (напр. setAsCover): перезбираємо зв'язки у новому порядку
            const allExistingIds = existingPost.media.map((m) => m.id);
            mediaIdsToPrune = allExistingIds;
            mediaMutation = {
              ...(allExistingIds.length > 0
                ? { disconnect: allExistingIds.map((id) => ({ id })) }
                : {}),
              ...(nextUrls.length > 0
                ? {
                    create: nextUrls.map((url, idx) => ({
                      url,
                      type: "IMAGE",
                      createdAt: new Date(baseMediaTime + idx),
                    })),
                  }
                : {}),
            };
          }
        }

        const shouldSetPublishedAt =
          !existingPost.isPublished && data.isPublished;

        await tx.post.update({
          where: { id: validId },
          data: {
            type: data.type,
            teamContext: data.teamContext,
            isPublished: data.isPublished,
            ...(shouldSetPublishedAt ? { publishedAt: new Date() } : {}),
            translations: {
              upsert: [
                {
                  where: {
                    postId_language: { postId: validId, language: "uk" },
                  },
                  update: {
                    title: data.title_uk,
                    description: data.description_uk,
                    content: cleanContentUk,
                  },
                  create: {
                    language: "uk",
                    title: data.title_uk,
                    description: data.description_uk,
                    content: cleanContentUk,
                  },
                },
                ...(data.title_en && cleanContentEn
                  ? [
                      {
                        where: {
                          postId_language: { postId: validId, language: "en" },
                        },
                        update: {
                          title: data.title_en,
                          description: data.description_en,
                          content: cleanContentEn,
                        },
                        create: {
                          language: "en",
                          title: data.title_en,
                          description: data.description_en,
                          content: cleanContentEn,
                        },
                      },
                    ]
                  : []),
              ],
              ...(!(data.title_en && cleanContentEn)
                ? { deleteMany: { language: "en" } }
                : {}),
            },
            ...(mediaMutation ? { media: mediaMutation } : {}),
            mentionedPlayers: {
              set: data.mentionedPlayers.map((id) => ({ id })),
            },
            mentionedCoaches: {
              set: data.mentionedCoaches.map((id) => ({ id })),
            },
            relatedMatches: {
              set: data.relatedMatches.map((id) => ({ id })),
            },
          },
          select: { id: true },
        });

        if (mediaIdsToPrune.length > 0) {
          await tx.media.deleteMany({
            where: {
              id: { in: mediaIdsToPrune },
              posts: { none: {} },
              galleries: { none: {} },
              players: { none: {} },
              coaches: { none: {} },
              products: { none: {} },
            },
          });
        }

        const removedUrls = existingUrls.filter((url) => !nextUrlSet.has(url));
        const orphanedUrls = await findOrphanedMediaUrls(tx, removedUrls);

        return {
          status: "updated" as const,
          slug: existingPost.slug,
          players: [...existingPost.mentionedPlayers, ...relations.players],
          coaches: [...existingPost.mentionedCoaches, ...relations.coaches],
          matches: [...existingPost.relatedMatches, ...relations.matches],
          orphanedUrls,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Публікацію не знайдено" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message:
          "Неможливо редагувати архівну публікацію. Спочатку відновіть її.",
      };
    }
    if (txResult.status === "validation_error") {
      return {
        success: false,
        errors: { [txResult.field]: [txResult.message] },
        message: txResult.message,
      };
    }

    await deleteUploadThingFilesByUrls(txResult.orphanedUrls);

    revalidateNewsPaths({
      postSlugs: [txResult.slug],
      players: txResult.players,
      coaches: txResult.coaches,
      matches: txResult.matches,
    });

    return {
      success: true,
      message: "Публікацію успішно оновлено!",
      newSlug: txResult.slug,
    };
  } catch (error) {
    console.error("[news] updatePost failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2025") {
        return { success: false, message: "Публікацію не знайдено" };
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
      message: "Сталася помилка при оновленні публікації",
    };
  }
}
