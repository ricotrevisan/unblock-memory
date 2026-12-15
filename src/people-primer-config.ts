import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { CorpusConfig } from "./config.js";
import { DEFAULTS } from "./defaults.js";

export const peoplePrimerSchema = Type.Object({
  enabled: Type.Boolean({ default: false }),
  corpora: Type.Array(Type.String({ minLength: 1 }), { default: [] }),
  hitsPerQuestion: Type.Integer({ minimum: 1, default: 30 }),
  minScore: Type.Number({ minimum: 0, maximum: 1, default: 0.35 }),
  minUsefulness: Type.Number({ minimum: 0, maximum: 1, default: 0.8 }),
  maxEvidencePerQuestion: Type.Integer({ minimum: 0, default: 3 }),
  maxUncertainPerQuestion: Type.Optional(Type.Integer({ minimum: 0, default: 2 })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 60000 })),
}, { additionalProperties: false });

export type PeoplePrimerConfig = Static<typeof peoplePrimerSchema> & { timeoutMs: number };

export function resolvePeoplePrimer(value: unknown, corpora: readonly CorpusConfig[], peopleEnabled: boolean): PeoplePrimerConfig {
  let config: Static<typeof peoplePrimerSchema>;
  try {
    const withDefaults: unknown = Value.Default(peoplePrimerSchema, value === undefined ? {} : structuredClone(value));
    if (!Value.Check(peoplePrimerSchema, withDefaults)) throw new Error("Invalid config");
    config = withDefaults;
  }
  catch { throw new Error("Invalid peoplePrimer configuration"); }
  if (config.corpora.some(name => !corpora.some(c => c.name === name && c.kind !== "skills"))) {
    throw new Error("peoplePrimer.corpora must list configured non-skill corpora");
  }
  if (config.enabled && (!peopleEnabled || !config.corpora.length)) {
    throw new Error("peoplePrimer requires people.enabled and explicit approved corpora");
  }
  return { ...config, corpora: [...new Set(config.corpora)], timeoutMs: config.timeoutMs ?? DEFAULTS.people.primerRequestTimeoutMs };
}
