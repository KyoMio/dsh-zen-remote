/**
 * Home-screen chip visibility, keyed by {@link ChipDef.id} (MobileHomeChips.tsx).
 * A missing key means "shown" — new chip ids need no migration step, they
 * just default enabled the first time they exist.
 */
export type ChipPrefs = Record<string, boolean>;
export declare function isChipEnabled(prefs: ChipPrefs, id: string): boolean;
export declare function toggleChip(id: string): void;
export declare function useChipsPrefs(): ChipPrefs;
//# sourceMappingURL=chips-store.d.ts.map