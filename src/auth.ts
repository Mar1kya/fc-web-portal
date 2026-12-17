import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import Credentials from "next-auth/providers/credentials";
import { PrismaAdapter } from "@auth/prisma-adapter";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { UserRole } from "../generated/prisma";
import { SignInSchema } from "./lib/schemas";
import { DUMMY_PASSWORD_HASH } from "./lib/constants";

export const { handlers, signIn, signOut, auth } = NextAuth({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adapter: PrismaAdapter(prisma) as any,
  session: { strategy: "jwt" },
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
      async authorize(credentials) {
        const parsedCredentials = SignInSchema.safeParse(credentials);
        if (!parsedCredentials.success) return null;

        const email = parsedCredentials.data.email.toLowerCase().trim();
        const { password } = parsedCredentials.data;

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
        token.id = user.id as string;
        token.role = user.role as UserRole;
      }

      const userId =
        token.sub ?? (typeof token.id === "string" ? token.id : undefined);
      if (!userId) return null;

      try {
        const dbUser = await prisma.user.findUnique({
          where: { id: userId },
          select: { role: true, deletedAt: true },
        });

        if (!dbUser || dbUser.deletedAt) {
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
      if (token.sub && session.user) {
        session.user.id = token.sub;
        session.user.role = token.role as UserRole;
      }
      return session;
    },
  },
  events: {
    async createUser({ user }) {
      if (user.email && user.id) {
        try {
          await prisma.order.updateMany({
            where: {
              email: { equals: user.email.trim(), mode: "insensitive" },
              userId: null,
              deletedAt: null,
            },
            data: {
              userId: user.id,
            },
          });
        } catch (error) {
          console.error(error);
        }
      }
    },
    async signIn({ user, account }) {
      if (account?.provider === "google" && user.email && user.id) {
        try {
          await prisma.order.updateMany({
            where: {
              email: { equals: user.email.trim(), mode: "insensitive" },
              userId: null,
              deletedAt: null,
            },
            data: { userId: user.id },
          });
        } catch (error) {
          console.error(error);
        }
      }
    },
  },
});
