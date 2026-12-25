import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import Credentials from "next-auth/providers/credentials";
import { PrismaAdapter } from "@auth/prisma-adapter";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { UserRole } from "../generated/prisma";
import { SignInSchema } from "./lib/schemas";
import { DUMMY_PASSWORD_HASH } from "./lib/constants";
import { checkRateLimit } from "./lib/rate-limit";

async function linkGuestOrdersToUser(userId: string, email: string) {
  try {
    await prisma.order.updateMany({
      where: {
        email: { equals: email.trim(), mode: "insensitive" },
        userId: null,
        deletedAt: null,
      },
      data: { userId },
    });
  } catch (error) {
    console.error("[auth] Failed to link guest orders:", error);
  }
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adapter: PrismaAdapter(prisma) as any,
  session: {
    strategy: "jwt",
    maxAge: 7 * 24 * 60 * 60,
  },
  pages: {
    signIn: "/login",
    error: "/login",
  },
  providers: [
    Google({
      clientId: process.env.AUTH_GOOGLE_ID,
      clientSecret: process.env.AUTH_GOOGLE_SECRET,
    }),
    Credentials({
      async authorize(credentials, request) {
        const parsedCredentials = SignInSchema.safeParse(credentials);
        if (!parsedCredentials.success) return null;

        const email = parsedCredentials.data.email.toLowerCase().trim();
        const { password } = parsedCredentials.data;

        const ip =
          request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
          request.headers.get("x-real-ip")?.trim() ||
          "unknown";

        const [emailLimit, ipLimit] = await Promise.all([
          checkRateLimit(`auth:login:email:${email}`, 10, 15 * 60 * 1000),
          checkRateLimit(`auth:login:ip:${ip}`, 20, 15 * 60 * 1000),
        ]);
        if (!emailLimit.allowed || !ipLimit.allowed) {
          return null;
        }

        const user = await prisma.user.findUnique({
          where: { email },
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            role: true,
            password: true,
            deletedAt: true,
          },
        });

        if (!user || !user.password || user.deletedAt) {
          await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
          return null;
        }

        const passwordsMatch = await bcrypt.compare(password, user.password);
        if (!passwordsMatch) return null;

        return {
          id: user.id,
          name: user.name,
          email: user.email,
          image: user.image,
          role: user.role,
        };
      },
    }),
  ],
  callbacks: {
    async signIn({ user, account, profile }) {
      if (account?.provider === "google") {
        if (!user.email) return false;
        if (profile?.email_verified !== true) return false;

        const existingUser = await prisma.user.findUnique({
          where: { email: user.email.toLowerCase().trim() },
          select: { deletedAt: true },
        });

        if (existingUser?.deletedAt) {
          return false;
        }
      }
      return true;
    },
    async jwt({ token, user }) {
      if (user) {
        if (typeof user.id === "string") {
          token.id = user.id;
        }
        token.role = user.role as UserRole;
      }

      const userId =
        token.sub ?? (typeof token.id === "string" ? token.id : undefined);
      if (!userId) return null;

      try {
        const dbUser = await prisma.user.findUnique({
          where: { id: userId },
          select: { role: true, deletedAt: true, sessionVersion: true },
        });

        if (!dbUser || dbUser.deletedAt) {
          return null;
        }

        if (user) {
          token.sessionVersion = dbUser.sessionVersion;
        } else if (
          typeof token.sessionVersion !== "number" ||
          token.sessionVersion !== dbUser.sessionVersion
        ) {
          return null;
        }

        token.role = dbUser.role;
        return token;
      } catch (error) {
        console.error("JWT user verification failed:", error);
        return null;
      }
    },
    async session({ session, token }) {
      const userId =
        token.sub ?? (typeof token.id === "string" ? token.id : undefined);
      if (userId && session.user) {
        session.user.id = userId;
        session.user.role = token.role as UserRole;
      }
      return session;
    },
  },
  events: {
    async signIn({ user, account }) {
      if (account?.provider === "google" && user.email && user.id) {
        await linkGuestOrdersToUser(user.id, user.email);
      }
    },
  },
});
