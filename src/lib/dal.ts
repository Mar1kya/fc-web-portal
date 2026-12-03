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

export async function getAdmin() {
  return getVerifiedAdmin();
}

export async function requireUser() {
  const user = await getCurrentUser();
  if (!user) redirect({ href: "/login", locale: await getLocale() });
  return user!;
}

export const getVerifiedAdmin = cache(async () => {
  const session = await auth();
  if (!session?.user?.id) return null;

  const dbUser = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, role: true },
  });

  return dbUser?.role === "ADMIN" ? dbUser : null;
});

export async function requireAdmin() {
  const admin = await getVerifiedAdmin();
  if (!admin) redirect({ href: "/", locale: await getLocale() });
  return admin!;
}
