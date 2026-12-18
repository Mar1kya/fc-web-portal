import "server-only";
import sanitizeHtml from "sanitize-html";

const ALLOWED_RICH_TEXT_TAGS = Array.from(
  new Set([
    ...sanitizeHtml.defaults.allowedTags,
    "img",
    "h1",
    "h2",
    "h3",
    "h4",
    "u",
    "s",
    "del",
    "mark",
  ]),
);

const RICH_TEXT_SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: ALLOWED_RICH_TEXT_TAGS,
  allowedAttributes: {
    ...sanitizeHtml.defaults.allowedAttributes,
    a: ["href", "name", "target", "rel"],
    img: ["src", "alt", "width", "height", "title"],
  },
  allowedSchemes: ["https", "mailto"],
  allowedSchemesByTag: {
    img: ["https"],
  },
  allowProtocolRelative: false,
  transformTags: {
    a: (tagName, attribs) => {
      const { target, ...rest } = attribs;
      return {
        tagName,
        attribs: {
          ...rest,
          ...(target === "_blank" ? { target: "_blank" } : {}),
          rel: "noopener noreferrer",
        },
      };
    },
  },
};

export function sanitizeRichText(rawHtml: string): string {
  return sanitizeHtml(rawHtml, RICH_TEXT_SANITIZE_OPTIONS).trim();
}

export function stripHtmlToText(html: string): string {
  return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeRichTextOrNull(
  rawHtml: string | null | undefined,
): string | null {
  if (!rawHtml) return null;
  const clean = sanitizeRichText(rawHtml);
  const hasVisibleContent =
    stripHtmlToText(clean).length > 0 || /<img\b/i.test(clean);
  return hasVisibleContent ? clean : null;
}