"use server";

import { BOOTSTRAP_ADMIN_LIMIT, BOOTSTRAP_ADMIN_WINDOW_MS, STANDINGS_SYNC_ADMIN_LIMIT, STANDINGS_SYNC_ADMIN_WINDOW_MS } from "@/lib/constants";
import { TeamContext } from "../../generated/prisma";
import { getVerifiedAdmin } from "@/lib/dal";
import { checkRateLimit, formatRetryAfter } from "@/lib/rate-limit";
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
  const admin = await getVerifiedAdmin();
  if (!admin) {
    return { success: false, message: "Немає прав" };
  }

  const limit = await checkRateLimit(
    `sync:standings:admin:${admin.id}`,
    STANDINGS_SYNC_ADMIN_LIMIT,
    STANDINGS_SYNC_ADMIN_WINDOW_MS,
  );
  if (!limit.allowed) {
    return {
      success: false,
      message: `Занадто багато запитів синхронізації. Спробуйте через ${formatRetryAfter(limit.retryAfterMs ?? 0)}.`,
    };
  }

  return runStandingsSync(teamContext, tournamentId, seasonId);
}

export async function executeTournamentSeasonsBootstrap(
  seasonId?: string,
): Promise<TournamentSeasonsBootstrapResult> {
  const admin = await getVerifiedAdmin();
  if (!admin) {
    return { success: false, message: "Немає прав" };
  }

  const limit = await checkRateLimit(
    `sync:bootstrap:admin:${admin.id}`,
    BOOTSTRAP_ADMIN_LIMIT,
    BOOTSTRAP_ADMIN_WINDOW_MS,
  );
  if (!limit.allowed) {
    return {
      success: false,
      message: `Занадто багато запитів резолву. Спробуйте через ${formatRetryAfter(limit.retryAfterMs ?? 0)}.`,
    };
  }

  return runTournamentSeasonsBootstrap(seasonId);
}