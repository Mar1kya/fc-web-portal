import { getLocale, getTranslations } from "next-intl/server";
import H1 from "@/components/ui/heading";
import OrderHistoryTabs from "./_components/order-history-tabs";
import LinkOrderModal from "./_components/link-order-modal";
import { Suspense } from "react";
import OrderListSkeleton from "./_components/order-list-skeleton";
import OrderList from "./_components/order-list";
import { requireUser } from "@/lib/dal";


export async function generateMetadata() {
    const locale = await getLocale();
    const t = await getTranslations({ locale, namespace: "ProfilePage.History" });

    return {
        title: t("title"),
        description: t("description"),
    };
}

export default async function OrderHistoryPage({ searchParams }: { searchParams: Promise<{ status?: string; sort?: string; page?: string }> }) {
    await requireUser();

    const t = await getTranslations("ProfilePage.History");
    const resolvedSearchParams = await searchParams;

    return (
        <div className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                    <H1>{t("title")}</H1>
                    <p className="text-muted-foreground mt-1">
                        {t("description")}
                    </p>
                </div>
                <LinkOrderModal />
            </div>
            <OrderHistoryTabs />
            <Suspense
                key={JSON.stringify(resolvedSearchParams)}
                fallback={<OrderListSkeleton />}
            >
                <OrderList
                    searchParams={resolvedSearchParams}
                />
            </Suspense>
        </div>
    );
}