/**
 * Starting pack fees by pack grams, used until MBS Settings → Pre-pack is
 * saved (owner, 2026-12-17: "start with the samples"). Dependency-free so
 * the backend (lib/prepack.ts) and the admin bundle read the same values.
 */
export const DEFAULT_FEES_BY_GRAMS: Record<string, number> = { "1": 0.75, "3.5": 1.25, "7": 1.5, "14": 2, "28": 2.5 }
