"use server";

import { TeamContext } from "../../generated/prisma";
import { getVerifiedAdmin } from "@/lib/dal";
import {
  executeStandingsSync as runStandingsSync,
  executeTournamentSeasonsBootstrap as runTournamentSeasonsBootstrap,
  type StandingsSyncResult,
  type TournamentSeasonsBootstrapResult,
} from "@/lib/sync/standings-sync";

export async function executeStandingsSync(
  teamContext?: TeamContext,
  tournamentId?: string,
  seasonId?: string,
): Promise<StandingsSyncResult> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  return runStandingsSync(teamContext, tournamentId, seasonId);
}

export async function executeTournamentSeasonsBootstrap(
  seasonId?: string,
): Promise<TournamentSeasonsBootstrapResult> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  return runTournamentSeasonsBootstrap(seasonId);
}