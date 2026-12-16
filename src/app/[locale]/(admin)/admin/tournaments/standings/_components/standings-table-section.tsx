import { prisma } from "@/lib/prisma";
import { DataTable } from "@/components/ui/data-table";
import { columns } from "./columns";
import { requireAdmin } from "@/lib/dal";

export default async function StandingsTableSection({ seasonId, tournamentId }: { seasonId: string; tournamentId: string }) {
    await requireAdmin();

    const standings = await prisma.standing.findMany({
        where: {
            tournamentSeason: {
                seasonId,
                tournamentId,
            },
        },
        orderBy: {
            rank: "asc"
        }
    });

    return (
        <DataTable
            columns={columns}
            data={standings}
            searchPlaceholder="Пошук команди..."
        />
    );
}