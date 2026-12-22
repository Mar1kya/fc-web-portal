import { NextRequest, NextResponse } from "next/server";
import { LOCALES } from "@/lib/constants";
import { prisma } from "@/lib/prisma";
import { guestTokenSchema, orderIdSchema } from "@/lib/schemas";
import {
  buildGuestOrderCookieConfig,
  verifyGuestOrderToken,
} from "@/lib/utils/guest-order-token";

function notFoundResponse() {
  return new NextResponse("Not Found", {
    status: 404,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const parsedId = orderIdSchema.safeParse(id);
  const rawToken = request.nextUrl.searchParams.get("token");
  const parsedToken = guestTokenSchema.safeParse(rawToken);

  if (
    !parsedId.success ||
    !parsedToken.success ||
    !verifyGuestOrderToken(parsedId.data, parsedToken.data)
  ) {
    return notFoundResponse();
  }

  const validId = parsedId.data;
  const validToken = parsedToken.data;

  const order = await prisma.order.findFirst({
    where: { id: validId, deletedAt: null, userId: null },
    select: { id: true },
  });

  if (!order) {
    return notFoundResponse();
  }

  const requestedLocale = request.nextUrl.searchParams.get("locale");
  const validLocale =
    requestedLocale && LOCALES.some((l) => l === requestedLocale)
      ? requestedLocale
      : LOCALES[0];

  const baseUrl =
    process.env.AUTH_URL?.trim().replace(/\/+$/, "") || request.url;
  const cleanUrl = new URL(`/${validLocale}/shop/order/${validId}`, baseUrl);

  const response = NextResponse.redirect(cleanUrl, 302);
  const { name, value, options } = buildGuestOrderCookieConfig(
    validId,
    validToken,
  );
  response.cookies.set(name, value, options);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}