import { z } from "zod";
import { MAX_EMAIL_LENGTH, MAX_PASSWORD_LENGTH, MAX_PHONE_INPUT_LENGTH, MIN_PASSWORD_LENGTH } from "../constants";



export const zEmail = (errorMessage?: string) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .max(MAX_EMAIL_LENGTH, { message: errorMessage })
    .regex(/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, {
      message: errorMessage,
    });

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
    .transform((val) => val.replace(/[\s\-\(\)]/g, ""))
    .refine((val) => /^(?:\+380\d{9}|0\d{9})$/.test(val), {
      message: errorMessage,
    });
