"use server";

import { getSizeBreakdownForProduct } from "@/lib/analytics/shop-analytics";
import type { SizeBreakdownPoint } from "@/lib/analytics/shop-analytics";
import type { AnalyticsPeriod } from "@/lib/analytics/period";
import { getVerifiedAdmin } from "@/lib/dal";
import { sizeBreakdownInputSchema } from "@/lib/schemas";

type ActionErrorState = {
  success: false;
  message: string;
};

type SizeBreakdownActionState = SizeBreakdownPoint[] | ActionErrorState;

export async function getSizeBreakdownForProductAction(
  period: AnalyticsPeriod,
  productId: string,
): Promise<SizeBreakdownActionState> {
  if (!(await getVerifiedAdmin())) {
    return { success: false, message: "Немає прав" };
  }

  const parsed = sizeBreakdownInputSchema.safeParse({ period, productId });
  if (!parsed.success) {
    return { success: false, message: "Некоректні параметри запиту." };
  }

  try {
    return await getSizeBreakdownForProduct(
      parsed.data.period,
      parsed.data.productId,
    );
  } catch (error) {
    console.error("[analytics] getSizeBreakdownForProductAction failed:", error);
    return {
      success: false,
      message: "Не вдалося завантажити аналітику розмірів.",
    };
  }
}