"use server";

import { getLocale, getTranslations } from "next-intl/server";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { revalidatePath } from "next/cache";
import { createLinkOrderSchema, createProfileSchema } from "@/lib/schemas";
import {
  checkRateLimit,
  formatRetryAfter,
  getClientIp,
} from "@/lib/rate-limit";
import {
  LOCALES,
  PASSWORD_CHANGE_IP_LIMIT,
  PASSWORD_CHANGE_IP_WINDOW_MS,
  PASSWORD_CHANGE_USER_LIMIT,
  PASSWORD_CHANGE_USER_WINDOW_MS,
} from "@/lib/constants";
import { getVerifiedUser } from "@/lib/dal";
import {
  deleteUploadThingFilesByUrls,
  extractUploadThingFileKey,
} from "@/lib/uploadthing-server";
import { signOut } from "@/auth";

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
  passwordChanged?: boolean;
};
export type LinkOrderState = {
  errors?: {
    orderId?: string[];
    phone?: string[];
  };
  message?: string | null;
  success?: boolean;
};

async function isUploadThingAvatarOrphaned(imageUrl: string): Promise<boolean> {
  if (!extractUploadThingFileKey(imageUrl)) {
    return false;
  }

  const [userRef, mediaRef, galleryRef, opponentRef, playerRef, coachRef] =
    await Promise.all([
      prisma.user.findFirst({
        where: { image: imageUrl },
        select: { id: true },
      }),
      prisma.media.findFirst({
        where: { url: imageUrl },
        select: { id: true },
      }),
      prisma.gallery.findFirst({
        where: { coverUrl: imageUrl },
        select: { id: true },
      }),
      prisma.opponent.findFirst({
        where: { logoUrl: imageUrl },
        select: { id: true },
      }),
      prisma.player.findFirst({
        where: { avatar: imageUrl },
        select: { id: true },
      }),
      prisma.coach.findFirst({
        where: { avatar: imageUrl },
        select: { id: true },
      }),
    ]);

  return (
    !userRef &&
    !mediaRef &&
    !galleryRef &&
    !opponentRef &&
    !playerRef &&
    !coachRef
  );
}

function buildPhoneVariants(phone: string): string[] {
  const variants = new Set<string>([phone]);
  if (phone.startsWith("+380")) {
    variants.add(`0${phone.slice(4)}`);
    variants.add(phone.slice(1));
  } else if (phone.startsWith("380")) {
    variants.add(`+${phone}`);
    variants.add(`0${phone.slice(3)}`);
  } else if (phone.startsWith("0")) {
    variants.add(`+38${phone}`);
    variants.add(`38${phone}`);
  }
  return [...variants];
}

export async function updateProfile(
  imageUrl: string | null,
  _prevState: ProfileState | undefined,
  formData: FormData,
): Promise<ProfileState | undefined> {
  const [t, locale] = await Promise.all([
    getTranslations("ProfilePage.ProfileForm.Errors"),
    getLocale(),
  ]);

  try {
    const activeUser = await getVerifiedUser();
    if (!activeUser) {
      return { success: false, message: t("unauthorized") };
    }

    if (!(formData instanceof FormData)) {
      return { success: false, message: t("invalidData") };
    }

    const ProfileSchema = createProfileSchema(t);
    const formValues = Object.fromEntries(formData.entries());
    const validatedFields = ProfileSchema.safeParse({
      ...formValues,
      image: imageUrl,
    });

    if (!validatedFields.success) {
      return {
        success: false,
        errors: validatedFields.error.flatten().fieldErrors,
        message: t("invalidData"),
      };
    }

    const { name, image, currentPassword, newPassword } = validatedFields.data;

    if (newPassword && currentPassword) {
      const userLimit = await checkRateLimit(
        `profile-password:user:${activeUser.id}`,
        PASSWORD_CHANGE_USER_LIMIT,
        PASSWORD_CHANGE_USER_WINDOW_MS,
      );
      if (!userLimit.allowed) {
        return {
          success: false,
          message: t("tooManyAttempts", {
            time: formatRetryAfter(userLimit.retryAfterMs ?? 0, locale),
          }),
        };
      }

      const ip = await getClientIp();
      const ipLimit = await checkRateLimit(
        `profile-password:ip:${ip}`,
        PASSWORD_CHANGE_IP_LIMIT,
        PASSWORD_CHANGE_IP_WINDOW_MS,
      );
      if (!ipLimit.allowed) {
        return {
          success: false,
          message: t("tooManyAttempts", {
            time: formatRetryAfter(ipLimit.retryAfterMs ?? 0, locale),
          }),
        };
      }
    }

    const existingUser = await prisma.user.findFirst({
      where: { id: activeUser.id, deletedAt: null },
      select: { id: true, password: true, image: true },
    });

    if (!existingUser) {
      return { success: false, message: t("userNotFound") };
    }

    const dataToUpdate: {
      name: string;
      image?: string;
      password?: string;
      sessionVersion?: { increment: number };
    } = {
      name,
    };

    const previousImage = existingUser.image;
    const isImageChanged = image !== null && image !== previousImage;
    if (isImageChanged) {
      dataToUpdate.image = image;
    }

    let isPasswordChanged = false;
    if (newPassword && currentPassword) {
      if (!existingUser.password) {
        return { success: false, message: t("noPasswordSetOAuth") };
      }
      const passwordsMatch = await bcrypt.compare(
        currentPassword,
        existingUser.password,
      );

      if (!passwordsMatch) {
        return {
          success: false,
          errors: { currentPassword: [t("wrongCurrentPassword")] },
          message: t("invalidData"),
        };
      }
      dataToUpdate.password = await bcrypt.hash(newPassword, 10);
      dataToUpdate.sessionVersion = { increment: 1 };
      isPasswordChanged = true;
    }

    const updated = await prisma.user.updateMany({
      where: { id: existingUser.id, deletedAt: null },
      data: dataToUpdate,
    });

    if (updated.count === 0) {
      return { success: false, message: t("userNotFound") };
    }

    if (isImageChanged && previousImage) {
      try {
        const orphaned = await isUploadThingAvatarOrphaned(previousImage);
        if (orphaned) {
          await deleteUploadThingFilesByUrls([previousImage]);
        }
      } catch (cleanupError) {
        console.error("[profile] Failed to delete old avatar:", cleanupError);
      }
    }

    if (isPasswordChanged) {
      try {
        await signOut({ redirect: false });
      } catch (signOutError) {
        console.error(
          "[profile] Failed to clear session cookie after password change:",
          signOutError,
        );
      }
    }

    LOCALES.forEach((loc) => {
      revalidatePath(`/${loc}/profile`);
    });

    return {
      success: true,
      passwordChanged: isPasswordChanged,
      message: t("profileUpdated"),
    };
  } catch (error) {
    console.error("[profile] updateProfile failed:", error);
    return {
      success: false,
      message: t("defaultError"),
    };
  }
}

export async function linkGuestOrder(
  _prevState: LinkOrderState | undefined,
  formData: FormData,
): Promise<LinkOrderState | undefined> {
  const [t, locale] = await Promise.all([
    getTranslations("ProfilePage.LinkOrder.Errors"),
    getLocale(),
  ]);

  try {
    const activeUser = await getVerifiedUser();
    if (!activeUser?.email) {
      return { success: false, message: t("unauthorized") };
    }

    if (!(formData instanceof FormData)) {
      return { success: false, message: t("invalidData") };
    }

    const normalizedUserEmail = activeUser.email.trim().toLowerCase();

    const userKey = `link-order:user:${activeUser.id}`;
    const userLimit = await checkRateLimit(userKey, 5, 10 * 60 * 1000);
    if (!userLimit.allowed) {
      return {
        success: false,
        message: t("tooManyAttempts", {
          time: formatRetryAfter(userLimit.retryAfterMs ?? 0, locale),
        }),
      };
    }

    const ip = await getClientIp();
    const ipKey = `link-order:ip:${ip}`;
    const ipLimit = await checkRateLimit(ipKey, 20, 60 * 60 * 1000);
    if (!ipLimit.allowed) {
      return {
        success: false,
        message: t("tooManyAttempts", {
          time: formatRetryAfter(ipLimit.retryAfterMs ?? 0, locale),
        }),
      };
    }

    const LinkOrderSchema = createLinkOrderSchema(t);
    const formValues = Object.fromEntries(formData.entries());
    const validatedFields = LinkOrderSchema.safeParse(formValues);

    if (!validatedFields.success) {
      return {
        success: false,
        errors: validatedFields.error.flatten().fieldErrors,
        message: t("invalidData"),
      };
    }

    const { orderId, phone } = validatedFields.data;
    const cleanOrderId = orderId.replace("#", "").trim().toLowerCase();
    const phoneVariants = buildPhoneVariants(phone);

    const order = await prisma.order.findFirst({
      where: {
        id: { endsWith: cleanOrderId },
        phone: { in: phoneVariants },
        email: { equals: normalizedUserEmail, mode: "insensitive" },
        deletedAt: null,
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        userId: true,
      },
    });

    if (!order) {
      return { success: false, message: t("notFound") };
    }

    if (order.userId === activeUser.id) {
      return { success: false, message: t("alreadyLinked") };
    }

    if (order.userId !== null) {
      return { success: false, message: t("notFound") };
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
      return { success: false, message: t("notFound") };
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
    console.error("[profile] linkGuestOrder failed:", error);
    return { success: false, message: t("defaultError") };
  }
}
