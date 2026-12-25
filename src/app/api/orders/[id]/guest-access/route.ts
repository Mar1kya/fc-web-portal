import { NextRequest, NextResponse } from "next/server";
import { LOCALES, SECURITY_HEADERS } from "@/lib/constants";
import { prisma } from "@/lib/prisma";
import { guestTokenSchema, orderIdSchema } from "@/lib/schemas";
import {
  buildGuestOrderCookieConfig,
  GuestOrderCookieConfig,
  verifyGuestOrderToken,
} from "@/lib/utils/guest-order-token";

function notFoundResponse() {
  return new NextResponse("Not Found", {
    status: 404,
    headers: SECURITY_HEADERS,
  });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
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

    let cookieConfig: GuestOrderCookieConfig;
    try {
      cookieConfig = buildGuestOrderCookieConfig(validId, validToken);
    } catch {
      return notFoundResponse();
    }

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
      process.env.AUTH_URL?.trim().replace(/\/+$/, "") ||
      request.nextUrl.origin;
    const cleanUrl = new URL(`/${validLocale}/shop/order/${validId}`, baseUrl);

    const response = NextResponse.redirect(cleanUrl, 302);
    response.cookies.set(
      cookieConfig.name,
      cookieConfig.value,
      cookieConfig.options,
    );
    Object.entries(SECURITY_HEADERS).forEach(([key, value]) => {
      response.headers.set(key, value);
    });
    return response;
  } catch (error) {
    console.error("[api/orders/guest-access] Unhandled error:", error);
    return new NextResponse("Internal Server Error", {
      status: 500,
      headers: SECURITY_HEADERS,
    });
  }
}
