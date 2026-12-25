import {
  MatchStatus,
  OrderStatusEnum,
  PostType,
  TeamContext,
} from "../../generated/prisma";

export const MIN_PASSWORD_LENGTH = 8;
export const MIN_NAME_LENGTH = 2;
export const PAGINATION = {
  NEWS_PER_PAGE: 16,
  SHOP_PER_PAGE: 12,
  ORDERS_PER_PAGE: 10,
  GALLERIES_PER_PAGE: 12,
};
export const TARGET_TEAM_ORIGINAL_NAME = "Polissya Zhytomyr";
export const SOFASCORE_TEAM_IDS: Partial<Record<TeamContext, string>> = {
  [TeamContext.MAIN_TEAM]: "258536",
  [TeamContext.RESERVE]: "1244265",
  [TeamContext.U19]: "266098",
  [TeamContext.U21]: "1256104",
  [TeamContext.WOMEN]: "828928",
};
export const MAX_QTY_PER_ITEM = 10;
export const LOCALES = ["uk", "en"];

export const postTypeTranslations: Record<PostType, string> = {
  NEWS: "Новина",
  INTERVIEW: "Інтерв'ю",
  STATEMENT: "Офіційно",
};

export const teamContextTranslations: Record<TeamContext, string> = {
  MAIN_TEAM: "Основна команда",
  RESERVE: "Друга команда",
  U21: "U21",
  U19: "U19",
  WOMEN: "Жіноча команда",
  GENERAL: "Загальний склад",
};
export const teamContextSuffixesUk: Record<TeamContext, string> = {
  MAIN_TEAM: "",
  RESERVE: "2",
  U21: "U-21",
  U19: "U-19",
  WOMEN: "Жінки",
  GENERAL: "",
};

export const postStatusOptions = [
  { value: "PUBLISHED", label: "Опубліковано" },
  { value: "SCHEDULED", label: "Заплановано" },
  { value: "DRAFT", label: "Чернетка" },
];
export const COUNTRIES = [
  { code: "UKR", name: "Ukraine" },
  { code: "ENG", name: "England" },
  { code: "SCO", name: "Scotland" },
  { code: "WAL", name: "Wales" },
  { code: "ARG", name: "Argentina" },
  { code: "AUS", name: "Australia" },
  { code: "AUT", name: "Austria" },
  { code: "BEL", name: "Belgium" },
  { code: "BRA", name: "Brazil" },
  { code: "CAN", name: "Canada" },
  { code: "CHE", name: "Switzerland" },
  { code: "CHL", name: "Chile" },
  { code: "CMR", name: "Cameroon" },
  { code: "COL", name: "Colombia" },
  { code: "CRI", name: "Costa Rica" },
  { code: "HRV", name: "Croatia" },
  { code: "CZE", name: "Czech Republic" },
  { code: "DNK", name: "Denmark" },
  { code: "ECU", name: "Ecuador" },
  { code: "EGY", name: "Egypt" },
  { code: "ESP", name: "Spain" },
  { code: "FRA", name: "France" },
  { code: "DEU", name: "Germany" },
  { code: "GHA", name: "Ghana" },
  { code: "GRC", name: "Greece" },
  { code: "HUN", name: "Hungary" },
  { code: "IRN", name: "Iran" },
  { code: "IRL", name: "Ireland" },
  { code: "ISL", name: "Iceland" },
  { code: "ISR", name: "Israel" },
  { code: "ITA", name: "Italy" },
  { code: "CIV", name: "Ivory Coast" },
  { code: "JPN", name: "Japan" },
  { code: "MEX", name: "Mexico" },
  { code: "MAR", name: "Morocco" },
  { code: "NLD", name: "Netherlands" },
  { code: "NGA", name: "Nigeria" },
  { code: "NOR", name: "Norway" },
  { code: "PER", name: "Peru" },
  { code: "POL", name: "Poland" },
  { code: "PRT", name: "Portugal" },
  { code: "QAT", name: "Qatar" },
  { code: "ROU", name: "Romania" },
  { code: "SEN", name: "Senegal" },
  { code: "SRB", name: "Serbia" },
  { code: "SVK", name: "Slovakia" },
  { code: "SVN", name: "Slovenia" },
  { code: "KOR", name: "South Korea" },
  { code: "SWE", name: "Sweden" },
  { code: "TUR", name: "Turkey" },
  { code: "USA", name: "United States" },
  { code: "URY", name: "Uruguay" },
  { code: "GEO", name: "Georgia" },
  { code: "ALB", name: "Albania" },
  { code: "MNE", name: "Montenegro" },
  { code: "BIH", name: "Bosnia & Herzegovina" },
  { code: "MKD", name: "North Macedonia" },
  { code: "FIN", name: "Finland" },
  { code: "DZA", name: "Algeria" },
  { code: "TUN", name: "Tunisia" },
].sort((a, b) => a.name.localeCompare(b.name));

export const STANDARD_SIZES = [
  "XXS",
  "XS",
  "S",
  "M",
  "L",
  "XL",
  "XXL",
  "3XL",
  "4XL",
  "ONE SIZE",
];
export const statusColors: Record<OrderStatusEnum, string> = {
  PENDING: "bg-amber-500/10 text-amber-500 border-none",
  PAID: "bg-emerald-600/10 text-emerald-600 border-none",
  SHIPPED: "bg-blue-500/10 text-blue-500 border-none",
  DELIVERED: "bg-emerald-600/10 text-emerald-600 border-none",
  CANCELLED: "bg-destructive/10 text-destructive border-none",
  CANCELLED_REFUND_PENDING: "bg-orange-500/10 text-orange-500 border-none",
};

export const statusTranslations: Record<OrderStatusEnum, string> = {
  PENDING: "Очікує",
  PAID: "Оплачено",
  SHIPPED: "Відправлено",
  DELIVERED: "Доставлено",
  CANCELLED: "Скасовано",
  CANCELLED_REFUND_PENDING: "Скасовано, очікує повернення",
};
export const adminLabels: Record<string, string> = {
  paid: "Оплачено",
  refunded: "Повернено",
  refundPending: "Очікує повернення",
  notPaid: "Не оплачено",
  "statuses.CANCELLED": "Скасовано",
  paymentUponDelivery: "Оплата при отриманні",
};
export function getPaymentBadgeConfig(
  isPaid: boolean,
  status: OrderStatusEnum,
  paymentMethod: "CARD" | "COD",
  refundedAt: Date | null,
): { labelKey: string; className: string } {
  const isCancelled =
    status === OrderStatusEnum.CANCELLED ||
    status === OrderStatusEnum.CANCELLED_REFUND_PENDING;

  if (isCancelled && refundedAt) {
    return {
      labelKey: "refunded",
      className: "bg-orange-500/10 text-orange-500 border-none",
    };
  }
  if (
    status === OrderStatusEnum.CANCELLED_REFUND_PENDING ||
    (status === OrderStatusEnum.CANCELLED && isPaid && !refundedAt)
  ) {
    return {
      labelKey: "refundPending",
      className: "bg-amber-500/10 text-amber-500 border-none",
    };
  }
  if (isPaid) {
    return {
      labelKey: "paid",
      className: "bg-emerald-600 hover:bg-emerald-600 text-white border-none",
    };
  }
  if (isCancelled) {
    return {
      labelKey: "statuses.CANCELLED",
      className: "bg-destructive/10 text-destructive border-none",
    };
  }
  if (paymentMethod === "CARD") {
    return {
      labelKey: "notPaid",
      className: "bg-amber-500/10 text-amber-500 border-none",
    };
  }
  return {
    labelKey: "paymentUponDelivery",
    className: "bg-blue-500/10 text-blue-500 border-none",
  };
}

export const matchStatusTranslations: Record<MatchStatus, string> = {
  SCHEDULED: "Заплановано",
  LIVE: "Наживо",
  FINISHED: "Завершено",
  POSTPONED: "Перенесено",
  CANCELED: "Скасовано",
};
export const TEAM_CONTEXT_PRIORITY: Record<TeamContext, number> = {
  [TeamContext.MAIN_TEAM]: 0,
  [TeamContext.RESERVE]: 1,
  [TeamContext.U21]: 2,
  [TeamContext.U19]: 3,
  [TeamContext.WOMEN]: 0,
  [TeamContext.GENERAL]: 0,
};

export const TIMEZONE_COOKIE = "user-timezone";
export const DEFAULT_TIMEZONE = "Europe/Kyiv";

export const NON_CANCELLABLE_STATUSES = [
  "SHIPPED",
  "DELIVERED",
  "CANCELLED",
  "CANCELLED_REFUND_PENDING",
];

export const SOFASCORE_SYNC_MAX_PAGES = 30;

export const ORDER_STATUSES = [
  "ALL",
  "PENDING",
  "PAID",
  "SHIPPED",
  "DELIVERED",
  "CANCELLED",
];
export type StandingsSortKey =
  | "rank"
  | "played"
  | "win"
  | "draw"
  | "lose"
  | "goalDifference"
  | "points";
export const RATE_LIMIT_MAX_RETRIES = 3;
export const IP_CHARS_RE = /^[0-9a-fA-F:.]{2,64}$/;

export const RETRY_IP_LIMIT = 15;
export const RETRY_IP_WINDOW_MS = 10 * 60 * 1000;
export const RETRY_ORDER_LIMIT = 5;
export const RETRY_ORDER_WINDOW_MS = 5 * 60 * 1000;

export const CHECKOUT_IP_LIMIT = 10;
export const CHECKOUT_IP_WINDOW_MS = 10 * 60 * 1000;
export const PAYMENT_WINDOW_MS = 30 * 60 * 1000;

export const CRON_GRACE_MS = 5 * 60 * 1000;

export const TARGET_SYNC_COUNT = 3;
export const MAX_CANDIDATES_PER_RUN = 8;

export const MAX_EMAIL_LENGTH = 254;
export const MAX_PASSWORD_LENGTH = 72;
export const MAX_PHONE_INPUT_LENGTH = 32;

export const LOGIN_IP_LIMIT = 15;
export const LOGIN_IP_WINDOW_MS = 10 * 60 * 1000;
export const LOGIN_ACCOUNT_LIMIT = 5;
export const LOGIN_ACCOUNT_WINDOW_MS = 5 * 60 * 1000;

export const REGISTER_IP_LIMIT = 5;
export const REGISTER_IP_WINDOW_MS = 15 * 60 * 1000;

export const DUMMY_PASSWORD_HASH =
  "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

export const PROFILE_UPLOAD_LIMIT = 10;
export const PROFILE_UPLOAD_WINDOW_MS = 15 * 60 * 1000;

export const ALLOWED_IMAGE_HOSTS = new Set([
  "utfs.io",
  "uploadthing.com",
  "buinwmypxz.ufs.sh",
  "cdn.shadcnstudio.com",
  "img.youtube.com",
]);

export const ALLOWED_OPPONENT_LOGO_HOSTS = new Set([
  "utfs.io",
  "uploadthing.com",
  "buinwmypxz.ufs.sh",
  "img.sofascore.com",
  "api.sofascore.app",
]);

export const ALLOWED_PROFILE_IMAGE_HOSTS = new Set([
  "utfs.io",
  "uploadthing.com",
  "buinwmypxz.ufs.sh",
  "lh3.googleusercontent.com",
]);

export const ALLOWED_TEAM_AVATAR_HOSTS = new Set([
  "utfs.io",
  "uploadthing.com",
  "buinwmypxz.ufs.sh",
  "img.sofascore.com",
]);

export const MAX_SLUG_BASE_LENGTH = 80;

export const DELETE_BATCH_SIZE = 100;

export const PASSWORD_CHANGE_USER_LIMIT = 5;
export const PASSWORD_CHANGE_USER_WINDOW_MS = 15 * 60 * 1000;
export const PASSWORD_CHANGE_IP_LIMIT = 20;
export const PASSWORD_CHANGE_IP_WINDOW_MS = 60 * 60 * 1000;

export const POSTGRES_INT4_MAX = 2_147_483_647;
export const POSITIVE_INT_STR_RE = /^\d+$/;
export const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
export const INT_STR_RE = /^\d+$/;

export const STANDINGS_SYNC_ADMIN_LIMIT = 5;
export const STANDINGS_SYNC_ADMIN_WINDOW_MS = 60 * 1000;
export const BOOTSTRAP_ADMIN_LIMIT = 3;
export const BOOTSTRAP_ADMIN_WINDOW_MS = 60 * 1000;

export const ROSTER_SYNC_ADMIN_LIMIT = 3;
export const ROSTER_SYNC_ADMIN_WINDOW_MS = 60 * 1000;
export const VALID_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export const WEBHOOK_TX_MAX_RETRIES = 3;

export const SECURITY_HEADERS = {
  ...NO_STORE_HEADERS,
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
};