"use server";

import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { LOCALES } from "@/lib/constants";
import { dictionarySchema, entityIdSchema } from "@/lib/schemas";
import { getVerifiedAdmin } from "@/lib/dal";
import { Prisma } from "../../generated/prisma";

export type BoundDictionaryData = z.infer<typeof dictionarySchema>;

export type DictionaryFormState = {
  success: boolean;
  message: string;
  errors?: Record<string, string[]>;
};

export async function updateDictionaryEntry(
  id: string,
  boundData: BoundDictionaryData,
  _prevState: DictionaryFormState | undefined,
  _formData: FormData,
): Promise<DictionaryFormState | undefined> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsedId = entityIdSchema.safeParse(id);
  if (!parsedId.success) {
    return { success: false, message: "Некоректний ідентифікатор запису" };
  }

  const validatedFields = dictionarySchema.safeParse(boundData);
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
    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.teamDictionary.findUnique({
        where: { id: validId },
        select: {
          id: true,
          originalName: true,
          teamContext: true,
          translations: { select: { name: true } },
        },
      });

      if (!existing) {
        return null;
      }

      await tx.teamDictionary.update({
        where: { id: validId },
        data: {
          translations: {
            upsert: [
              {
                where: {
                  teamDictionaryId_language: {
                    teamDictionaryId: validId,
                    language: "uk",
                  },
                },
                update: { name: data.name_uk },
                create: { language: "uk", name: data.name_uk },
              },
              {
                where: {
                  teamDictionaryId_language: {
                    teamDictionaryId: validId,
                    language: "en",
                  },
                },
                update: { name: data.name_en },
                create: { language: "en", name: data.name_en },
              },
            ],
          },
        },
        select: { id: true },
      });

      const candidateNames = [
        ...new Set(
          [
            existing.originalName.trim(),
            ...existing.translations.map((tr) => tr.name.trim()),
            data.name_uk,
            data.name_en,
          ].filter(Boolean),
        ),
      ];

      if (candidateNames.length > 0) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE "Standing" AS s
          SET "teamName" = ${existing.originalName}
          FROM "TournamentSeason" AS ts
          INNER JOIN "Tournament" AS t ON t.id = ts."tournamentId"
          WHERE s."tournamentSeasonId" = ts.id
            AND t."teamContext"::text = ${existing.teamContext}
            AND BTRIM(s."teamName") IN (${Prisma.join(candidateNames)})
        `);
      }

      return existing.id;
    });

    if (!updated) {
      return { success: false, message: "Запис у словнику не знайдено" };
    }

    LOCALES.forEach((locale) => {
      revalidatePath(`/${locale}/admin/tournaments`, "layout");
      revalidatePath(`/${locale}/standings`, "layout");
      revalidatePath(`/${locale}/matches`, "layout");
      revalidatePath(`/${locale}/news`, "layout");
      revalidatePath(`/${locale}`);
    });

    return { success: true, message: "Переклад успішно оновлено!" };
  } catch (error) {
    console.error("[dictionary] updateDictionaryEntry failed:", error);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      return { success: false, message: "Запис у словнику не знайдено" };
    }
    return { success: false, message: "Помилка при оновленні словника" };
  }
}
