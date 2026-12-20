/**
 * Shared test helper that explicitly disables every background Steward pass so
 * single-pass isolation tests genuinely fail if their target pass is removed
 * from the scheduler.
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
} as const;

export function disableAllStewards(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...ALL_STEWARDS_OFF, ...overrides };
}
