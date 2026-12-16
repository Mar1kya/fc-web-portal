import { DataTable, DataTableFilterOption } from "@/components/ui/data-table";
import { prisma } from "@/lib/prisma";
import { columns } from "./columns";
import { postStatusOptions, postTypeTranslations, teamContextTranslations } from "@/lib/constants";
import { requireAdmin } from "@/lib/dal";

const newsFilters: DataTableFilterOption[] = [
    {
        columnId: "teamContext",
        placeholder: "Всі команди",
        options: Object.entries(teamContextTranslations).map(([value, label]) => ({
            value,
            label,
        })),
    },
    {
        columnId: "type",
        placeholder: "Всі категорії",
        options: Object.entries(postTypeTranslations).map(([value, label]) => ({
            value,
            label,
        })),
    },
    {
        columnId: "isPublished",
        placeholder: "Всі статуси",
        options: postStatusOptions,
    },
];


export default async function NewsTableSection() {
    await requireAdmin();

    const posts = await prisma.post.findMany({
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        take: 500,
        include: {
            translations: { where: { language: "uk" } },
            media: { take: 1 }
        }
    });

    return (
        <DataTable
            columns={columns}
            data={posts}
            searchPlaceholder="Пошук за заголовком..."
            filters={newsFilters}
        />
    );
}