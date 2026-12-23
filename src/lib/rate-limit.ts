import "server-only";

import { headers } from "next/headers";
import { prisma } from "@/lib/prisma";
import { IP_CHARS_RE, RATE_LIMIT_MAX_RETRIES } from "./constants";
import { Prisma } from "../../generated/prisma";

type RateLimitResult = {
  allowed: boolean;
  retryAfterMs?: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableTransactionError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return error.code === "P2034" || error.code === "P2002";
  }

  if (error instanceof Error) {
    if (
      error.name === "DriverAdapterError" &&
      (error.message.includes("TransactionWriteConflict") ||
        error.message.includes("UniqueConstraintViolation"))
    ) {
      return true;
    }

    const cause = "cause" in error ? error.cause : undefined;
    if (typeof cause === "object" && cause !== null) {
      if (
        "originalCode" in cause &&
        (cause.originalCode === "40001" || cause.originalCode === "23505")
      ) {
        return true;
      }
      if (
        "kind" in cause &&
        (cause.kind === "TransactionWriteConflict" ||
          cause.kind === "UniqueConstraintViolation")
      ) {
        return true;
      }
    }
  }

  return false;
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
      const isRetryable = isRetryableTransactionError(error);

      if (isRetryable && attempt < RATE_LIMIT_MAX_RETRIES - 1) {
        await delay(25 * (attempt + 1) + Math.floor(Math.random() * 25));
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

function normalizeIp(raw: string, takeLast = false): string {
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const candidate = (takeLast ? parts.at(-1) : parts[0]) ?? "";
  return IP_CHARS_RE.test(candidate) ? candidate : "unknown";
}

export async function getClientIp(): Promise<string> {
  const h = await headers();

  const vercelIp = h.get("x-vercel-forwarded-for");
  if (vercelIp) return normalizeIp(vercelIp);

  const realIp = h.get("x-real-ip");
  if (realIp) return normalizeIp(realIp);

  const forwarded = h.get("x-forwarded-for");
  if (forwarded) return normalizeIp(forwarded, true);

  return "unknown";
}

export function formatRetryAfter(ms: number, locale: string = "uk"): string {
  const safeMs = Math.max(0, ms);
  const totalSeconds = Math.ceil(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  if (locale === "en") {
    return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
  }
  return minutes > 0 ? `${minutes} хв ${seconds} с` : `${seconds} с`;
}

export async function cleanupExpiredRateLimits(
  maxAgeMs: number = 24 * 60 * 60 * 1000,
): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  const result = await prisma.rateLimit.deleteMany({
    where: { windowStart: { lt: cutoff } },
  });
  return result.count;
}