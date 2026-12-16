import "server-only";

export const SOFA_FETCH_TIMEOUT_MS = 10_000;

export function getRapidApiKey(): string {
  const apiKey = process.env.RAPIDAPI_KEY?.trim();
  if (!apiKey) {
    throw new Error("RAPIDAPI_KEY is not configured");
  }
  return apiKey;
}