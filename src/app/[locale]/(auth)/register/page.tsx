import RegisterForm from "@/components/auth/register-form"
import { redirect } from "@/i18n/navigation";
import { getVerifiedUser } from "@/lib/dal";
import { getLocale, getTranslations } from "next-intl/server";

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "RegisterPage.Metadata" })
  return {
    title: t("title"),
    description: t("description")
  }
}

export default async function RegisterPage() {
  const user = await getVerifiedUser();
  if (user) {
    redirect({ href: "/profile", locale: await getLocale() });
  }
  return (
    <RegisterForm />
  )
}
