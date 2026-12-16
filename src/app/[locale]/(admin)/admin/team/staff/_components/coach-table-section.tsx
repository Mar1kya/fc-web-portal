import { prisma } from "@/lib/prisma";
import { TeamContext } from "../../../../../../../../generated/prisma";
import { DataTable } from "@/components/ui/data-table";
import { columns } from "./columns";
import { requireAdmin } from "@/lib/dal";

export default async function CoachesTableSection({ currentTeam }: { currentTeam: TeamContext }) {
    await requireAdmin();

    const coaches = await prisma.coach.findMany({
        where: {
            deletedAt: null,
            teamContext: currentTeam
        },
        include: { translations: { where: { language: "uk" } } },
        orderBy: { createdAt: "asc" }
    });

    return (
        <DataTable
            columns={columns}
            data={coaches}
            searchPlaceholder="Пошук за ім'ям..."
        />
    );
}