import "server-only";
import { cache } from "react";
import { getLocale } from "next-intl/server";
import { auth } from "@/auth";
import { redirect } from "@/i18n/navigation";
import { prisma } from "./prisma";

export const getCurrentUser = cache(async () => {
  const session = await auth();
  return session?.user?.id ? session.user : null;
});

export const getVerifiedUser = cache(async () => {
  const sessionUser = await getCurrentUser();
  if (!sessionUser?.id) return null;

  const dbUser = await prisma.user.findUnique({
    where: { id: sessionUser.id },
    select: {
      id: true,
      name: true,
      email: true,
      image: true,
      role: true,
      deletedAt: true,
    },
  });

  if (!dbUser || dbUser.deletedAt) {
    return null;
  }

  return {
    id: dbUser.id,
    name: dbUser.name,
    email: dbUser.email,
    image: dbUser.image,
    role: dbUser.role,
  };
});

export const getVerifiedAdmin = cache(async () => {
  const user = await getVerifiedUser();
  if (!user || user.role !== "ADMIN") {
    return null;
  }

  return { id: user.id, role: user.role };
});

export async function getAdmin() {
  return getVerifiedAdmin();
}

export async function requireUser() {
  const user = await getVerifiedUser();
  if (!user) return redirect({ href: "/login", locale: await getLocale() });
  return user;
}

export async function requireAdmin() {
  const user = await requireUser();

  if (user.role !== "ADMIN") {
    return redirect({ href: "/", locale: await getLocale() });
  }

  return { id: user.id, role: user.role };
}