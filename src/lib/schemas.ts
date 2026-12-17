import z from "zod";
import { zEmail, zPassword, zPhone } from "./utils/validations";
import { MIN_NAME_LENGTH, MIN_PASSWORD_LENGTH } from "./constants";
import {
  Demographic,
  EventType,
  MatchStatus,
  OrderStatusEnum,
  PlayerPosition,
  PostType,
  TeamContext,
} from "../../generated/prisma";

export const SignInSchema = z.object({
  email: zEmail(),
  password: z.string(),
});

export const createLoginSchema = (
  t: (key: string, values?: Record<string, string | number>) => string,
) =>
  z.object({
    email: zEmail(t("invalidEmail")),
    password: zPassword(t("weakPassword", { min: MIN_PASSWORD_LENGTH })),
  });

export const createRegisterSchema = (
  t: (key: string, values?: Record<string, string | number>) => string,
) =>
  z.object({
    name: z
      .string()
      .trim()
      .min(MIN_NAME_LENGTH, {
        message: t("invalidName", { min: MIN_NAME_LENGTH }),
      })
      .max(100, {
        message: t("invalidData"),
      }),
    email: zEmail(t("invalidEmail")),
    password: zPassword(t("weakPassword", { min: MIN_PASSWORD_LENGTH })),
  });

export const createProfileSchema = (
  t: (key: string, values?: Record<string, string | number>) => string,
) => {
  return z
    .object({
      name: z.string().min(MIN_NAME_LENGTH, t("nameTooShort")),
      image: z.string().nullish(),
      currentPassword: z.string().optional(),
      newPassword: z.preprocess(
        (val) => (val === "" ? undefined : val),
        zPassword(t("weakPassword", { min: MIN_PASSWORD_LENGTH })).optional(),
      ),
      confirmPassword: z.string().optional(),
    })
    .refine(
      (data) => {
        if (data.newPassword && !data.currentPassword) {
          return false;
        }
        return true;
      },
      {
        message: t("currentPasswordRequired"),
        path: ["currentPassword"],
      },
    )
    .refine(
      (data) => {
        if (data.newPassword && data.newPassword !== data.confirmPassword) {
          return false;
        }
        return true;
      },
      {
        message: t("passwordsDoNotMatch"),
        path: ["confirmPassword"],
      },
    );
};

export const createCheckoutSchema = (
  t: (key: string, values?: Record<string, string | number>) => string,
) =>
  z.object({
    firstName: z
      .string()
      .trim()
      .min(2, t("tooShort"))
      .max(80, t("invalidData")),
    lastName: z
      .string()
      .trim()
      .min(2, t("tooShort"))
      .max(80, t("invalidData")),
    email: zEmail(t("invalidEmail")),
    phone: zPhone(t("invalidPhone")),
    city: z.string().trim().min(2, t("tooShort")).max(100, t("invalidData")),
    postalCode: z.string().trim().max(32, t("invalidData")).optional(),
    address: z.string().trim().max(200, t("invalidData")).optional(),
  });
  
export const createLinkOrderSchema = (
  t: (key: string, values?: Record<string, string | number>) => string,
) => {
  return z.object({
    orderId: z
      .string()
      .trim()
      .regex(/^#?[a-zA-Z0-9]{6}$/, t("orderIdRequired")),
    phone: zPhone(t("phoneRequired")),
  });
};

export const createPostSchema = z.object({
  title_uk: z.string().min(3, "Заголовок має містити мінімум 3 символи"),
  description_uk: z.string().optional(),
  content_uk: z.string().min(10, "Текст новини занадто короткий"),
  title_en: z.string().optional(),
  description_en: z.string().optional(),
  content_en: z.string().optional(),
  type: z.nativeEnum(PostType),
  teamContext: z.nativeEnum(TeamContext),
  isPublished: z.boolean().default(true),
  publishedAt: z.date().optional(),
  mentionedPlayers: z.array(z.string()).optional(),
  mentionedCoaches: z.array(z.string()).optional(),
  relatedMatches: z.array(z.string()).optional(),
  mediaUrls: z.array(z.string()).optional(),
});

export const createPlayerSchema = z.object({
  name_uk: z.string().min(2, "Ім'я обов'язкове"),
  bio_uk: z.string().optional(),
  name_en: z.string().optional(),
  bio_en: z.string().optional(),
  number: z.coerce
    .number()
    .min(1, "Номер має бути більше 0")
    .max(99, "Номер має бути до 99"),
  position: z.nativeEnum(PlayerPosition),
  teamContext: z.nativeEnum(TeamContext),
  avatarUrl: z.string().optional(),
  isManualAvatar: z.boolean().default(false),
  mediaUrls: z.array(z.string()).default([]),
  birthDate: z.coerce.date().optional(),
  height: z.coerce.number().optional(),
  weight: z.coerce.number().optional(),
  nationality: z.string().max(10).optional(),
  initialMatches: z.coerce.number().default(0),
  initialGoals: z.coerce.number().default(0),
  initialAssists: z.coerce.number().default(0),
  initialCleanSheets: z.coerce.number().default(0),
  initialGoalsConceded: z.coerce.number().default(0),
});

export const createCoachSchema = z.object({
  name_uk: z.string().min(2, "Ім'я обов'язкове"),
  role_uk: z.string().min(2, "Посада обов'язкова"),
  bio_uk: z.string().optional(),
  name_en: z.string().optional(),
  role_en: z.string().optional(),
  bio_en: z.string().optional(),
  teamContext: z.nativeEnum(TeamContext),
  avatarUrl: z.string().optional(),
  mediaUrls: z.array(z.string()).default([]),
  birthDate: z.coerce.date().optional(),
  nationality: z.string().max(10).optional(),
});

export const seasonSchema = z
  .object({
    name: z.string().min(4, "Назва обов'язкова (наприклад: 2025/2026)"),
    sofascoreId: z.coerce.number().nullable().optional(),
    startDate: z
      .string({ required_error: "Оберіть дату початку" })
      .min(1, "Оберіть дату початку")
      .transform((str) => new Date(str)),
    endDate: z
      .string({ required_error: "Оберіть дату завершення" })
      .min(1, "Оберіть дату завершення")
      .transform((str) => new Date(str)),

    isActive: z.boolean().default(false),
  })
  .refine((data) => data.startDate <= data.endDate, {
    message: "Дата завершення не може бути раніше дати початку",
    path: ["endDate"],
  });

export const tournamentSchema = z.object({
  name_uk: z.string().min(2, "Назва українською обов'язкова"),
  name_en: z.string().min(2, "Назва англійською обов'язкова"),
  sofascoreId: z.coerce.number().nullable().optional(),
  hasStandings: z.boolean().default(false),
  teamContext: z.nativeEnum(TeamContext).default(TeamContext.MAIN_TEAM),
});

export const dictionarySchema = z.object({
  name_uk: z
    .string()
    .trim()
    .min(1, "Назва українською обов'язкова")
    .max(100, "Назва занадто довга (макс. 100 символів)"),
  name_en: z
    .string()
    .trim()
    .min(1, "Назва англійською обов'язкова")
    .max(100, "Назва занадто довга (макс. 100 символів)"),
});

export const opponentSchema = z.object({
  name_uk: z.string().min(1, "Назва українською обов'язкова"),
  name_en: z.string().min(1, "Назва англійською обов'язкова"),
  sofascoreId: z.number().nullable().optional(),
  logoUrl: z.string().nullable().optional(),
});

export const createManualMatchSchema = z.object({
  seasonId: z.string().min(1, "Оберіть сезон"),
  tournamentId: z.string().min(1, "Оберіть турнір"),
  opponentId: z.string().min(1, "Оберіть суперника"),
  date: z.date({ required_error: "Вкажіть дату матчу" }),
  isHomeGame: z.boolean(),
  teamContext: z.nativeEnum(TeamContext),
  stadium: z.string().optional(),
  homeCoachName: z.string().optional(),
  awayCoachName: z.string().optional(),
  round: z.coerce.number().optional(),
});

const lineupSchema = z.object({
  playerId: z.string(),
  isStarter: z.boolean().default(false),
  played: z.boolean().default(false),
});

const eventSchema = z.object({
  type: z.nativeEnum(EventType),
  minute: z.number().min(1).max(130),
  playerId: z.string().optional().nullable(),
  customPlayerName: z.string().optional().nullable(),
  isOpponent: z.boolean().default(false),
});

export const updateMatchSchema = z.object({
  seasonId: z.string().min(1, "Оберіть сезон"),
  tournamentId: z.string().min(1, "Оберіть турнір"),
  opponentId: z.string().min(1, "Оберіть суперника"),
  date: z.coerce.date({
    required_error: "Вкажіть дату матчу",
    invalid_type_error: "Невірна дата",
  }),
  isHomeGame: z.boolean(),
  teamContext: z.nativeEnum(TeamContext),
  status: z.nativeEnum(MatchStatus),
  round: z.coerce.number().optional().nullable(),
  homeScore: z.coerce.number().optional().nullable(),
  awayScore: z.coerce.number().optional().nullable(),
  stadium: z.string().optional().nullable(),
  homeCoachName: z.string().optional().nullable(),
  awayCoachName: z.string().optional().nullable(),
  highlightsUrl: z
    .string()
    .url("Невірний формат URL")
    .optional()
    .nullable()
    .or(z.literal("")),
  postMatchUrl: z
    .string()
    .url("Невірний формат URL")
    .optional()
    .nullable()
    .or(z.literal("")),
  emeraldGangLineup: z.array(lineupSchema).optional(),
  events: z.array(eventSchema).optional(),
});

export const createGallerySchema = z.object({
  title_uk: z.string().min(1, "Введіть назву галереї українською"),
  title_en: z.string().optional(),
  coverUrl: z.string().url("Некоректне посилання на обкладинку"),
  mediaUrls: z
    .array(z.string().url("Некоректне посилання на медіа"))
    .min(1, "Додайте хоча б одне фото/відео"),
  matchId: z.string().optional().nullable(),
  publishedAt: z.coerce.date().optional(),
});

export const categorySchema = z.object({
  name_uk: z
    .string()
    .trim()
    .min(2, "Українська назва має містити мінімум 2 символи")
    .max(80, "Українська назва занадто довга (макс. 80 символів)"),
  name_en: z
    .string()
    .trim()
    .min(2, "Англійська назва має містити мінімум 2 символи")
    .max(80, "Англійська назва занадто довга (макс. 80 символів)"),
});

export const productSchema = z.object({
  name_uk: z.string().min(2, "Назва українською обов'язкова"),
  name_en: z.string().min(2, "Назва англійською обов'язкова"),
  description_uk: z.string().min(10, "Опис українською занадто короткий"),
  description_en: z.string().min(10, "Опис англійською занадто короткий"),
  categoryId: z.string().min(1, "Оберіть категорію"),
  demographic: z.nativeEnum(Demographic).default(Demographic.UNISEX),
  price: z.coerce.number().min(0.01, "Ціна має бути більшою за 0"),
  salePrice: z.coerce.number().min(0).optional().nullable(),
  isOnSale: z.boolean().default(false),
  isFeatured: z.boolean().default(false),
  isArchived: z.boolean().default(false),
  color: z.string().optional().nullable(),
  apparelType: z.string().optional().nullable(),
  seasonYear: z.string().optional().nullable(),
  matchType: z.string().optional().nullable(),
  relatedPlayerIds: z.array(z.string()).optional(),
  mediaUrls: z.array(z.string()).optional(),
  variants: z
    .array(
      z.object({
        size: z.string().min(1, "Вкажіть розмір"),
        stock: z.coerce.number().min(0, "Залишок не може бути від'ємним"),
        sku: z.string().optional().nullable(),
      }),
    )
    .min(1, "Додайте хоча б один розмір")
    .refine(
      (variants) => {
        const sizes = variants.map((v) => v.size.toUpperCase().trim());
        return sizes.length === new Set(sizes).size;
      },
      {
        message:
          "У товарі є дублікати розмірів. Кожен розмір можна додати лише один раз.",
      },
    ),
});

export const colorSchema = z.object({
  name_uk: z
    .string()
    .trim()
    .min(1, "Введіть назву українською")
    .max(80, "Назва занадто довга (макс. 80 символів)"),
  name_en: z
    .string()
    .trim()
    .min(1, "Введіть назву англійською")
    .max(80, "Назва занадто довга (макс. 80 символів)"),
  hexCode: z
    .string()
    .trim()
    .regex(
      /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/,
      "Некоректний HEX-код (напр. #FF0000)",
    ),
});

export const apparelTypeSchema = z.object({
  name_uk: z
    .string()
    .trim()
    .min(1, "Введіть назву українською")
    .max(80, "Назва занадто довга (макс. 80 символів)"),
  name_en: z
    .string()
    .trim()
    .min(1, "Введіть назву англійською")
    .max(80, "Назва занадто довга (макс. 80 символів)"),
});

export const linesSchema = z
  .array(
    z.object({
      productId: z.string().trim().min(1).max(64),
      variantId: z.string().trim().min(1).max(64).nullable(),
    }),
  )
  .max(50);

export const teamContextSchema = z.enum([
  TeamContext.MAIN_TEAM,
  TeamContext.RESERVE,
  TeamContext.U21,
  TeamContext.U19,
  TeamContext.WOMEN,
  TeamContext.GENERAL,
]);

export const orderIdSchema = z.string().trim().min(1);
export const guestTokenSchema = z.string().trim().min(1);

export const manualOrderStatusSchema = z.enum([
  OrderStatusEnum.PENDING,
  OrderStatusEnum.PAID,
  OrderStatusEnum.SHIPPED,
  OrderStatusEnum.DELIVERED,
]);

export const isPaidSchema = z.boolean();

export const entityIdSchema = z.string().trim().min(1).max(128);

export const standingsSyncInputSchema = z.object({
  teamContext: teamContextSchema.optional(),
  tournamentId: entityIdSchema.optional(),
  seasonId: entityIdSchema.optional(),
});

export const bootstrapInputSchema = z.object({
  seasonId: entityIdSchema.optional(),
});

export const deliveryMethodSchema = z.enum(["branch", "postomat", "courier"]);
export const paymentMethodSchema = z.enum(["card", "cod"]);

const checkoutCartItemSchema = z.object({
  productId: z.string().trim().min(1).max(128),
  variantId: z.string().trim().min(1).max(128),
  quantity: z.number().int().min(1).max(99),
  customName: z.string().trim().max(50).nullable().optional(),
  customNumber: z.string().trim().max(10).nullable().optional(),
});

export const checkoutCartSchema = z
  .array(checkoutCartItemSchema)
  .min(1)
  .max(50);

export const sofascoreSeasonRowSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().nullish(),
  year: z.string().trim().min(1).max(32),
});

export const sofascoreStandingRowSchema = z.object({
  position: z.number().int(),
  points: z.number(),
  matches: z.number().int(),
  wins: z.number().int(),
  draws: z.number().int(),
  losses: z.number().int(),
  scoresFor: z.number().int(),
  scoresAgainst: z.number().int(),
  team: z.object({
    id: z.number().int(),
    name: z.string().trim().min(1),
  }),
});

export const sofascoreStandingsResponseSchema = z.object({
  standings: z
    .array(
      z.object({
        rows: z.array(sofascoreStandingRowSchema),
      }),
    )
    .min(1),
});

export const analyticsPeriodSchema = z.enum([
  "7d",
  "30d",
  "90d",
  "12m",
  "year",
  "all",
]);

export const sizeBreakdownInputSchema = z.object({
  period: analyticsPeriodSchema,
  productId: z.string().trim().min(1).max(128),
});
