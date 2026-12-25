import z from "zod";
import {
  zEmail,
  zOptionalPrice,
  zPassword,
  zPhone,
  zStrictInt,
  zStrictPrice,
} from "./utils/validations";
import {
  ALLOWED_IMAGE_HOSTS,
  ALLOWED_OPPONENT_LOGO_HOSTS,
  ALLOWED_TEAM_AVATAR_HOSTS,
  INT_STR_RE,
  ISO_DATE_ONLY_RE,
  ISO_DATETIME_RE,
  MAX_PASSWORD_LENGTH,
  MIN_NAME_LENGTH,
  MIN_PASSWORD_LENGTH,
  POSITIVE_INT_STR_RE,
  POSTGRES_INT4_MAX,
} from "./constants";
import {
  Demographic,
  EventType,
  MatchStatus,
  OrderStatusEnum,
  PlayerPosition,
  PostType,
  TeamContext,
} from "../../generated/prisma";

export const entityIdSchema = z.string().trim().min(1).max(128);

function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (
    year < 1900 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export const SignInSchema = z.object({
  email: zEmail(),
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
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

const zOptionalProfileImageUrl = (message: string) =>
  z
    .string()
    .trim()
    .max(2048, message)
    .nullish()
    .transform((val, ctx) => {
      if (!val) return null;
      try {
        const parsed = new URL(val);
        if (
          parsed.protocol !== "https:" ||
          !ALLOWED_IMAGE_HOSTS.has(parsed.hostname)
        ) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message });
          return z.NEVER;
        }
        return val;
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        return z.NEVER;
      }
    });

export const createProfileSchema = (
  t: (key: string, values?: Record<string, string | number>) => string,
) => {
  return z
    .object({
      name: z
        .string()
        .trim()
        .min(MIN_NAME_LENGTH, t("nameTooShort"))
        .max(100, t("nameTooLong")),
      image: zOptionalProfileImageUrl(t("invalidImageUrl")),
      currentPassword: z.string().max(128, t("invalidData")).optional(),
      newPassword: z.preprocess(
        (val) => (val === "" ? undefined : val),
        zPassword(t("weakPassword", { min: MIN_PASSWORD_LENGTH })).optional(),
      ),
      confirmPassword: z.string().max(128, t("invalidData")).optional(),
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
    lastName: z.string().trim().min(2, t("tooShort")).max(80, t("invalidData")),
    email: zEmail(t("invalidEmail")),
    phone: zPhone(t("invalidPhone")),
    city: z.string().trim().min(2, t("tooShort")).max(100, t("invalidData")),
    postalCode: z.string().trim().max(32, t("invalidData")).optional(),
    address: z.string().trim().max(200, t("invalidData")).optional(),
  });

const zSafeImageUrl = (message: string) =>
  z
    .string()
    .trim()
    .max(2048, message)
    .refine(
      (val) => {
        try {
          const parsed = new URL(val);
          return (
            parsed.protocol === "https:" &&
            ALLOWED_IMAGE_HOSTS.has(parsed.hostname)
          );
        } catch {
          return false;
        }
      },
      { message },
    );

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

const extractVisibleText = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/ /gi, " ")
    .replace(/\s+/g, " ")
    .trim();

const zUniqueIdList = (max: number, message: string) =>
  z
    .array(entityIdSchema)
    .max(max, message)
    .optional()
    .transform((ids) => (ids ? [...new Set(ids)] : []));

export const createPostSchema = z
  .object({
    title_uk: z
      .string()
      .trim()
      .min(3, "Заголовок має містити мінімум 3 символи")
      .max(200, "Заголовок занадто довгий (макс. 200 символів)"),
    description_uk: z
      .string()
      .trim()
      .max(500, "Короткий опис занадто довгий (макс. 500 символів)")
      .optional()
      .nullable()
      .transform((val) => (val && val.length > 0 ? val : null)),
    content_uk: z
      .string()
      .trim()
      .min(10, "Текст новини занадто короткий")
      .max(100_000, "Текст новини занадто довгий"),
    title_en: z
      .string()
      .trim()
      .max(200, "Англійський заголовок занадто довгий (макс. 200 символів)")
      .optional()
      .nullable()
      .transform((val) => (val && val.length > 0 ? val : null)),
    description_en: z
      .string()
      .trim()
      .max(500, "Англійський опис занадто довгий (макс. 500 символів)")
      .optional()
      .nullable()
      .transform((val) => (val && val.length > 0 ? val : null)),
    content_en: z
      .string()
      .trim()
      .max(100_000, "Англійський текст занадто довгий")
      .optional()
      .nullable()
      .transform((val) =>
        val && extractVisibleText(val).length > 0 ? val : null,
      ),
    type: z.nativeEnum(PostType),
    teamContext: z.nativeEnum(TeamContext),
    isPublished: z.boolean().default(true),
    publishedAt: z.date().optional(),
    mentionedPlayers: zUniqueIdList(50, "Максимум 50 гравців у зв'язках"),
    mentionedCoaches: zUniqueIdList(20, "Максимум 20 тренерів у зв'язках"),
    relatedMatches: zUniqueIdList(20, "Максимум 20 матчів у зв'язках"),
    mediaUrls: z
      .array(zSafeImageUrl("Некоректне посилання на зображення"))
      .max(4, "Максимум 4 зображення")
      .optional()
      .transform((urls) => (urls ? [...new Set(urls)] : [])),
  })
  .superRefine((data, ctx) => {
    if (extractVisibleText(data.content_uk).length < 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["content_uk"],
        message: "Текст новини має містити мінімум 10 символів",
      });
    }

    const hasAnyEn = Boolean(
      data.title_en || data.description_en || data.content_en,
    );
    if (hasAnyEn) {
      if (!data.title_en || data.title_en.length < 3) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["title_en"],
          message: "Для англійської версії введіть заголовок (мін. 3 символи)",
        });
      }
      if (!data.content_en || extractVisibleText(data.content_en).length < 10) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["content_en"],
          message: "Для англійської версії введіть текст (мін. 10 символів)",
        });
      }
    }
  });

const zOptionalTrimmedString = (max: number, message: string) =>
  z
    .string()
    .trim()
    .max(max, message)
    .optional()
    .nullable()
    .transform((val) => (val && val.length > 0 ? val : null));

const zOptionalHttpsUrl = (message: string) =>
  z
    .string()
    .trim()
    .max(2048, message)
    .optional()
    .nullable()
    .transform((val, ctx) => {
      if (!val) return null;
      try {
        const parsed = new URL(val);
        if (parsed.protocol !== "https:") {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message });
          return z.NEVER;
        }
        return val;
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        return z.NEVER;
      }
    });

const zOptionalTeamAvatarUrl = (message: string) =>
  z
    .string()
    .trim()
    .max(2048, message)
    .nullish()
    .transform((val, ctx) => {
      if (!val) return null;
      try {
        const parsed = new URL(val);
        if (
          parsed.protocol !== "https:" ||
          !ALLOWED_TEAM_AVATAR_HOSTS.has(parsed.hostname)
        ) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message });
          return z.NEVER;
        }
        return val;
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        return z.NEVER;
      }
    });

const zOptionalStrictInt = (
  min: number,
  max: number,
  invalidMsg: string,
  rangeMsg: string,
) =>
  z
    .union([z.number(), z.string()])
    .nullable()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined || val === null) return null;
      let num: number;
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (!trimmed) return null;
        if (!INT_STR_RE.test(trimmed)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
          return z.NEVER;
        }
        num = Number(trimmed);
      } else {
        num = val;
      }

      if (!Number.isFinite(num) || !Number.isInteger(num)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
        return z.NEVER;
      }
      if (num < min || num > max) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: rangeMsg });
        return z.NEVER;
      }
      return num;
    });

const zOptionalBirthDate = (invalidMsg: string) =>
  z
    .union([z.date(), z.string()])
    .nullable()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined || val === null) return null;
      let parsed: Date;
      if (val instanceof Date) {
        if (Number.isNaN(val.getTime())) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
          return z.NEVER;
        }
        parsed = val;
      } else {
        const trimmed = val.trim();
        if (!trimmed) return null;
        const dateOnly = ISO_DATE_ONLY_RE.exec(trimmed);
        if (dateOnly) {
          const y = Number(dateOnly[1]);
          const m = Number(dateOnly[2]);
          const d = Number(dateOnly[3]);
          if (!isValidCalendarDate(y, m, d)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
            return z.NEVER;
          }
          parsed = new Date(Date.UTC(y, m - 1, d));
        } else {
          const dateTime = ISO_DATETIME_RE.exec(trimmed);
          if (!dateTime) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
            return z.NEVER;
          }
          const y = Number(dateTime[1]);
          const m = Number(dateTime[2]);
          const d = Number(dateTime[3]);
          parsed = new Date(trimmed);
          if (!isValidCalendarDate(y, m, d) || Number.isNaN(parsed.getTime())) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
            return z.NEVER;
          }
        }
      }

      const year = parsed.getUTCFullYear();
      if (year < 1920 || parsed.getTime() > Date.now()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
        return z.NEVER;
      }
      return parsed;
    });

const zTeamMediaUrls = (maxCount: number) =>
  z
    .array(zSafeImageUrl("Некоректне посилання на зображення"))
    .max(maxCount, `Максимум ${maxCount} зображень`)
    .optional()
    .transform((urls) => (urls ? [...new Set(urls)] : []));

export const createCoachSchema = z.object({
  name_uk: z
    .string()
    .trim()
    .min(2, "Ім'я обов'язкове")
    .max(150, "Ім'я занадто довге (макс. 150 символів)"),
  role_uk: z
    .string()
    .trim()
    .min(2, "Посада обов'язкова")
    .max(120, "Посада занадто довга (макс. 120 символів)"),
  bio_uk: zOptionalTrimmedString(10_000, "Біографія занадто довга"),
  name_en: zOptionalTrimmedString(150, "Англійське ім'я занадто довге"),
  role_en: zOptionalTrimmedString(120, "Англійська посада занадто довга"),
  bio_en: zOptionalTrimmedString(10_000, "Англійська біографія занадто довга"),
  teamContext: z.nativeEnum(TeamContext),
  avatarUrl: zOptionalTeamAvatarUrl("Некоректне посилання на аватар"),
  mediaUrls: zTeamMediaUrls(10),
  birthDate: zOptionalBirthDate("Некоректна дата народження"),
  nationality: zOptionalTrimmedString(10, "Код національності занадто довгий"),
});

export const createPlayerSchema = z.object({
  name_uk: z
    .string()
    .trim()
    .min(2, "Ім'я обов'язкове")
    .max(150, "Ім'я занадто довге (макс. 150 символів)"),
  bio_uk: zOptionalTrimmedString(10_000, "Біографія занадто довга"),
  name_en: zOptionalTrimmedString(150, "Англійське ім'я занадто довге"),
  bio_en: zOptionalTrimmedString(10_000, "Англійська біографія занадто довга"),
  number: zStrictInt(
    1,
    99,
    "Вкажіть коректний ігровий номер",
    "Номер має бути цілим числом від 1 до 99",
  ),
  position: z.nativeEnum(PlayerPosition),
  teamContext: z.nativeEnum(TeamContext),
  avatarUrl: zOptionalTeamAvatarUrl("Некоректне посилання на аватар"),
  isManualAvatar: z.boolean().default(false),
  mediaUrls: zTeamMediaUrls(10),
  birthDate: zOptionalBirthDate("Некоректна дата народження"),
  height: zOptionalStrictInt(
    100,
    250,
    "Вкажіть коректний зріст",
    "Зріст має бути цілим числом від 100 до 250 см",
  ),
  weight: zOptionalStrictInt(
    30,
    150,
    "Вкажіть коректну вагу",
    "Вага має бути цілим числом від 30 до 150 кг",
  ),
  nationality: zOptionalTrimmedString(10, "Код національності занадто довгий"),
  initialMatches: zStrictInt(
    0,
    2000,
    "Вкажіть коректну кількість матчів",
    "Кількість матчів має бути від 0 до 2000",
  ).default(0),
  initialGoals: zStrictInt(
    0,
    2000,
    "Вкажіть коректну кількість голів",
    "Кількість голів має бути від 0 до 2000",
  ).default(0),
  initialAssists: zStrictInt(
    0,
    2000,
    "Вкажіть коректну кількість асистів",
    "Кількість асистів має бути від 0 до 2000",
  ).default(0),
  initialCleanSheets: zStrictInt(
    0,
    2000,
    "Вкажіть коректну кількість сухих матчів",
    "Кількість сухих матчів має бути від 0 до 2000",
  ).default(0),
  initialGoalsConceded: zStrictInt(
    0,
    5000,
    "Вкажіть коректну кількість пропущених голів",
    "Кількість пропущених голів має бути від 0 до 5000",
  ).default(0),
});

export const sofascoreSquadItemSchema = z.object({
  player: z.object({
    id: z.number().int().positive().max(POSTGRES_INT4_MAX),
    name: z.string().trim().min(1).max(150),
    position: z.string().nullish(),
    jerseyNumber: z.union([z.string(), z.number()]).nullish(),
    height: z.number().int().min(100).max(250).nullish().catch(null),
    dateOfBirthTimestamp: z.number().int().nullish().catch(null),
    country: z
      .object({
        alpha3: z.string().trim().min(1).max(10).nullish(),
      })
      .nullish()
      .catch(null),
  }),
});

const zOptionalSofascoreId = (invalidMsg: string, rangeMsg: string) =>
  z
    .union([z.number(), z.string()])
    .nullable()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined || val === null) return null;
      let num: number;
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (!trimmed) return null;
        if (!POSITIVE_INT_STR_RE.test(trimmed)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
          return z.NEVER;
        }
        num = Number(trimmed);
      } else {
        num = val;
      }

      if (!Number.isFinite(num) || !Number.isInteger(num)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
        return z.NEVER;
      }
      if (num < 1 || num > POSTGRES_INT4_MAX) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: rangeMsg });
        return z.NEVER;
      }
      return num;
    });

const zStrictSeasonDate = (requiredMsg: string, invalidMsg: string) =>
  z
    .string({ required_error: requiredMsg })
    .trim()
    .min(1, requiredMsg)
    .transform((str, ctx) => {
      const dateOnly = ISO_DATE_ONLY_RE.exec(str);
      if (dateOnly) {
        const year = Number(dateOnly[1]);
        const month = Number(dateOnly[2]);
        const day = Number(dateOnly[3]);
        if (!isValidCalendarDate(year, month, day)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
          return z.NEVER;
        }
        return new Date(Date.UTC(year, month - 1, day));
      }

      const dateTime = ISO_DATETIME_RE.exec(str);
      if (dateTime) {
        const year = Number(dateTime[1]);
        const month = Number(dateTime[2]);
        const day = Number(dateTime[3]);
        const parsed = new Date(str);
        if (
          !isValidCalendarDate(year, month, day) ||
          Number.isNaN(parsed.getTime())
        ) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
          return z.NEVER;
        }
        return parsed;
      }

      ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
      return z.NEVER;
    });

export const seasonSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(4, "Назва обов'язкова (наприклад: 2025/2026)")
      .max(100, "Назва занадто довга (макс. 100 символів)"),
    sofascoreId: zOptionalSofascoreId(
      "SofaScore ID має бути цілим числом",
      "SofaScore ID має бути в межах від 1 до 2 147 483 647",
    ),
    startDate: zStrictSeasonDate(
      "Оберіть дату початку",
      "Некоректна дата початку (очікується РРРР-ММ-ДД, рік 1900–2100)",
    ),
    endDate: zStrictSeasonDate(
      "Оберіть дату завершення",
      "Некоректна дата завершення (очікується РРРР-ММ-ДД, рік 1900–2100)",
    ),
    isActive: z.boolean().default(false),
  })
  .refine((data) => data.startDate <= data.endDate, {
    message: "Дата завершення не може бути раніше дати початку",
    path: ["endDate"],
  });

export const tournamentSchema = z.object({
  name_uk: z
    .string()
    .trim()
    .min(2, "Назва українською обов'язкова")
    .max(150, "Назва українською занадто довга (макс. 150 символів)"),
  name_en: z
    .string()
    .trim()
    .min(2, "Назва англійською обов'язкова")
    .max(150, "Назва англійською занадто довга (макс. 150 символів)"),
  sofascoreId: zOptionalSofascoreId(
    "SofaScore ID має бути цілим числом",
    "SofaScore ID має бути в межах від 1 до 2 147 483 647",
  ),
  hasStandings: z.boolean().default(false),
  teamContext: z.nativeEnum(TeamContext).default(TeamContext.MAIN_TEAM),
});

export const toggleTournamentStandingsSchema = z.object({
  id: entityIdSchema,
  hasStandings: z.boolean(),
});

export const upsertTournamentSeasonSchema = z.object({
  tournamentId: entityIdSchema,
  seasonId: entityIdSchema,
  sofascoreSeasonId: z
    .number({ invalid_type_error: "SofaScore Season ID має бути числом" })
    .int("SofaScore Season ID має бути цілим числом")
    .min(1, "SofaScore Season ID має бути в межах від 1 до 2 147 483 647")
    .max(
      POSTGRES_INT4_MAX,
      "SofaScore Season ID має бути в межах від 1 до 2 147 483 647",
    ),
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

const zOptionalOpponentLogoUrl = (message: string) =>
  z
    .string()
    .trim()
    .max(2048, message)
    .optional()
    .nullable()
    .transform((val, ctx) => {
      if (!val) return null;
      try {
        const parsed = new URL(val);
        if (
          parsed.protocol !== "https:" ||
          !ALLOWED_OPPONENT_LOGO_HOSTS.has(parsed.hostname)
        ) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message });
          return z.NEVER;
        }
        return val;
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        return z.NEVER;
      }
    });
const zOptionalInt = (min: number, max: number, message: string) =>
  z
    .union([z.number(), z.string()])
    .nullable()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined || val === null) return null;
      let num: number;
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed === "") return null;
        if (!/^-?\d+$/.test(trimmed)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message });
          return z.NEVER;
        }
        num = Number(trimmed);
      } else {
        num = val;
      }
      if (!Number.isInteger(num) || num < min || num > max) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        return z.NEVER;
      }
      return num;
    });

const zSafeMatchDate = (requiredMsg: string, invalidMsg: string) =>
  z.union([z.date(), z.string().trim()]).transform((val, ctx) => {
    if (val === "") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: requiredMsg });
      return z.NEVER;
    }
    const date = val instanceof Date ? val : new Date(val);
    if (
      Number.isNaN(date.getTime()) ||
      date.getUTCFullYear() < 1900 ||
      date.getUTCFullYear() > 2100
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.invalid_date, message: invalidMsg });
      return z.NEVER;
    }
    return date;
  });

export const opponentSchema = z.object({
  name_uk: z
    .string()
    .trim()
    .min(1, "Назва українською обов'язкова")
    .max(100, "Назва занадто довга (макс. 100 символів)"),
  name_en: z
    .string()
    .trim()
    .min(1, "Назва англійською обов'язкова")
    .max(100, "Англійська назва занадто довга (макс. 100 символів)"),
  sofascoreId: zOptionalInt(
    1,
    2_147_483_647,
    "SofaScore ID має бути додатним цілим числом",
  ),
  logoUrl: zOptionalOpponentLogoUrl("Некоректне посилання на логотип"),
});

export const createManualMatchSchema = z.object({
  seasonId: z.string().trim().min(1, "Оберіть сезон").max(64),
  tournamentId: z.string().trim().min(1, "Оберіть турнір").max(64),
  opponentId: z.string().trim().min(1, "Оберіть суперника").max(64),
  date: zSafeMatchDate("Вкажіть дату матчу", "Невірна дата"),
  isHomeGame: z.boolean(),
  teamContext: z.nativeEnum(TeamContext),
  stadium: zOptionalTrimmedString(120, "Назва стадіону занадто довга"),
  homeCoachName: zOptionalTrimmedString(120, "Ім'я тренера занадто довге"),
  awayCoachName: zOptionalTrimmedString(120, "Ім'я тренера занадто довге"),
  round: zOptionalInt(1, 100, "Тур має бути цілим числом від 1 до 100"),
});

const lineupSchema = z.object({
  playerId: z.string().trim().min(1, "Оберіть гравця").max(64),
  isStarter: z.boolean().default(false),
  played: z.boolean().default(false),
});

const eventSchema = z.object({
  type: z.nativeEnum(EventType),
  minute: z
    .number()
    .int("Хвилина має бути цілим числом")
    .min(1, "Хвилина має бути від 1")
    .max(150, "Хвилина має бути не більше 150"),
  playerId: z
    .string()
    .trim()
    .max(64)
    .optional()
    .nullable()
    .transform((val) => (val && val.length > 0 ? val : null)),
  customPlayerName: z
    .string()
    .trim()
    .max(100, "Ім'я гравця занадто довге")
    .optional()
    .nullable()
    .transform((val) => (val && val.length > 0 ? val : null)),
  isOpponent: z.boolean().default(false),
});

export const updateMatchSchema = z.object({
  seasonId: z.string().trim().min(1, "Оберіть сезон").max(64),
  tournamentId: z.string().trim().min(1, "Оберіть турнір").max(64),
  opponentId: z.string().trim().min(1, "Оберіть суперника").max(64),
  date: zSafeMatchDate("Вкажіть дату матчу", "Невірна дата"),
  isHomeGame: z.boolean(),
  teamContext: z.nativeEnum(TeamContext),
  status: z.nativeEnum(MatchStatus),
  round: zOptionalInt(1, 100, "Тур має бути цілим числом від 1 до 100"),
  homeScore: zOptionalInt(0, 99, "Рахунок має бути цілим числом від 0 до 99"),
  awayScore: zOptionalInt(0, 99, "Рахунок має бути цілим числом від 0 до 99"),
  stadium: zOptionalTrimmedString(120, "Назва стадіону занадто довга"),
  homeCoachName: zOptionalTrimmedString(120, "Ім'я тренера занадто довге"),
  awayCoachName: zOptionalTrimmedString(120, "Ім'я тренера занадто довге"),
  highlightsUrl: zOptionalHttpsUrl("Вкажіть коректне HTTPS-посилання"),
  postMatchUrl: zOptionalHttpsUrl("Вкажіть коректне HTTPS-посилання"),
  emeraldGangLineup: z
    .array(lineupSchema)
    .max(40, "Максимум 40 гравців у заявці")
    .refine(
      (items) => new Set(items.map((p) => p.playerId)).size === items.length,
      "Один гравець не може бути доданий до складу двічі",
    )
    .optional(),
  events: z
    .array(eventSchema)
    .max(100, "Максимум 100 подій у матчі")
    .optional(),
});

export const createGallerySchema = z.object({
  title_uk: z.string().min(1, "Введіть назву галереї українською"),
  title_en: z.string().optional(),
  coverUrl: zSafeImageUrl("Некоректне посилання на обкладинку"),
  mediaUrls: z
    .array(zSafeImageUrl("Некоректне посилання на медіа"))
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

const productVariantSchema = z.object({
  size: z
    .string()
    .trim()
    .min(1, "Вкажіть розмір")
    .max(32, "Назва розміру занадто довга")
    .transform((val) => val.toUpperCase()),
  stock: zStrictInt(
    0,
    1_000_000,
    "Вкажіть коректний залишок",
    "Залишок має бути цілим числом від 0 до 1 000 000",
  ),
  sku: zOptionalTrimmedString(64, "SKU занадто довгий"),
});

export const productSchema = z
  .object({
    name_uk: z
      .string()
      .trim()
      .min(2, "Назва українською обов'язкова")
      .max(200, "Назва занадто довга (макс. 200 символів)"),
    name_en: z
      .string()
      .trim()
      .min(2, "Назва англійською обов'язкова")
      .max(200, "Англійська назва занадто довга (макс. 200 символів)"),
    description_uk: z
      .string()
      .trim()
      .min(10, "Опис українською занадто короткий")
      .max(50_000, "Опис українською занадто довгий"),
    description_en: z
      .string()
      .trim()
      .min(10, "Опис англійською занадто короткий")
      .max(50_000, "Опис англійською занадто довгий"),
    categoryId: entityIdSchema,
    demographic: z.nativeEnum(Demographic).default(Demographic.UNISEX),
    price: zStrictPrice(
      0.01,
      99_999_999.99,
      "Вкажіть коректну ціну (до 2 знаків після коми)",
      "Ціна має бути від 0.01 до 99 999 999.99",
    ),
    salePrice: zOptionalPrice(
      99_999_999.99,
      "Вкажіть коректну акційну ціну (до 2 знаків після коми)",
      "Акційна ціна має бути від 0 до 99 999 999.99",
    ),
    isOnSale: z.boolean().default(false),
    isFeatured: z.boolean().default(false),
    isArchived: z.boolean().default(false),
    color: zOptionalTrimmedString(64, "Некоректний ідентифікатор кольору"),
    apparelType: zOptionalTrimmedString(64, "Некоректний ідентифікатор типу"),
    seasonYear: zOptionalTrimmedString(32, "Сезон/рік занадто довгий"),
    matchType: zOptionalTrimmedString(64, "Тип форми занадто довгий"),
    relatedPlayerIds: z
      .array(entityIdSchema)
      .max(50, "Максимум 50 пов'язаних гравців")
      .optional()
      .transform((ids) => (ids ? [...new Set(ids)] : [])),
    mediaUrls: z
      .array(zSafeImageUrl("Некоректне посилання на зображення"))
      .max(5, "Максимум 5 зображень")
      .optional()
      .transform((urls) => (urls ? [...new Set(urls)] : [])),
    variants: z
      .array(productVariantSchema)
      .min(1, "Додайте хоча б один розмір")
      .max(30, "Максимум 30 варіантів розміру")
      .superRefine((variants, ctx) => {
        const seenSizes = new Set<string>();
        const seenSkus = new Set<string>();

        variants.forEach((variant, idx) => {
          if (seenSizes.has(variant.size)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [idx, "size"],
              message:
                "У товарі є дублікати розмірів. Кожен розмір можна додати лише один раз.",
            });
          } else {
            seenSizes.add(variant.size);
          }

          if (variant.sku) {
            if (seenSkus.has(variant.sku)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: [idx, "sku"],
                message: `Дублікат SKU "${variant.sku}" у межах товару.`,
              });
            } else {
              seenSkus.add(variant.sku);
            }
          }
        });
      }),
  })
  .superRefine((data, ctx) => {
    if (extractVisibleText(data.description_uk).length < 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["description_uk"],
        message: "Опис українською має містити мінімум 10 символів",
      });
    }
    if (extractVisibleText(data.description_en).length < 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["description_en"],
        message: "Опис англійською має містити мінімум 10 символів",
      });
    }
    if (data.isOnSale) {
      if (data.salePrice === null || data.salePrice <= 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["salePrice"],
          message: "Вкажіть акційну ціну більшу за 0",
        });
      } else if (
        Math.round(data.salePrice * 100) >= Math.round(data.price * 100)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["salePrice"],
          message: "Акційна ціна повинна бути меншою за звичайну ціну",
        });
      }
    }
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
  id: z.number().int().positive().max(POSTGRES_INT4_MAX),
  name: z.string().nullish(),
  year: z.string().trim().min(1).max(32),
});

export const sofascoreStandingRowSchema = z.object({
  position: z.number().int().min(1).max(1000),
  points: z.number().int().min(-100).max(1000),
  matches: z.number().int().min(0).max(1000),
  wins: z.number().int().min(0).max(1000),
  draws: z.number().int().min(0).max(1000),
  losses: z.number().int().min(0).max(1000),
  scoresFor: z.number().int().min(0).max(10_000),
  scoresAgainst: z.number().int().min(0).max(10_000),
  team: z.object({
    id: z.number().int().positive().max(POSTGRES_INT4_MAX),
    name: z.string().trim().min(1).max(200),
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
