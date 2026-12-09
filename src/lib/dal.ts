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

export const getVerifiedAdmin = cache(async () => {
  const sessionUser = await getCurrentUser();
  if (!sessionUser?.id) return null;

  const dbUser = await prisma.user.findUnique({
    where: { id: sessionUser.id },
    select: { id: true, role: true, deletedAt: true },
  });

  if (!dbUser || dbUser.deletedAt || dbUser.role !== "ADMIN") {
    return null;
  }

  return { id: dbUser.id, role: dbUser.role };
});

export async function getAdmin() {
  return getVerifiedAdmin();
}

export async function requireUser() {
  const user = await getCurrentUser();
  if (!user) return redirect({ href: "/login", locale: await getLocale() });
  return user;
}

export async function requireAdmin() {
  await requireUser();

  const admin = await getVerifiedAdmin();
  if (!admin) return redirect({ href: "/", locale: await getLocale() });
  return admin;
}