import { prisma } from "@/lib/prisma";
import ProfileForm from "./profile-form";
import { redirect } from "@/i18n/navigation";
import { requireUser } from "@/lib/dal";
import { getLocale } from "next-intl/server";

export async function ProfileData() {
    const sessionUser = await requireUser();
    const user = await prisma.user.findUnique({
        where: { id: sessionUser.id, deletedAt: null },
        select: { name: true, email: true, image: true },
    });
    const locale = await getLocale();

    if (!user) {
        return redirect({ locale, href: "/login" });
    }


    return <ProfileForm user={user} />;
}