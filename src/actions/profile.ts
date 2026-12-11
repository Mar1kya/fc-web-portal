"use server";

import { getLocale, getTranslations } from "next-intl/server";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { auth } from "@/auth";
import { revalidatePath } from "next/cache";
import { createLinkOrderSchema, createProfileSchema } from "@/lib/schemas";
import {
  checkRateLimit,
  formatRetryAfter,
  getClientIp,
} from "@/lib/rate-limit";
import { LOCALES } from "@/lib/constants";
import { getVerifiedUser } from "@/lib/dal";

export type ProfileState = {
  errors?: {
    name?: string[];
    currentPassword?: string[];
    newPassword?: string[];
    confirmPassword?: string[];
    image?: string[];
  };
  message?: string;
  success?: boolean;
};
export type LinkOrderState = {
  errors?: {
    orderId?: string[];
    phone?: string[];
  };
  message?: string | null;
  success?: boolean;
};

export async function updateProfile(
  imageUrl: string | null,
  _prevState: ProfileState | undefined,
  formData: FormData,
): Promise<ProfileState | undefined> {
  const t = await getTranslations("ProfilePage.ProfileForm.Errors");
  const session = await auth();

  if (!session?.user?.email) {
    return { message: t("unauthorized") };
  }

  const ProfileSchema = createProfileSchema(t);

  const formValues = Object.fromEntries(formData.entries());
  const validatedFields = ProfileSchema.safeParse({
    ...formValues,
    image: imageUrl,
  });

  if (!validatedFields.success) {
    const flattened = validatedFields.error.flatten();
    return {
      errors: flattened.fieldErrors,
      message: t("invalidData"),
    };
  }

  const { name, image, currentPassword, newPassword } = validatedFields.data;

  try {
    const existingUser = await prisma.user.findUnique({
      where: { email: session.user.email, deletedAt: null },
    });

    if (!existingUser) {
      return { message: t("userNotFound") };
    }

    const dataToUpdate: { name: string; image?: string; password?: string } = {
      name,
    };

    if (image) {
      dataToUpdate.image = image;
    }

    if (newPassword && currentPassword) {
      if (!existingUser.password) {
        return { message: t("noPasswordSetOAuth") };
      }
      const passwordsMatch = await bcrypt.compare(
        currentPassword,
        existingUser.password,
      );

      if (!passwordsMatch) {
        return {
          errors: { currentPassword: [t("wrongCurrentPassword")] },
          message: t("invalidData"),
        };
      }
      dataToUpdate.password = await bcrypt.hash(newPassword, 10);
    }

    await prisma.user.update({
      where: { id: existingUser.id },
      data: dataToUpdate,
    });

    const locale = await getLocale();
    revalidatePath(`/${locale}/profile`);

    return {
      success: true,
      message: t("profileUpdated"),
    };
  } catch {
    return {
      message: t("defaultError"),
    };
  }
}
export async function linkGuestOrder(
  _prevState: LinkOrderState | undefined,
  formData: FormData,
): Promise<LinkOrderState | undefined> {
  const t = await getTranslations("ProfilePage.LinkOrder.Errors");

  try {
    const activeUser = await getVerifiedUser();
    if (!activeUser?.email) {
      return { message: t("unauthorized") };
    }

    if (!activeUser?.email) {
      return { message: t("unauthorized") };
    }

    const normalizedUserEmail = activeUser.email.trim().toLowerCase();

    const ip = await getClientIp();
    const userKey = `link-order:user:${activeUser.id}`;
    const ipKey = `link-order:ip:${ip}`;

    const [userLimit, ipLimit] = await Promise.all([
      checkRateLimit(userKey, 5, 10 * 60 * 1000),
      checkRateLimit(ipKey, 20, 60 * 60 * 1000),
    ]);

    if (!userLimit.allowed) {
      return {
        message: t("tooManyAttempts", {
          time: formatRetryAfter(userLimit.retryAfterMs ?? 0),
        }),
      };
    }

    if (!ipLimit.allowed) {
      return {
        message: t("tooManyAttempts", {
          time: formatRetryAfter(ipLimit.retryAfterMs ?? 0),
        }),
      };
    }

    if (!(formData instanceof FormData)) {
      return { message: t("invalidData") };
    }

    const LinkOrderSchema = createLinkOrderSchema(t);
    const formValues = Object.fromEntries(formData.entries());
    const validatedFields = LinkOrderSchema.safeParse(formValues);

    if (!validatedFields.success) {
      return {
        errors: validatedFields.error.flatten().fieldErrors,
        message: t("invalidData"),
      };
    }

    const { orderId, phone } = validatedFields.data;
    const cleanOrderId = orderId.replace("#", "").trim().toLowerCase();
    const phoneVariants = phone.startsWith("+380")
      ? [phone, `0${phone.slice(4)}`]
      : [phone, `+38${phone}`];

    const order = await prisma.order.findFirst({
      where: {
        id: { endsWith: cleanOrderId },
        phone: { in: phoneVariants },
        email: { equals: normalizedUserEmail, mode: "insensitive" },
        deletedAt: null,
      },
      select: {
        id: true,
        userId: true,
      },
    });

    if (!order) {
      return { message: t("notFound") };
    }

    if (order.userId === activeUser.id) {
      return { message: t("alreadyLinked") };
    }

    if (order.userId !== null) {
      return { message: t("notFound") };
    }

    const updated = await prisma.order.updateMany({
      where: {
        id: order.id,
        userId: null,
        deletedAt: null,
        email: { equals: normalizedUserEmail, mode: "insensitive" },
      },
      data: { userId: activeUser.id },
    });

    if (updated.count === 0) {
      return { message: t("notFound") };
    }

    LOCALES.forEach((loc) => {
      revalidatePath(`/${loc}/profile/history`);
      revalidatePath(`/${loc}/shop/order/${order.id}`);
      revalidatePath(`/${loc}/admin/shop/orders/${order.id}`);
    });

    return {
      success: true,
    };
  } catch (error) {
    console.error("linkGuestOrder error:", error);
    return { message: t("defaultError") };
  }
}
