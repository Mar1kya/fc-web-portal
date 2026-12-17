"use server";

import { createLoginSchema, createRegisterSchema } from "@/lib/schemas";
import { getLocale, getTranslations } from "next-intl/server";
import { signIn } from "@/auth";
import { AuthError } from "next-auth";
import { redirect } from "@/i18n/navigation";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  LOGIN_ACCOUNT_LIMIT,
  LOGIN_ACCOUNT_WINDOW_MS,
  LOGIN_IP_LIMIT,
  LOGIN_IP_WINDOW_MS,
  REGISTER_IP_LIMIT,
  REGISTER_IP_WINDOW_MS,
} from "@/lib/constants";
import { Prisma } from "../../generated/prisma";

export type LoginState = {
  errors?: {
    email?: string[];
    password?: string[];
  };
  message?: string | null;
};

export type RegisterState = {
  errors?: {
    name?: string[];
    email?: string[];
    password?: string[];
  };
  message?: string | null;
};

export async function login(
  _prevState: LoginState | undefined,
  formData: FormData,
): Promise<LoginState | undefined> {
  const t = await getTranslations("Auth.LoginErrors");
  const locale = await getLocale();

  if (!(formData instanceof FormData)) {
    return { message: t("invalidData") };
  }

  const ip = await getClientIp();
  const ipLimit = await checkRateLimit(
    `login:ip:${ip}`,
    LOGIN_IP_LIMIT,
    LOGIN_IP_WINDOW_MS,
  );
  if (!ipLimit.allowed) {
    return { message: t("rateLimited") };
  }

  const LoginSchema = createLoginSchema(t);
  const validatedFields = LoginSchema.safeParse(
    Object.fromEntries(formData.entries()),
  );
  if (!validatedFields.success) {
    const flattened = validatedFields.error.flatten();
    return {
      errors: flattened.fieldErrors,
      message: t("invalidData"),
    };
  }

  const normalizedEmail = validatedFields.data.email.trim().toLowerCase();
  const { password } = validatedFields.data;

  const accountLimit = await checkRateLimit(
    `login:pair:${ip}:${normalizedEmail}`,
    LOGIN_ACCOUNT_LIMIT,
    LOGIN_ACCOUNT_WINDOW_MS,
  );
  if (!accountLimit.allowed) {
    return { message: t("rateLimited") };
  }

  try {
    await signIn("credentials", {
      email: normalizedEmail,
      password,
      redirect: false,
    });
  } catch (error) {
    if (error instanceof AuthError) {
      switch (error.type) {
        case "CredentialsSignin":
          return { message: t("invalidCredentials") };
        default:
          return { message: t("defaultError") };
      }
    }
    console.error("[auth] Unexpected login error:", error);
    return { message: t("defaultError") };
  }

  redirect({ href: "/", locale });
}

export async function register(
  _prevState: RegisterState | undefined,
  formData: FormData,
): Promise<RegisterState | undefined> {
  const t = await getTranslations("Auth.RegisterErrors");
  const locale = await getLocale();

  if (!(formData instanceof FormData)) {
    return { message: t("invalidData") };
  }

  const ip = await getClientIp();
  const ipLimit = await checkRateLimit(
    `register:ip:${ip}`,
    REGISTER_IP_LIMIT,
    REGISTER_IP_WINDOW_MS,
  );
  if (!ipLimit.allowed) {
    return { message: t("rateLimited") };
  }

  const RegisterSchema = createRegisterSchema(t);
  const validatedFields = RegisterSchema.safeParse(
    Object.fromEntries(formData.entries()),
  );
  if (!validatedFields.success) {
    const flattened = validatedFields.error.flatten();
    return {
      errors: flattened.fieldErrors,
      message: t("invalidData"),
    };
  }

  const name = validatedFields.data.name.trim();
  const normalizedEmail = validatedFields.data.email.trim().toLowerCase();
  const { password } = validatedFields.data;

  try {
    const existingUser = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true },
    });
    if (existingUser) {
      return { message: t("emailInUse") };
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    await prisma.user.create({
      data: {
        name,
        email: normalizedEmail,
        password: hashedPassword,
      },
      select: { id: true },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return { message: t("emailInUse") };
    }
    console.error("[auth] Register error:", error);
    return { message: t("defaultError") };
  }

  redirect({ href: "/login", locale });
}

export async function loginWithGoogle() {
  const locale = await getLocale();
  await signIn("google", { redirectTo: `/${locale}/profile` });
}
