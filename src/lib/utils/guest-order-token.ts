import "server-only";
import { createHmac, timingSafeEqual } from "crypto";
import { cookies } from "next/headers";

const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TOKEN_LENGTH = 512;
const ORDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const GUEST_ORDER_COOKIE_PREFIX = "guest_order_";

export type GuestOrderCookieConfig = {
  name: string;
  value: string;
  options: {
    httpOnly: true;
    sameSite: "lax";
    secure: boolean;
    path: "/";
    maxAge: number;
  };
};

function isValidOrderId(orderId: unknown): orderId is string {
  return typeof orderId === "string" && ORDER_ID_RE.test(orderId);
}

export function getGuestOrderCookieName(orderId: string): string {
  if (!isValidOrderId(orderId)) {
    throw new Error("Invalid orderId for guest cookie name");
  }
  return `${GUEST_ORDER_COOKIE_PREFIX}${orderId}`;
}
function getSecret(): string {
  const secret = process.env.GUEST_ORDER_TOKEN_SECRET?.trim();
  if (!secret) {
    throw new Error(
      "GUEST_ORDER_TOKEN_SECRET is not set. Add it to your environment variables.",
    );
  }
  return secret;
}
function sign(orderId: string, expiresAtMs: number): string {
  return createHmac("sha256", getSecret())
    .update(`${orderId}.${expiresAtMs}`)
    .digest("hex");
}

export function generateGuestOrderToken(
  orderId: string,
  ttlMs: number = DEFAULT_TTL_MS,
): string {
  if (!isValidOrderId(orderId)) {
    throw new Error("Invalid orderId for guest token generation");
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error("Invalid ttlMs for guest token generation");
  }

  const expiresAtMs = Date.now() + Math.trunc(ttlMs);
  const signature = sign(orderId, expiresAtMs);
  const payload = Buffer.from(String(expiresAtMs)).toString("base64url");
  const sig = Buffer.from(signature).toString("base64url");
  return `${payload}.${sig}`;
}

function verifyGuestOrderTokenExpiry(
  orderId: string,
  token: string | null | undefined,
): number | null {
  if (!isValidOrderId(orderId)) return null;
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > MAX_TOKEN_LENGTH
  ) {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [payloadB64, sigB64] = parts;
  if (!BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(sigB64)) {
    return null;
  }

  let rawExpiresAt: string;
  let providedSignature: string;
  try {
    rawExpiresAt = Buffer.from(payloadB64, "base64url").toString("utf8");
    providedSignature = Buffer.from(sigB64, "base64url").toString("utf8");
  } catch {
    return null;
  }

  if (!/^\d{1,16}$/.test(rawExpiresAt)) return null;
  if (!/^[0-9a-f]{64}$/.test(providedSignature)) return null;

  const expiresAtMs = Number(rawExpiresAt);
  if (!Number.isSafeInteger(expiresAtMs) || Date.now() > expiresAtMs) {
    return null;
  }

  const expectedSignature = sign(orderId, expiresAtMs);
  const expectedBuf = Buffer.from(expectedSignature, "hex");
  const providedBuf = Buffer.from(providedSignature, "hex");

  if (expectedBuf.length !== providedBuf.length) return null;

  return timingSafeEqual(expectedBuf, providedBuf) ? expiresAtMs : null;
}

export function verifyGuestOrderToken(
  orderId: string,
  token: string | null | undefined,
): boolean {
  return verifyGuestOrderTokenExpiry(orderId, token) !== null;
}

export function buildGuestOrderCookieConfig(
  orderId: string,
  existingToken?: string,
): GuestOrderCookieConfig {
  let token: string;
  let maxAge: number;

  if (existingToken !== undefined) {
    const expiresAtMs = verifyGuestOrderTokenExpiry(orderId, existingToken);
    if (expiresAtMs === null) {
      throw new Error("Invalid existingToken for guest cookie");
    }
    token = existingToken;
    maxAge = Math.max(1, Math.floor((expiresAtMs - Date.now()) / 1000));
  } else {
    token = generateGuestOrderToken(orderId);
    maxAge = Math.floor(DEFAULT_TTL_MS / 1000);
  }

  return {
    name: getGuestOrderCookieName(orderId),
    value: token,
    options: {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge,
    },
  };
}

export async function setGuestOrderCookie(
  orderId: string,
  existingToken?: string,
): Promise<void> {
  const { name, value, options } = buildGuestOrderCookieConfig(
    orderId,
    existingToken,
  );
  const cookieStore = await cookies();
  cookieStore.set(name, value, options);
}

export async function getGuestOrderCookie(
  orderId: string,
): Promise<string | undefined> {
  if (!isValidOrderId(orderId)) return undefined;
  const cookieStore = await cookies();
  return cookieStore.get(getGuestOrderCookieName(orderId))?.value;
}
