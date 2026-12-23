import { DEFAULTS } from "./defaults.js";
import { openQmdReadOnly } from "./qmd-sqlite.js";
import type { ResolvedSource } from "./sources.js";
import type { ResponseEpisode } from "./response-episodes.js";
import type { ResponseAuditConfig } from "./response-config.js";

const queryTerms = new RegExp(`[\\p{L}\\p{N}_-]{${DEFAULTS.responseAudit.memoryQueryMinTermChars},}`, "gu");
// Matches QMD's FTS5 CJK indexing normalization (space-separated Han/Kana/Hangul runs).
const CJK_RUN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const formatFtsTerm = (term: string) =>
  `"${term.replace(CJK_RUN_PATTERN, run => ` ${Array.from(run).join(" ")} `).trim().replace(/"/g, '""')}"`;

/** Current-index investigation only. No QMD manager startup, re-indexing or historical claims. */
export function responseMemoryCandidates(indexPath: string, sources: readonly ResolvedSource[], episode: ResponseEpisode,
  { memoryCandidateMaxDocChars = DEFAULTS.responseAudit.memoryCandidateMaxDocChars,
    memoryCandidateLimit = DEFAULTS.responseAudit.memoryCandidateLimit }: Pick<ResponseAuditConfig,
      "memoryCandidateMaxDocChars" | "memoryCandidateLimit"> = {}) {
  if (!sources.length) return [];
  const text = [...episode.request, ...episode.feedback].map(m => m.text).join(" ");
  const words = [...new Set(text.toLowerCase().match(queryTerms) ?? [])]
    .filter(w => !["that", "this", "with", "have", "what", "please", "could", "would", "should", "about", "from", "your", "there", "already"].includes(w))
    .slice(0, DEFAULTS.responseAudit.memoryQueryMaxTerms);
  if (!words.length) return [];
  const query = words.map(formatFtsTerm).join(" OR ");
  const db = openQmdReadOnly(indexPath);
  try {
    // Whole short indexed documents only: never call a truncated excerpt complete evidence.
    const rows = db.prepare(`SELECT d.collection,d.path,d.hash,c.doc text
      FROM documents_fts JOIN documents d ON d.id=documents_fts.rowid JOIN content c ON c.hash=d.hash
      WHERE documents_fts MATCH ? AND d.active=1 AND d.collection IN (${sources.map(() => "?").join(",")})
      ${memoryCandidateMaxDocChars ? "AND length(c.doc)<=?" : ""}
      ORDER BY bm25(documents_fts),d.id LIMIT ?`).all<{ collection: string; path: string; hash: string; text: string }>(
      query, ...sources.map(s => s.collection),
      ...(memoryCandidateMaxDocChars ? [memoryCandidateMaxDocChars] : []), memoryCandidateLimit || -1);
    return rows.map(row => ({ path: `qmd://${row.collection}/${row.path}`, text: String(row.text), hash: String(row.hash) }));
  } finally { db.close(); }
}
