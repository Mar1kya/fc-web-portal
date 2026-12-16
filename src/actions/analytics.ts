"use server";

import { getSizeBreakdownForProduct } from "@/lib/analytics/shop-analytics";
import type { SizeBreakdownPoint } from "@/lib/analytics/shop-analytics";
import type { AnalyticsPeriod } from "@/lib/analytics/period";
import { getAdmin } from "@/lib/dal";

type ActionState = {
  success: boolean;
  message: string;
};

type SizeBreakdownActionState = SizeBreakdownPoint[] | ActionState;

export async function getSizeBreakdownForProductAction(
  period: AnalyticsPeriod,
  productId: string,
): Promise<SizeBreakdownActionState> {
  if (!(await getAdmin())) return { success: false, message: "Немає прав" };

  return getSizeBreakdownForProduct(period, productId);
}
