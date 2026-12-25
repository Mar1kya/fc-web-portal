import { auth } from "@/auth";
import createMiddleware from "next-intl/middleware";
import { routing } from "@/i18n/routing";
import { NextResponse } from "next/server";

const intlMiddleware = createMiddleware(routing);

const protectedPages = ["/profile", "/admin"];
const adminPages = ["/admin"];

function isRouteMatch(pathname: string, route: string): boolean {
  return pathname === route || pathname.startsWith(`${route}/`);
}

export default auth((req) => {
  const { nextUrl } = req;
  const session = req.auth;
  const isLoggedIn = Boolean(session?.user?.id);
  const userRole = session?.user?.role;

  const normalizedPathname = nextUrl.pathname.replace(/\/{2,}/g, "/");
  const firstSegment = normalizedPathname.split("/")[1];

  const hasLocale = (routing.locales as readonly string[]).includes(
    firstSegment,
  );

  const pathname = hasLocale
    ? normalizedPathname.slice(firstSegment.length + 1) || "/"
    : normalizedPathname;

  const redirectTo = (path: string) => {
    const url = nextUrl.clone();
    const prefix =
      hasLocale && firstSegment !== routing.defaultLocale
        ? `/${firstSegment}`
        : "";
    url.pathname = path === "/" ? prefix || "/" : `${prefix}${path}`;
    url.search = "";
    return NextResponse.redirect(url);
  };

  if (
    !isLoggedIn &&
    protectedPages.some((route) => isRouteMatch(pathname, route))
  ) {
    return redirectTo("/login");
  }

  if (adminPages.some((route) => isRouteMatch(pathname, route))) {
    if (userRole !== "ADMIN") {
      return redirectTo("/");
    }
  }

  return intlMiddleware(req);
});

export const config = {
  matcher: ["/((?!api|_next|_vercel|.*\\..*).*)"],
};
