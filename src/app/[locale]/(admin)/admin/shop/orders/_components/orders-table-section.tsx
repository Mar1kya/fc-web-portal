import { prisma } from "@/lib/prisma";
import { DataTable } from "@/components/ui/data-table";
import { columns } from "./columns";
import { ExpireOrdersTrigger } from "@/components/expire-orders-trigger";
import { requireAdmin } from "@/lib/dal";

const filterConfigs = [
    {
        columnId: "status",
        placeholder: "Статус замовлення",
        options: [
            { label: "Очікує", value: "PENDING" },
            { label: "Відправлено", value: "SHIPPED" },
            { label: "Доставлено", value: "DELIVERED" },
            { label: "Скасовано", value: "CANCELLED" },
            { label: "Скасовано, очікує повернення", value: "CANCELLED_REFUND_PENDING" },
        ],
    },
    {
        columnId: "isPaid",
        placeholder: "Стан оплати",
        options: [
            { label: "Оплачено", value: "PAID" },
            { label: "Не оплачено", value: "UNPAID" },
            { label: "Повернено", value: "REFUNDED" },
        ],
    },
    {
        columnId: "paymentMethod",
        placeholder: "Спосіб оплати",
        options: [
            { label: "Картою", value: "CARD" },
            { label: "Накладений платіж", value: "COD" },
        ],
    },
];

export default async function OrdersTableSection() {
    await requireAdmin();

    const rawOrders = await prisma.order.findMany({
        where: { deletedAt: null },
        include: {
            orderItems: {
                include: {
                    product: {
                        select: {
                            translations: {
                                where: { language: "uk" },
                                select: { language: true, name: true },
                            },
                        },
                    },
                },
            },
        },
        orderBy: { createdAt: "desc" },
        take: 500,
    });

    const orders = rawOrders.map((order) => ({
        ...order,
        totalPrice: Number(order.totalPrice),
        orderItems: order.orderItems.map((item) => ({
            ...item,
            fixedPrice: Number(item.fixedPrice),
        })),
    }));

    return (
        <>
            <ExpireOrdersTrigger scope="all" />
            <DataTable
                columns={columns}
                data={orders}
                searchPlaceholder="Пошук за клієнтом або товаром..."
                filters={filterConfigs}
            />
        </>
    );
}