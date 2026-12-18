"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { LOCALES } from "@/lib/constants";
import { getVerifiedAdmin } from "@/lib/dal";
import { prisma } from "@/lib/prisma";
import { createGallerySchema, entityIdSchema } from "@/lib/schemas";
import { deleteUploadThingFilesByUrls } from "@/lib/uploadthing-server";
import { generateGallerySlug } from "@/lib/utils/slugify";
import { Prisma } from "../../generated/prisma";

function revalidateGalleryPaths(slug?: string, matchSlug?: string) {
  LOCALES.forEach((locale) => {
    revalidatePath(`/${locale}/admin/gallery`);
    revalidatePath(`/${locale}/gallery`, "layout");

    if (slug) {
      revalidatePath(`/${locale}/gallery/${slug}`);
    }

    if (matchSlug) {
      revalidatePath(`/${locale}/matches/${matchSlug}`);
    }
  });
}

export type BoundGalleryData = z.input<typeof createGallerySchema>;

export type GalleryFormState = {
  errors?: {
    title_uk?: string[];
    title_en?: string[];
    coverUrl?: string[];
    mediaUrls?: string[];
    matchId?: string[];
    publishedAt?: string[];
  };
  message?: string | null;
  success?: boolean;
};

async function getGalleryMeta(id: string) {
  return prisma.gallery.findUnique({
    where: { id },
    select: {
      slug: true,
      matchId: true,
      match: {
        select: { slug: true },
      },
    },
  });
}

async function findOrphanedGalleryUrls(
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

export async function softDeleteGallery(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор галереї" };
  }

  const validId = parsedId.data;

  try {
    const gallery = await getGalleryMeta(validId);

    const archived = await prisma.gallery.updateMany({
      where: { id: validId, deletedAt: null },
      data: { deletedAt: new Date() },
    });

    if (archived.count === 0) {
      return {
        success: false,
        message: "Галерею не знайдено або вона вже в кошику",
      };
    }

    revalidateGalleryPaths(gallery?.slug, gallery?.match?.slug);
    return { success: true, message: "Галерею переміщено в кошик" };
  } catch (error) {
    console.error("[gallery] softDeleteGallery failed:", error);
    return { success: false, message: "Помилка архівації галереї" };
  }
}

export async function restoreGallery(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор галереї" };
  }

  const validId = parsedId.data;

  try {
    const gallery = await getGalleryMeta(validId);

    const restored = await prisma.gallery.updateMany({
      where: { id: validId, deletedAt: { not: null } },
      data: { deletedAt: null },
    });

    if (restored.count === 0) {
      return {
        success: false,
        message: "Галерею не знайдено або вона вже активна",
      };
    }

    revalidateGalleryPaths(gallery?.slug, gallery?.match?.slug);
    return { success: true, message: "Галерею успішно відновлено!" };
  } catch (error) {
    console.error("[gallery] restoreGallery failed:", error);
    return { success: false, message: "Помилка відновлення галереї" };
  }
}

export async function hardDeleteGallery(id: string) {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор галереї" };
  }

  const validId = parsedId.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const gallery = await tx.gallery.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            coverUrl: true,
            deletedAt: true,
            match: { select: { slug: true } },
            media: { select: { id: true, url: true } },
          },
        });

        if (!gallery || !gallery.deletedAt) {
          return { status: "not_archived" as const };
        }

        const deleted = await tx.gallery.deleteMany({
          where: { id: validId, deletedAt: { not: null } },
        });

        if (deleted.count === 0) {
          return { status: "not_archived" as const };
        }

        const mediaIds = gallery.media.map((m) => m.id);
        if (mediaIds.length > 0) {
          await tx.media.deleteMany({
            where: {
              id: { in: mediaIds },
              galleries: { none: {} },
              posts: { none: {} },
              players: { none: {} },
              coaches: { none: {} },
              products: { none: {} },
            },
          });
        }

        const orphanedUrls = await findOrphanedGalleryUrls(tx, [
          gallery.coverUrl,
          ...gallery.media.map((m) => m.url),
        ]);

        return {
          status: "deleted" as const,
          slug: gallery.slug,
          matchSlug: gallery.match?.slug,
          orphanedUrls,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_archived") {
      return {
        success: false,
        message: "Галерею не знайдено або вона не знаходиться в кошику",
      };
    }

    await deleteUploadThingFilesByUrls(txResult.orphanedUrls);
    revalidateGalleryPaths(txResult.slug, txResult.matchSlug);

    return {
      success: true,
      message: "Галерею остаточно видалено з бази даних!",
    };
  } catch (error) {
    console.error("[gallery] hardDeleteGallery failed:", error);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2034"
    ) {
      return {
        success: false,
        message: "Конфлікт одночасного оновлення. Спробуйте ще раз.",
      };
    }
    return { success: false, message: "Помилка при остаточному видаленні." };
  }
}

export async function createGallery(
  boundData: BoundGalleryData,
  _prevState: GalleryFormState | undefined,
  _formData: FormData,
): Promise<GalleryFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const validatedFields = createGallerySchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const data = validatedFields.data;
  const slug = generateGallerySlug(data.title_en, data.title_uk);

  const translations = [{ language: "uk", title: data.title_uk }];
  if (data.title_en) {
    translations.push({ language: "en", title: data.title_en });
  }

  try {
    let matchSlug: string | undefined;
    if (data.matchId) {
      const match = await prisma.match.findFirst({
        where: { id: data.matchId, deletedAt: null },
        select: { slug: true },
      });
      if (!match) {
        return {
          success: false,
          errors: { matchId: ["Обраний матч не знайдено або його видалено"] },
          message: "Перевірте правильність заповнення полів",
        };
      }
      matchSlug = match.slug;
    }

    await prisma.gallery.create({
      data: {
        slug,
        coverUrl: data.coverUrl,
        matchId: data.matchId ?? null,
        publishedAt: data.publishedAt ?? new Date(),
        translations: {
          create: translations,
        },
        media: {
          create: data.mediaUrls.map((url) => ({
            url,
            type: "IMAGE",
          })),
        },
      },
      select: { id: true },
    });

    revalidateGalleryPaths(slug, matchSlug);

    return {
      success: true,
      message: "Галерею успішно створено!",
    };
  } catch (error) {
    console.error("[gallery] createGallery failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        return {
          success: false,
          message: "Конфлікт унікальності слага. Спробуйте ще раз.",
        };
      }
      if (error.code === "P2003") {
        return {
          success: false,
          errors: { matchId: ["Обраний матч не знайдено"] },
          message: "Перевірте правильність заповнення полів",
        };
      }
    }
    return {
      success: false,
      message: "Сталася помилка при створенні галереї",
    };
  }
}

export async function updateGallery(
  id: string,
  boundData: BoundGalleryData,
  _prevState: GalleryFormState | undefined,
  _formData: FormData,
): Promise<GalleryFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав для виконання цієї дії" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор галереї" };
  }

  const validatedFields = createGallerySchema.safeParse(boundData);
  if (!validatedFields.success) {
    return {
      success: false,
      errors: validatedFields.error.flatten().fieldErrors,
      message: "Перевірте правильність заповнення полів",
    };
  }

  const validId = parsedId.data;
  const data = validatedFields.data;

  try {
    const txResult = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.gallery.findUnique({
          where: { id: validId },
          select: {
            slug: true,
            coverUrl: true,
            matchId: true,
            deletedAt: true,
            match: { select: { slug: true } },
            media: { select: { id: true, url: true } },
          },
        });

        if (!existing) {
          return { status: "not_found" as const };
        }
        if (existing.deletedAt) {
          return { status: "archived" as const };
        }

        let newMatchSlug: string | undefined;
        if (data.matchId && data.matchId !== existing.matchId) {
          const match = await tx.match.findFirst({
            where: { id: data.matchId, deletedAt: null },
            select: { slug: true },
          });
          if (!match) {
            return { status: "match_not_found" as const };
          }
          newMatchSlug = match.slug;
        }

        const nextUrlSet = new Set(data.mediaUrls);
        const existingUrlSet = new Set(existing.media.map((m) => m.url));

        const removedMedia = existing.media.filter(
          (m) => !nextUrlSet.has(m.url),
        );
        const removedMediaIds = removedMedia.map((m) => m.id);
        const addedUrls = data.mediaUrls.filter(
          (url) => !existingUrlSet.has(url),
        );

        await tx.gallery.update({
          where: { id: validId },
          data: {
            coverUrl: data.coverUrl,
            matchId: data.matchId ?? null,
            ...(data.publishedAt !== undefined
              ? { publishedAt: data.publishedAt }
              : {}),
            translations: {
              upsert: [
                {
                  where: {
                    galleryId_language: { galleryId: validId, language: "uk" },
                  },
                  update: { title: data.title_uk },
                  create: { language: "uk", title: data.title_uk },
                },
                ...(data.title_en
                  ? [
                      {
                        where: {
                          galleryId_language: {
                            galleryId: validId,
                            language: "en",
                          },
                        },
                        update: { title: data.title_en },
                        create: { language: "en", title: data.title_en },
                      },
                    ]
                  : []),
              ],
              ...(!data.title_en ? { deleteMany: { language: "en" } } : {}),
            },
            media: {
              ...(removedMediaIds.length > 0
                ? {
                    disconnect: removedMediaIds.map((mediaId) => ({
                      id: mediaId,
                    })),
                  }
                : {}),
              ...(addedUrls.length > 0
                ? {
                    create: addedUrls.map((url) => ({
                      url,
                      type: "IMAGE",
                    })),
                  }
                : {}),
            },
          },
          select: { id: true },
        });

        if (removedMediaIds.length > 0) {
          await tx.media.deleteMany({
            where: {
              id: { in: removedMediaIds },
              galleries: { none: {} },
              posts: { none: {} },
              players: { none: {} },
              coaches: { none: {} },
              products: { none: {} },
            },
          });
        }

        const candidateUrls = [
          ...removedMedia.map((m) => m.url),
          ...(existing.coverUrl !== data.coverUrl ? [existing.coverUrl] : []),
        ].filter((url) => url !== data.coverUrl && !nextUrlSet.has(url));

        const orphanedUrls = await findOrphanedGalleryUrls(tx, candidateUrls);

        return {
          status: "updated" as const,
          slug: existing.slug,
          oldMatchSlug: existing.match?.slug,
          newMatchSlug,
          orphanedUrls,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (txResult.status === "not_found") {
      return { success: false, message: "Галерею не знайдено" };
    }
    if (txResult.status === "archived") {
      return {
        success: false,
        message: "Неможливо редагувати архівну галерею. Спочатку відновіть її.",
      };
    }
    if (txResult.status === "match_not_found") {
      return {
        success: false,
        errors: { matchId: ["Обраний матч не знайдено або його видалено"] },
        message: "Перевірте правильність заповнення полів",
      };
    }

    await deleteUploadThingFilesByUrls(txResult.orphanedUrls);
    revalidateGalleryPaths(txResult.slug, txResult.oldMatchSlug);

    if (
      txResult.newMatchSlug &&
      txResult.newMatchSlug !== txResult.oldMatchSlug
    ) {
      revalidateGalleryPaths(undefined, txResult.newMatchSlug);
    }

    return {
      success: true,
      message: "Галерею успішно оновлено!",
    };
  } catch (error) {
    console.error("[gallery] updateGallery failed:", error);
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2003") {
        return {
          success: false,
          errors: { matchId: ["Обраний матч не знайдено"] },
          message: "Перевірте правильність заповнення полів",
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
      message: "Сталася помилка при оновленні галереї",
    };
  }
}
