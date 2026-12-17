import "server-only";

import { headers } from "next/headers";
import { prisma } from "@/lib/prisma";
import { RATE_LIMIT_MAX_RETRIES } from "./constants";
import { Prisma } from "../../generated/prisma";

type RateLimitResult = {
  allowed: boolean;
  retryAfterMs?: number;
}

export async function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitResult> {
  for (let attempt = 0; attempt < RATE_LIMIT_MAX_RETRIES; attempt++) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          const now = new Date();
          const existing = await tx.rateLimit.findUnique({ where: { key } });

          if (
            !existing ||
            now.getTime() - existing.windowStart.getTime() > windowMs
          ) {
            await tx.rateLimit.upsert({
              where: { key },
              create: { key, count: 1, windowStart: now },
              update: { count: 1, windowStart: now },
            });
            return { allowed: true };
          }

          if (existing.count >= limit) {
            const retryAfterMs =
              windowMs - (now.getTime() - existing.windowStart.getTime());
            return { allowed: false, retryAfterMs: Math.max(0, retryAfterMs) };
          }

          await tx.rateLimit.update({
            where: { key },
            data: { count: { increment: 1 } },
          });

          return { allowed: true };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (error) {
      const isRetryable =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === "P2034" || error.code === "P2002");

      if (isRetryable && attempt < RATE_LIMIT_MAX_RETRIES - 1) {
        continue;
      }

      if (isRetryable) {
        return { allowed: false, retryAfterMs: 1000 };
      }

      throw error;
    }
  }

  return { allowed: false, retryAfterMs: 1000 };
}

function normalizeIp(raw: string): string {
  const first = raw.split(",")[0]?.trim() ?? "";
  return first.slice(0, 64) || "unknown";
}

export async function getClientIp(): Promise<string> {
  const h = await headers();

  const vercelIp = h.get("x-vercel-forwarded-for");
  if (vercelIp) return normalizeIp(vercelIp);

  const realIp = h.get("x-real-ip");
  if (realIp) return normalizeIp(realIp);

  const forwarded = h.get("x-forwarded-for");
  if (forwarded) return normalizeIp(forwarded);

  return "unknown";
}

export function formatRetryAfter(ms: number): string {
  const totalSeconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0) return `${minutes} хв ${seconds} с`;
  return `${seconds} с`;
}
