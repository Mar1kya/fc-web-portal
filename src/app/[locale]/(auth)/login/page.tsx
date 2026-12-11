import LoginForm from "@/components/auth/login-form"
import { redirect } from "@/i18n/navigation";
import { getVerifiedUser } from "@/lib/dal";
import { getLocale, getTranslations } from "next-intl/server";

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "LoginPage.Metadata" })
  return {
    title: t("title"),
    description: t("description")
  }
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const user = await getVerifiedUser();
  if (user) {
    redirect({ href: "/profile", locale: await getLocale() });
  }
  const { error } = await searchParams;
  const t = await getTranslations("LoginPage");

  const oauthError =
    error === "OAuthAccountNotLinked"
      ? t("oauth-errors.OAuthAccountNotLinked")
      : error
        ? t("oauth-errors.default")
        : null;

  return <LoginForm oauthError={oauthError} />;
}