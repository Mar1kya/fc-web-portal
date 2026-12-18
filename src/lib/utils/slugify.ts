import slugify from "slugify";
import { MAX_SLUG_BASE_LENGTH } from "../constants";

const createBaseSlug = (text: string) => {
  return slugify(text, {
    lower: true,
    strict: true,
    trim: true,
    locale: "uk",
  })
    .slice(0, MAX_SLUG_BASE_LENGTH)
    .replace(/-+$/, "");
};

function createUniqueSuffix(): string {
  return `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
}

export function generateSlug(text: string): string {
  const baseSlug = createBaseSlug(text) || "item";
  return `${baseSlug}-${createUniqueSuffix()}`;
}

export function generatePlayerSlug(name: string, number: number): string {
  const baseSlug = createBaseSlug(name) || "player";
  return `${baseSlug}-${number}`;
}

export function generateGallerySlug(
  titleEn?: string | null,
  titleUk?: string | null,
): string {
  let textToSlugify = "gallery";

  if (titleEn && titleEn.trim() !== "") {
    textToSlugify = titleEn;
  } else if (titleUk && titleUk.trim() !== "") {
    textToSlugify = titleUk;
  }

  const finalBase = createBaseSlug(textToSlugify) || "gallery";
  return `${finalBase}-${createUniqueSuffix()}`;
}