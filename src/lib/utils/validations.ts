import { z } from "zod";
import {
  MAX_EMAIL_LENGTH,
  MAX_PASSWORD_LENGTH,
  MAX_PHONE_INPUT_LENGTH,
  MIN_PASSWORD_LENGTH,
} from "../constants";

export const zEmail = (errorMessage?: string) =>
  z
    .string()
    .max(MAX_EMAIL_LENGTH, { message: errorMessage })
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/, {
      message: errorMessage,
    })
    .refine(
      (val) => {
        const [local, domain] = val.split("@");
        if (!local || !domain) return false;
        if (
          local.startsWith(".") ||
          local.endsWith(".") ||
          local.includes("..")
        ) {
          return false;
        }
        return domain
          .split(".")
          .every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
      },
      { message: errorMessage },
    );

export const zPassword = (errorMessage?: string) =>
  z
    .string()
    .min(MIN_PASSWORD_LENGTH, { message: errorMessage })
    .max(MAX_PASSWORD_LENGTH, { message: errorMessage })
    .regex(
      new RegExp(
        `^(?=.*[A-Za-z])(?=.*\\d)[A-Za-z\\d@$!%*?&]{${MIN_PASSWORD_LENGTH},${MAX_PASSWORD_LENGTH}}$`,
      ),
      {
        message: errorMessage,
      },
    );

export const zPhone = (errorMessage?: string) =>
  z
    .string()
    .trim()
    .max(MAX_PHONE_INPUT_LENGTH, { message: errorMessage })
    .transform((val) => val.replace(/[\s\-()]/g, ""))
    .refine((val) => /^(?:\+380\d{9}|0\d{9})$/.test(val), {
      message: errorMessage,
    })
    .transform((val) => (val.startsWith("0") ? `+38${val}` : val));

const PRICE_STR_RE = /^\d+(?:\.\d{1,2})?$/;
const INT_STR_RE = /^\d+$/;

export const zStrictPrice = (
  min: number,
  max: number,
  invalidMsg: string,
  rangeMsg: string,
) =>
  z.union([z.number(), z.string()]).transform((val, ctx) => {
    let num: number;
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed || !PRICE_STR_RE.test(trimmed)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
        return z.NEVER;
      }
      num = Number(trimmed);
    } else {
      num = val;
    }

    if (
      !Number.isFinite(num) ||
      Math.abs(num * 100 - Math.round(num * 100)) >= 1e-6
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
      return z.NEVER;
    }
    if (num < min || num > max) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: rangeMsg });
      return z.NEVER;
    }
    return Math.round(num * 100) / 100;
  });

export const zOptionalPrice = (max: number, invalidMsg: string, rangeMsg: string) =>
  z
    .union([z.number(), z.string()])
    .optional()
    .nullable()
    .transform((val, ctx) => {
      if (val === undefined || val === null) return null;
      let num: number;
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (!trimmed) return null;
        if (!PRICE_STR_RE.test(trimmed)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
          return z.NEVER;
        }
        num = Number(trimmed);
      } else {
        num = val;
      }

      if (
        !Number.isFinite(num) ||
        Math.abs(num * 100 - Math.round(num * 100)) >= 1e-6
      ) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: invalidMsg });
        return z.NEVER;
      }
      if (num < 0 || num > max) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: rangeMsg });
        return z.NEVER;
      }
      return Math.round(num * 100) / 100;
    });

export const zStrictInt = (
  min: number,
  max: number,
  invalidMsg: string,
  rangeMsg: string,
) =>
  z.union([z.number(), z.string()]).transform((val, ctx) => {
    let num: number;
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed || !INT_STR_RE.test(trimmed)) {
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
