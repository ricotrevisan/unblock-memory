import type { StewardConfig } from "../../src/steward-config.js";

type StewardLaneKey = Exclude<
  { [K in keyof StewardConfig]-?: NonNullable<StewardConfig[K]> extends { enabled: boolean } ? K : never }[keyof StewardConfig],
  "deepThought"
>;

/**
 * Shared test helper that explicitly disables every background Steward pass so
 * single-pass isolation tests genuinely fail if their target pass is removed
 * from the scheduler. Type-locked against `StewardConfig` so adding a new lane
 * fails typecheck until it is explicitly handled here.
 */
export const ALL_STEWARDS_OFF = {
  enabled: true,
  peopleShadow: { enabled: false },
  captainsLog: { enabled: false },
  outcomeLedger: { enabled: false },
  expectations: { enabled: false },
  crystals: { enabled: false },
  overnight: { enabled: false },
  skills: { enabled: false },
  maintenance: { enabled: false },
} as const satisfies { readonly enabled: true } & Record<StewardLaneKey, { readonly enabled: false }>;

export function disableAllStewards(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...ALL_STEWARDS_OFF, ...overrides };
}

/** Recursively freezes plain objects/arrays so test harnesses automatically verify host config immutability. */
export function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null && !Array.isArray(value)) return value;
  if (!Object.isFrozen(value)) Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}
