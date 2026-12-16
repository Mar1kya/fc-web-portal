import H1 from "@/components/ui/heading"
import { getTranslations } from "next-intl/server"
import { Suspense } from "react";
import { ProfileData } from "./_components/profile-data";
import ProfileFormSkeleton from "./_components/profile-form-skeleton";
import { requireUser } from "@/lib/dal";

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
    const { locale } = await params;
    const t = await getTranslations({ locale, namespace: "ProfilePage.Metadata" });
    return {
        title: t("title"),
        description: t("description")
    }
}

export default async function ProfilePage() {
    await requireUser();
    const t = await getTranslations("ProfilePage");

    return (
        <>
            <H1 className="pb-6 text-center lg:text-left">{t("title")}</H1>
            <Suspense fallback={<ProfileFormSkeleton />}>
                <ProfileData />
            </Suspense>
        </>
    );
}