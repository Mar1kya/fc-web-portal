import "server-only";

import { unstable_cache } from "next/cache";
import { prisma } from "@/lib/prisma";
import {
  AnalyticsPeriod,
  getGranularityForPeriod,
  getPeriodStartDate,
} from "./period";
import { Prisma } from "../../../generated/prisma";

export type SalesTimeSeriesPoint = {
  bucket: string;
  revenue: number;
  orderCount: number;
  aov: number;
};

export type TopProductPoint = {
  productId: string;
  productName: string;
  quantitySold: number;
  revenue: number;
};

export type SizeBreakdownPoint = {
  size: string;
  quantitySold: number;
};

export type CategoryBreakdownPoint = {
  categoryId: string;
  categoryName: string;
  revenue: number;
  quantitySold: number;
};

export type PaymentConversionStats = {
  paidCount: number;
  cancelledCount: number;
  refundPendingCount: number;
  pendingUnpaidCount: number;
  totalCount: number;
};

export type CustomizationStats = {
  customizedCount: number;
  totalItemCount: number;
  customizedShare: number;
};

const EXCLUDED_REVENUE_STATUSES = [
  "CANCELLED",
  "CANCELLED_REFUND_PENDING",
] as const;

function buildValidPaidOrderWhere(
  startDate: Date | null,
): Prisma.OrderWhereInput {
  return {
    deletedAt: null,
    isPaid: true,
    refundedAt: null,
    status: { notIn: [...EXCLUDED_REVENUE_STATUSES] },
    ...(startDate ? { createdAt: { gte: startDate } } : {}),
  };
}

function buildPeriodSql(startDate: Date | null): Prisma.Sql {
  return startDate
    ? Prisma.sql`AND o."createdAt" >= ${startDate}`
    : Prisma.empty;
}

export async function getSalesTimeSeries(
  period: AnalyticsPeriod,
): Promise<SalesTimeSeriesPoint[]> {
  const startDate = getPeriodStartDate(period);
  const periodSql = buildPeriodSql(startDate);
  const granularity = getGranularityForPeriod(period);
  const bucketFormat = granularity === "day" ? "YYYY-MM-DD" : "YYYY-MM";

  const rows = await prisma.$queryRaw<
    { bucket: string; revenue: string; order_count: bigint }[]
  >(Prisma.sql`
    SELECT
      TO_CHAR(
        (o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Kyiv',
        ${bucketFormat}
      ) AS bucket,
      SUM(o."totalPrice") AS revenue,
      COUNT(*) AS order_count
    FROM "Order" o
    WHERE o."deletedAt" IS NULL
      AND o."isPaid" = true
      AND o."refundedAt" IS NULL
      AND o."status" NOT IN ('CANCELLED', 'CANCELLED_REFUND_PENDING')
      ${periodSql}
    GROUP BY 1
    ORDER BY 1 ASC
  `);

  return rows.map((r) => {
    const revenue = Number(r.revenue);
    const orderCount = Number(r.order_count);
    return {
      bucket: r.bucket,
      revenue,
      orderCount,
      aov: orderCount > 0 ? revenue / orderCount : 0,
    };
  });
}

export async function getTopProducts(
  period: AnalyticsPeriod,
  limit = 10,
): Promise<TopProductPoint[]> {
  const startDate = getPeriodStartDate(period);
  const periodSql = buildPeriodSql(startDate);
  const safeLimit = Number.isFinite(limit)
    ? Math.max(1, Math.min(100, Math.trunc(limit)))
    : 10;

  const rows = await prisma.$queryRaw<
    {
      product_id: string;
      product_name: string;
      quantity_sold: bigint;
      revenue: string;
    }[]
  >(Prisma.sql`
    SELECT
      p.id AS product_id,
      COALESCE(pt_uk.name, pt_any.name, 'Товар') AS product_name,
      SUM(oi.quantity) AS quantity_sold,
      SUM(oi.quantity * oi."fixedPrice") AS revenue
    FROM "OrderItem" oi
    JOIN "Order" o ON o.id = oi."orderId"
    JOIN "Product" p ON p.id = oi."productId"
    LEFT JOIN "ProductTranslation" pt_uk
      ON pt_uk."productId" = p.id AND pt_uk.language = 'uk'
    LEFT JOIN LATERAL (
      SELECT name FROM "ProductTranslation" pt
      WHERE pt."productId" = p.id
      ORDER BY pt.id ASC
      LIMIT 1
    ) pt_any ON pt_uk.id IS NULL
    WHERE o."deletedAt" IS NULL
      AND o."isPaid" = true
      AND o."refundedAt" IS NULL
      AND o."status" NOT IN ('CANCELLED', 'CANCELLED_REFUND_PENDING')
      ${periodSql}
    GROUP BY p.id, product_name
    ORDER BY quantity_sold DESC
    LIMIT ${safeLimit}
  `);

  return rows.map((r) => ({
    productId: r.product_id,
    productName: r.product_name,
    quantitySold: Number(r.quantity_sold),
    revenue: Number(r.revenue),
  }));
}

export async function getSizeBreakdown(
  period: AnalyticsPeriod,
): Promise<SizeBreakdownPoint[]> {
  const startDate = getPeriodStartDate(period);

  const grouped = await prisma.orderItem.groupBy({
    by: ["size"],
    where: {
      order: buildValidPaidOrderWhere(startDate),
      size: { not: null },
    },
    _sum: { quantity: true },
  });

  return grouped
    .filter((g): g is typeof g & { size: string } => g.size !== null)
    .map((g) => ({
      size: g.size,
      quantitySold: g._sum.quantity ?? 0,
    }))
    .sort((a, b) => b.quantitySold - a.quantitySold);
}

export async function getSizeBreakdownForProduct(
  period: AnalyticsPeriod,
  productId: string,
): Promise<SizeBreakdownPoint[]> {
  const startDate = getPeriodStartDate(period);

  const grouped = await prisma.orderItem.groupBy({
    by: ["size"],
    where: {
      productId,
      order: buildValidPaidOrderWhere(startDate),
      size: { not: null },
    },
    _sum: { quantity: true },
  });

  return grouped
    .filter((g): g is typeof g & { size: string } => g.size !== null)
    .map((g) => ({
      size: g.size,
      quantitySold: g._sum.quantity ?? 0,
    }))
    .sort((a, b) => b.quantitySold - a.quantitySold);
}

export async function getCategoryBreakdown(
  period: AnalyticsPeriod,
): Promise<CategoryBreakdownPoint[]> {
  const startDate = getPeriodStartDate(period);
  const periodSql = buildPeriodSql(startDate);

  const rows = await prisma.$queryRaw<
    {
      category_id: string;
      category_name: string;
      revenue: string;
      quantity_sold: bigint;
    }[]
  >(Prisma.sql`
    SELECT
      c.id AS category_id,
      COALESCE(ct_uk.name, ct_any.name, 'Без категорії') AS category_name,
      SUM(oi.quantity * oi."fixedPrice") AS revenue,
      SUM(oi.quantity) AS quantity_sold
    FROM "OrderItem" oi
    JOIN "Order" o ON o.id = oi."orderId"
    JOIN "Product" p ON p.id = oi."productId"
    JOIN "Category" c ON c.id = p."categoryId"
    LEFT JOIN "CategoryTranslation" ct_uk
      ON ct_uk."categoryId" = c.id AND ct_uk.language = 'uk'
    LEFT JOIN LATERAL (
      SELECT name FROM "CategoryTranslation" ct
      WHERE ct."categoryId" = c.id
      ORDER BY ct.id ASC
      LIMIT 1
    ) ct_any ON ct_uk.id IS NULL
    WHERE o."deletedAt" IS NULL
      AND o."isPaid" = true
      AND o."refundedAt" IS NULL
      AND o."status" NOT IN ('CANCELLED', 'CANCELLED_REFUND_PENDING')
      ${periodSql}
    GROUP BY c.id, category_name
    ORDER BY revenue DESC
  `);

  return rows.map((r) => ({
    categoryId: r.category_id,
    categoryName: r.category_name,
    revenue: Number(r.revenue),
    quantitySold: Number(r.quantity_sold),
  }));
}

export async function getPaymentConversion(
  period: AnalyticsPeriod,
): Promise<PaymentConversionStats> {
  const startDate = getPeriodStartDate(period);
  const periodSql = buildPeriodSql(startDate);

  const [row] = await prisma.$queryRaw<
    {
      paid_count: bigint;
      cancelled_count: bigint;
      refund_pending_count: bigint;
      pending_unpaid_count: bigint;
      total_count: bigint;
    }[]
  >(Prisma.sql`
    SELECT
      COUNT(*) FILTER (
        WHERE o."isPaid" = true
          AND o."refundedAt" IS NULL
          AND o."status" NOT IN ('CANCELLED', 'CANCELLED_REFUND_PENDING')
      ) AS paid_count,
      COUNT(*) FILTER (
        WHERE o."status" = 'CANCELLED_REFUND_PENDING'
          AND o."refundedAt" IS NULL
      ) AS refund_pending_count,
      COUNT(*) FILTER (
        WHERE o."refundedAt" IS NOT NULL
          OR o."status" = 'CANCELLED'
      ) AS cancelled_count,
      COUNT(*) FILTER (
        WHERE o."isPaid" = false
          AND o."refundedAt" IS NULL
          AND o."status" NOT IN ('CANCELLED', 'CANCELLED_REFUND_PENDING')
      ) AS pending_unpaid_count,
      COUNT(*) AS total_count
    FROM "Order" o
    WHERE o."deletedAt" IS NULL
      ${periodSql}
  `);

  return {
    paidCount: Number(row?.paid_count ?? 0),
    cancelledCount: Number(row?.cancelled_count ?? 0),
    refundPendingCount: Number(row?.refund_pending_count ?? 0),
    pendingUnpaidCount: Number(row?.pending_unpaid_count ?? 0),
    totalCount: Number(row?.total_count ?? 0),
  };
}

export async function getCustomizationStats(
  period: AnalyticsPeriod,
): Promise<CustomizationStats> {
  const startDate = getPeriodStartDate(period);

  const baseWhere = {
    order: buildValidPaidOrderWhere(startDate),
  };

  const [customizedCount, totalItemCount] = await Promise.all([
    prisma.orderItem.count({
      where: {
        ...baseWhere,
        OR: [{ customName: { not: null } }, { customNumber: { not: null } }],
      },
    }),
    prisma.orderItem.count({ where: baseWhere }),
  ]);

  return {
    customizedCount,
    totalItemCount,
    customizedShare: totalItemCount > 0 ? customizedCount / totalItemCount : 0,
  };
}

export type ShopAnalytics = {
  salesTimeSeries: SalesTimeSeriesPoint[];
  topProducts: TopProductPoint[];
  sizeBreakdown: SizeBreakdownPoint[];
  categoryBreakdown: CategoryBreakdownPoint[];
  paymentConversion: PaymentConversionStats;
  customizationStats: CustomizationStats;
};

export const SHOP_ANALYTICS_CACHE_TAG = "shop-analytics";

async function computeShopAnalytics(
  period: AnalyticsPeriod,
): Promise<ShopAnalytics> {
  const [
    salesTimeSeries,
    topProducts,
    sizeBreakdown,
    categoryBreakdown,
    paymentConversion,
    customizationStats,
  ] = await Promise.all([
    getSalesTimeSeries(period),
    getTopProducts(period),
    getSizeBreakdown(period),
    getCategoryBreakdown(period),
    getPaymentConversion(period),
    getCustomizationStats(period),
  ]);

  return {
    salesTimeSeries,
    topProducts,
    sizeBreakdown,
    categoryBreakdown,
    paymentConversion,
    customizationStats,
  };
}

const getCachedShopAnalytics = unstable_cache(
  async (period: AnalyticsPeriod) => computeShopAnalytics(period),
  ["shop-analytics"],
  {
    revalidate: 120,
    tags: [SHOP_ANALYTICS_CACHE_TAG],
  },
);

export async function getShopAnalytics(
  period: AnalyticsPeriod,
): Promise<ShopAnalytics> {
  return getCachedShopAnalytics(period);
}