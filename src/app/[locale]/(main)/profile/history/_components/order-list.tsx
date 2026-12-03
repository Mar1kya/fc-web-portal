import { prisma } from "@/lib/prisma";
import { getTranslations } from "next-intl/server";
import OrderHistoryCard from "./order-history-card";
import { PAGINATION } from "@/lib/constants";
import { Prisma } from "../../../../../../../generated/prisma";
import AppPagination from "@/components/layout/app-pagination";
import { ExpireOrdersTrigger } from "@/components/expire-orders-trigger";
import { getCurrentUser, requireUser } from "@/lib/dal";

export default async function OrderList({ searchParams }: {
    searchParams: { [key: string]: string | string[] | undefined }
}) {
    const user = await requireUser();
    const t = await getTranslations("ProfilePage.History");
    const status = searchParams.status as string | undefined;
    const sort = searchParams.sort as string | undefined;
    const page = searchParams.page;

    const pageParam = typeof page === 'string' ? parseInt(page) : 1;
    const currentPage = isNaN(pageParam) || pageParam < 1 ? 1 : pageParam;

    const whereCondition: Prisma.OrderWhereInput = {
        userId: user.id,
    };

    const ALLOWED = ["PENDING", "SHIPPED", "DELIVERED", "CANCELLED"] as const;
    if (status === "PAID") whereCondition.isPaid = true;
    else if (status && (ALLOWED as readonly string[]).includes(status)) {
        whereCondition.status = status as (typeof ALLOWED)[number];
    }

    const sortOrder = sort === "asc" ? "asc" : "desc";

    const [orders, totalItems] = await Promise.all([
        prisma.order.findMany({
            where: whereCondition,
            include: {
                orderItems: {
                    select: {
                        id: true,
                        quantity: true,
                        fixedPrice: true,
                        size: true,
                        product: {
                            select: {
                                media: { take: 3 },
                                translations: true,
                            }
                        }
                    }
                }
            },
            orderBy: { createdAt: sortOrder },
            skip: (currentPage - 1) * PAGINATION.ORDERS_PER_PAGE,
            take: PAGINATION.ORDERS_PER_PAGE,
        }),
        prisma.order.count({ where: whereCondition })
    ]);

    const totalPages = Math.ceil(totalItems / PAGINATION.ORDERS_PER_PAGE);

    if (orders.length === 0) {
        return (
            <>
                <ExpireOrdersTrigger userId={user.id} />
                <div className="text-center py-12 text-muted-foreground bg-muted/10 rounded-xl border border-dashed">
                    {t("empty")}
                </div>
            </>
        );
    }

    return (
        <>
            <ExpireOrdersTrigger userId={user.id} />
            <div className="flex flex-col gap-4">
                {orders.map((order) => (
                    <OrderHistoryCard key={order.id} order={order} />
                ))}
            </div>
            {totalPages > 1 && (
                <AppPagination totalPages={totalPages} currentPage={currentPage} />
            )}
        </>
    );
}