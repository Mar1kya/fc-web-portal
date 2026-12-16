import { prisma } from "@/lib/prisma";
import { DataTable } from "@/components/ui/data-table";
import { archiveColumns } from "./archive-columns";
import { TeamContext } from "../../../../../../../../../generated/prisma";
import { requireAdmin } from "@/lib/dal";

export default async function CoachesArchivTableSection({ currentTeam }: { currentTeam: TeamContext }) {
    await requireAdmin();

    const archivedCoaches = await prisma.coach.findMany({
        where: {
            deletedAt: { not: null },
            teamContext: currentTeam
        },
        orderBy: {
            deletedAt: "desc"
        },
        include: { translations: { where: { language: "uk" } } },
    });

    return (
        <DataTable
            columns={archiveColumns}
            data={archivedCoaches}
            searchPlaceholder="Пошук за ім'ям..."
        />
    );
}