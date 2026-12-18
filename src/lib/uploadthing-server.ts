import "server-only";
import { UTApi } from "uploadthing/server";
import { DELETE_BATCH_SIZE } from "./constants";

const UPLOADTHING_HOSTS = new Set([
  "utfs.io",
  "uploadthing.com",
  "buinwmypxz.ufs.sh",
]);


let utapiInstance: UTApi | null = null;

function getUTApi(): UTApi {
  if (!utapiInstance) {
    utapiInstance = new UTApi();
  }
  return utapiInstance;
}

export function extractUploadThingFileKey(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return null;
    if (!UPLOADTHING_HOSTS.has(parsed.hostname)) return null;

    const segments = parsed.pathname.split("/").filter(Boolean);
    let key: string | undefined;

    if (segments[0] === "f" && segments.length >= 2) {
      key = segments[1];
    } else if (segments[0] === "a" && segments.length >= 3) {
      key = segments[2];
    }

    if (!key || key.length > 256) return null;
    return key;
  } catch {
    return null;
  }
}

export async function deleteUploadThingFilesByUrls(
  urls: readonly string[],
): Promise<void> {
  const keys = [
    ...new Set(
      urls
        .map(extractUploadThingFileKey)
        .filter((key): key is string => key !== null),
    ),
  ];

  if (keys.length === 0) return;

  const utapi = getUTApi();

  for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
    const batch = keys.slice(i, i + DELETE_BATCH_SIZE);
    try {
      await utapi.deleteFiles(batch);
    } catch (error) {
      console.error(
        `[uploadthing] Failed to delete ${batch.length} file(s):`,
        error,
      );
    }
  }
}