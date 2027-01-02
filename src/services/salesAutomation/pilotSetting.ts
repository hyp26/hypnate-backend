export function decodePilotSetting(value: unknown): number[] {
  if (!value || typeof value !== "object" || !("sellerIds" in value)) return [];
  const ids = (value as {sellerIds:unknown}).sellerIds;
  if (!Array.isArray(ids) || ids.length > 20 ||
      !ids.every(id => Number.isSafeInteger(id) && id > 0) ||
      new Set(ids).size !== ids.length) return [];
  return ids as number[];
}
