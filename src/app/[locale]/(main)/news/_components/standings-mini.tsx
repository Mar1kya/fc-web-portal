import { prisma } from "@/lib/prisma";
import Image from "next/image";
import { ChevronRight } from "lucide-react";
import {
    Card,
    CardContent,
    CardFooter,
    CardHeader,
    CardTitle,
} from "@/components/ui/card";
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { getLocale, getTranslations } from "next-intl/server";
import { getTranslation } from "@/lib/utils/get-translation";
import { TARGET_TEAM_ORIGINAL_NAME } from "@/lib/constants";
import { Link } from "@/i18n/navigation";

export default async function StandingsMini() {
    const t = await getTranslations("NewsPage.StandingsMini");
    const locale = await getLocale();

    const allStandings = await prisma.standing.findMany({
        where: {
            tournamentSeason: {
                season: { isActive: true, deletedAt: null },
                tournament: { slug: "upl", deletedAt: null },
            },
        },
        orderBy: { rank: "asc" },
        include: {
            tournamentSeason: {
                include: {
                    tournament: {
                        include: {
                            translations: true,
                        },
                    },
                    season: true,
                },
            },
        },
    });

    const dictionaries = await prisma.teamDictionary.findMany({
        include: {
            translations: true,
        }
    });

    if (allStandings.length === 0) return null;

    const findDictEntry = (teamName: string) => {
        const normalized = teamName.trim();
        return dictionaries.find(
            (d) =>
                d.originalName.trim() === normalized ||
                d.translations.some((tr) => tr.name.trim() === normalized),
        );
    };

    const targetIndex = allStandings.findIndex((standing) => {
        const dictEntry = findDictEntry(standing.teamName);
        return dictEntry?.originalName === TARGET_TEAM_ORIGINAL_NAME;
    });

    let startIndex = 0;
    if (targetIndex !== -1) {
        startIndex = Math.max(0, targetIndex - 2);
        if (startIndex + 5 > allStandings.length) {
            startIndex = Math.max(0, allStandings.length - 5);
        }
    }
    const displayStandings = allStandings.slice(startIndex, startIndex + 5);
    const firstRow = allStandings[0];
    const translatedTournament = getTranslation(firstRow.tournamentSeason.tournament, locale);
    const tournamentName = translatedTournament?.name || t("title");
    const seasonName = firstRow.tournamentSeason.season?.name || "";

    return (
        <Card className="shadow-sm">
            <CardHeader>
                <CardTitle className="text-lg flex items-center justify-between">
                    {tournamentName}
                    <span className="text-xs font-normal text-muted-foreground">
                        {seasonName}
                    </span>
                </CardTitle>
            </CardHeader>
            <CardContent className="p-0 pb-2">
                <Table>
                    <TableHeader>
                        <TableRow className="hover:bg-transparent border-b">
                            <TableHead className="w-7.5 h-8 text-center px-1 text-[10px] font-semibold">#</TableHead>
                            <TableHead className="h-8 px-1 text-[10px] font-semibold">{t("team")}</TableHead>
                            <TableHead className="w-7.5 h-8 text-center px-1 text-[10px] font-semibold" title={t("playedTitle")}>{t("played")}</TableHead>
                            <TableHead className="w-7.5 h-8 text-center px-1 text-[10px] font-semibold" title={t("pointsTitle")}>{t("points")}</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {displayStandings.map((team) => {
                            const dictEntry = findDictEntry(team.teamName);
                            const translatedTeamName = getTranslation(dictEntry, locale)?.name || team.teamName;
                            const isTargetTeam = dictEntry?.originalName === TARGET_TEAM_ORIGINAL_NAME;

                            return (
                                <TableRow
                                    key={team.id}
                                    className={`border-b-0 transition-colors ${isTargetTeam ? "bg-primary/10 hover:bg-primary/15" : "hover:bg-muted/50"}`}
                                >
                                    <TableCell className={`py-2 px-1 text-center text-xs ${isTargetTeam ? "font-bold text-primary" : "text-muted-foreground"}`}>
                                        {team.rank}
                                    </TableCell>
                                    <TableCell className="py-2 px-1">
                                        <div className="flex items-center overflow-hidden">
                                            {team.teamLogo && (
                                                <div className="relative w-5 h-5 mr-2 shrink-0">
                                                    <Image
                                                        src={team.teamLogo}
                                                        alt={translatedTeamName}
                                                        fill
                                                        sizes="20px"
                                                        className="object-contain"
                                                        unoptimized
                                                        referrerPolicy="no-referrer"
                                                    />
                                                </div>
                                            )}
                                            <span className={`text-sm truncate ${isTargetTeam ? "font-bold" : "font-medium"}`}>
                                                {translatedTeamName}
                                            </span>
                                        </div>
                                    </TableCell>
                                    <TableCell className={`py-2 px-1 text-center text-xs ${isTargetTeam ? "font-semibold" : "text-muted-foreground"}`}>
                                        {team.played}
                                    </TableCell>
                                    <TableCell className={`py-2 px-1 text-center text-xs font-bold ${isTargetTeam ? "text-primary" : ""}`}>
                                        {team.points}
                                    </TableCell>
                                </TableRow>
                            );
                        })}
                    </TableBody>
                </Table>
            </CardContent>
            <CardFooter className="p-2 border-t border-dashed">
                <Button asChild variant="ghost" className="w-full h-8 text-xs text-muted-foreground hover:text-foreground">
                    <Link href="/standings/upl" className="flex items-center justify-center">
                        {t("fullTable")}
                        <ChevronRight className="w-3 h-3 ml-1" />
                    </Link>
                </Button>
            </CardFooter>
        </Card>
    );
}