import { DEFAULTS } from "./defaults.js";
import { readTableColumns, readTransaction } from "./memory-database.js";
import { responseOutcome } from "./response-outcome.js";
const WINDOW = DEFAULTS.steward.outcomeMatchWindowMs;
const key = (value) => typeof value === "string" ? value : "";
const clock = (row) => ({ at: Number(row.at), run: key(row.run_id), session: key(row.session_id) });
function append(map, id, value) {
    const group = map.get(id);
    if (group)
        group.push(value);
    else
        map.set(id, [value]);
}
function audit(row) {
    if (!key(row.id) || !key(row.session_id) || !key(row.input_hash) || typeof row.result !== "string")
        return;
    try {
        const result = JSON.parse(row.result);
        const { status, basis } = responseOutcome(result);
        return { ...clock(row), id: String(row.id), inputHash: String(row.input_hash), assessedAt: Number(row.assessed_at),
            status, basis, memoryGap: result.feedback?.memoryGap?.noul >= DEFAULTS.responseAudit.scoreHigh, used: false };
    }
    catch {
        return undefined;
    } // Interrupted/legacy grades cannot establish an outcome.
}
/** One snapshot, including on read-only connections. No prompt, query, grade text or receipt content leaves this reader.
 * Brightness restricts hits and reads by path before looking up the corresponding sessions. */
function collect(db, options, mode, subjects) {
    const { agentId, cohort, sinceMs = 0, nowMs = Date.now(), untilMs = nowMs + 1 } = options;
    const columns = new Map();
    function has(table, ...required) {
        if (!columns.has(table))
            columns.set(table, readTableColumns(db, table));
        return required.every(name => columns.get(table).has(name));
    }
    const recipe = (table) => has(table, "recipe_hash") ? "recipe_hash" : "NULL";
    const hot = mode === "brightness";
    const episodes = [];
    const sessions = new Set(), runs = new Set();
    const hasAudit = cohort && has("response_results", "cohort", "id", "session_id", "input_hash", "episode_at", "assessed_at", "result", "active", "status");
    function loadAudit() {
        if (!hasAudit)
            return;
        const late = mode === "overnight";
        const rows = db.prepare(`SELECT r.id,session_id,input_hash,episode_at at,assessed_at,result
      FROM ${hot ? "json_each(?) filter CROSS JOIN" : ""} response_results r
      WHERE cohort=? AND active=1 AND status='ok' AND episode_at<? AND
      (episode_at>=? ${late ? "OR assessed_at>=?" : ""})
      ${hot ? "AND session_id=filter.value" : "ORDER BY episode_at DESC,r.id"}`)
            .iterate(...hot ? [JSON.stringify([...sessions])] : [], cohort, untilMs, sinceMs, ...late ? [sinceMs] : []);
        for (const row of rows) {
            const episode = audit(row);
            if (episode)
                episodes.push(episode);
        }
    }
    if (!hot)
        loadAudit();
    const from = mode === "overnight" ? episodes.reduce((min, e) => Math.min(min, e.at), sinceMs) - WINDOW : sinceMs;
    const hits = mode !== "skills" && has("recall_hits", "source_path", "query_id", "start_line", "end_line", "disposition") &&
        has("recall_queries", "id", "source", "agent_id", "session_id", "run_id", "created_at_ms");
    const paths = subjects ? [subjects] : [];
    const boundHits = hot && options.sinceMs !== undefined && has("recall_hits", "hit_at_ms");
    const hitRows = hits ? db.prepare(`SELECT q.id,q.created_at_ms at,q.session_id,q.run_id,q.source,${recipe("recall_queries")} recipe,
    h.source_path,h.start_line,h.end_line,h.disposition FROM recall_hits h ${hot ? "CROSS" : ""} JOIN recall_queries q ON q.id=h.query_id
    WHERE q.agent_id=? AND q.created_at_ms>=? AND q.created_at_ms<? AND q.source IN ('whisperer','tool')
    ${hot ? "AND h.source_path IN (SELECT value FROM json_each(?))" : ""}
    ${boundHits ? "AND h.hit_at_ms >= ?" : ""}`).all(agentId, from, untilMs, ...paths, ...boundHits ? [sinceMs - WINDOW] : []) : [];
    for (const hit of hitRows) {
        sessions.add(key(hit.session_id));
        if (hit.run_id)
            runs.add(key(hit.run_id));
    }
    if (hot && hitRows.length)
        loadAudit();
    // Observed turn starts and inferred routing starts form the cutoff even if the next turn has no exposures.
    // A manual tool call or open can supply an otherwise missing clock, but cannot override another turn.
    const clocks = new Map(), weak = new Map();
    const runSessions = new Map();
    const compatible = (c) => !!c.run && !!c.session && runSessions.get(c.run) === c.session;
    const start = from - WINDOW;
    for (const table of ["recall_turns", "skill_routing_events", "recall_queries", "skill_open_events", "recall_reads"]) {
        if (hot && !hitRows.length)
            break;
        const time = table === "recall_reads" ? "read_at_ms" : "created_at_ms";
        const query = table === "recall_queries";
        if (!has(table, "agent_id", "session_id", "run_id", time, ...query ? ["source"] : []))
            continue;
        // Also look outside the finalist sessions for conflicting run bindings. Unary + keeps SQLite from preferring a time range scan to a run or path lookup.
        if (hot && runs.size) {
            for (const row of db.prepare(`SELECT session_id,run_id FROM json_each(?) filter CROSS JOIN ${table} WHERE agent_id=? AND
        run_id=filter.value AND +${time}>=? AND +${time}<? AND nullif(session_id,'') IS NOT NULL
        ${query ? "AND source!='drift_rerun'" : ""}`).iterate(JSON.stringify([...runs]), agentId, start, untilMs)) {
                const run = key(row.run_id), session = key(row.session_id);
                runSessions.set(run, (runSessions.get(run) ?? session) === session ? session : "");
            }
        }
        for (const row of db.prepare(`SELECT session_id,run_id,${time} at${query ? ",source" : ""} FROM ${hot ? "json_each(?) filter CROSS JOIN" : ""} ${table}
      WHERE agent_id=? AND ${time}>=? AND ${time}<? ${query ? "AND source!='drift_rerun'" : ""}
      ${hot ? "AND session_id=filter.value" : ""}`)
            .iterate(...hot ? [JSON.stringify([...sessions])] : [], agentId, start, untilMs)) {
            const c = clock(row);
            if (!c.session)
                continue;
            if (c.run) {
                const prior = runSessions.get(c.run);
                runSessions.set(c.run, prior === undefined || prior === c.session ? c.session : "");
            }
            else if (table !== "recall_turns")
                continue;
            append(table === "recall_turns" || table === "skill_routing_events" || row.source === "whisperer" ? clocks : weak, c.session, c);
        }
    }
    // A later tool-only run can establish a missing turn boundary. A delayed read from a
    // known earlier run must never move that run back ahead of an observed turn.
    for (const [session, group] of weak) {
        const starts = clocks.get(session);
        if (!starts)
            continue;
        const known = new Set(starts.map(c => c.run));
        for (const c of group)
            if (!known.has(c.run))
                starts.push(c);
    }
    for (const group of [...clocks.values(), ...weak.values()])
        group.sort((a, b) => a.at - b.at);
    function binding(session, at) {
        for (const group of [clocks.get(session), weak.get(session)]) {
            if (!group)
                continue;
            let lo = 0, hi = group.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (group[mid].at <= at)
                    lo = mid + 1;
                else
                    hi = mid;
            }
            const last = group[lo - 1];
            if (!last || at - last.at > WINDOW)
                continue;
            if (!compatible(last))
                return "";
            for (let i = lo - 2; i >= 0 && group[i].at === last.at; i--)
                if (group[i].run !== last.run)
                    return "";
            return last.run;
        }
        return "";
    }
    const byRun = new Map();
    for (const e of episodes) {
        e.run = binding(e.session, e.at);
        if (e.run)
            append(byRun, e.run, e);
    }
    function attributed(c) {
        if (!compatible(c) || binding(c.session, c.at) !== c.run)
            return [];
        return (byRun.get(c.run) ?? []).filter(e => e.at >= c.at && e.at <= c.at + WINDOW);
    }
    // A heavily reused file can have thousands of reads. Match in the run first,
    // falling back to the session only for readers without run IDs.
    const reads = new Map();
    const readKey = (path, run, session) => JSON.stringify([path, run, run ? "" : session]);
    if (hitRows.length && has("recall_reads", "source_path", "agent_id", "read_at_ms", "session_id", "run_id", "start_line", "line_count", "status")) {
        for (const row of db.prepare(`SELECT source_path,read_at_ms at,session_id,run_id,start_line,line_count
      FROM ${hot ? "json_each(?) filter CROSS JOIN" : ""} recall_reads
      WHERE ${hot ? "+" : ""}agent_id=? AND status='ok' AND read_at_ms>=? AND read_at_ms<?
      ${hot ? "AND source_path=filter.value" : ""}`).iterate(...paths, agentId, from, untilMs)) {
            append(reads, readKey(String(row.source_path), key(row.run_id), key(row.session_id)), row);
        }
    }
    for (const bucket of reads.values())
        if (bucket.length > 1)
            bucket.sort((a, b) => Number(a.at) - Number(b.at));
    const memory = new Map();
    for (const h of hitRows) {
        const c = clock(h), path = String(h.source_path), id = JSON.stringify([h.id, path]);
        const proactive = h.source === "whisperer";
        const delivered = h.disposition === (proactive ? "emitted" : "returned");
        const matches = (r) => {
            const at = Number(r.at), line = Number(r.start_line ?? 1);
            if (line > Number(h.end_line) ||
                (r.line_count !== null && (Number(r.line_count) <= 0 || line + Number(r.line_count) - 1 < Number(h.start_line))))
                return false;
            if (r.run_id && c.run && r.run_id !== c.run || r.session_id && c.session && r.session_id !== c.session)
                return false;
            if (!(c.run && r.run_id === c.run || c.session && r.session_id === c.session))
                return false;
            if (!c.session)
                return runSessions.get(c.run) !== "";
            return (compatible(c) && binding(c.session, c.at) === c.run && binding(c.session, at) === c.run);
        };
        const hasRead = (run) => {
            const bucket = reads.get(readKey(path, run, c.session));
            if (!bucket)
                return false;
            let lo = 0, hi = bucket.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (Number(bucket[mid].at) < c.at)
                    lo = mid + 1;
                else
                    hi = mid;
            }
            for (; lo < bucket.length && Number(bucket[lo].at) <= c.at + WINDOW; lo++) {
                if (matches(bucket[lo]))
                    return true;
            }
            return false;
        };
        const read = (!!c.run && hasRead(c.run)) || hasRead("");
        if (!delivered && !read)
            continue;
        const item = memory.get(id) ?? { ...c, path, recipe: key(h.recipe) || "default", proactive, delivered, read, episodes: attributed(c) };
        item.read ||= read;
        item.delivered ||= delivered;
        memory.set(id, item);
        for (const e of item.episodes)
            e.used = true;
    }
    const skills = new Map();
    const skillKey = (run, path) => JSON.stringify([run, path]);
    if (!hot && has("skill_routing_events", "id", "agent_id", "run_id", "session_id", "event_key", "created_at_ms", "outcome", "emitted_json", "scores_json")) {
        const fresh = has("skill_routing_events", "fresh_json") ? "fresh_json" : "NULL";
        for (const row of db.prepare(`SELECT s.created_at_ms at,session_id,run_id,event_key,${recipe("skill_routing_events")} recipe,j.value path
      FROM skill_routing_events s JOIN json_each(s.emitted_json) j
      WHERE agent_id=? AND created_at_ms>=? AND created_at_ms<? AND j.type='text' AND j.value!=''
      AND CASE WHEN ${fresh} IS NOT NULL THEN j.value IN (SELECT value FROM json_each(${fresh}))
        ELSE outcome!='active_reused' AND j.value IN (SELECT json_extract(value,'$.path') FROM json_each(scores_json) WHERE type='object') END
      ORDER BY s.created_at_ms,s.id`).iterate(agentId, from, untilMs)) {
            const c = clock(row), path = String(row.path), id = skillKey(c.run, path);
            if (!c.run || skills.has(id) || (c.session && (!compatible(c) || binding(c.session, c.at) !== c.run)))
                continue;
            skills.set(id, { ...c, path, id: "route:" + row.event_key, recipe: key(row.recipe) || "default", fresh: true,
                mature: c.at + WINDOW <= nowMs, opened: false, unprompted: false, incidents: [] });
        }
    }
    if (!hot && has("skill_open_events", "id", "agent_id", "run_id", "session_id", "created_at_ms", "skill_path", "was_whispered", "was_pinned")) {
        for (const row of db.prepare(`SELECT id,created_at_ms at,session_id,run_id,skill_path,was_whispered,was_pinned FROM skill_open_events
      WHERE agent_id=? AND created_at_ms>=? AND created_at_ms<? ORDER BY created_at_ms,id`).iterate(agentId, from, untilMs)) {
            const c = clock(row), path = String(row.skill_path), id = skillKey(c.run, path);
            if (!c.run || (c.session && (!compatible(c) || binding(c.session, c.at) !== c.run)))
                continue;
            const route = skills.get(id);
            if (route?.opened || (route && (c.at < route.at || c.at > route.at + WINDOW ||
                (route.session && c.session && route.session !== c.session))))
                continue;
            const incidents = attributed(c);
            for (const e of incidents)
                e.used = true;
            const unprompted = !route && row.was_whispered === 0 && row.was_pinned === 0;
            skills.set(id, { ...c, id: "open:" + row.id, path, recipe: "default", fresh: false, mature: false,
                ...route, opened: true, unprompted, incidents });
        }
    }
    const people = [];
    if (!hot && mode !== "skills" && has("person_whisper_receipts", "person_id", "run_id", "injected_at")) {
        for (const row of db.prepare(`SELECT run_id,${recipe("person_whisper_receipts")} recipe,round(unixepoch(min(injected_at),'subsec')*1000) at
      FROM person_whisper_receipts WHERE run_id IN (
        SELECT run_id FROM person_whisper_receipts WHERE injected_at>=? AND injected_at<?)
      GROUP BY run_id,person_id HAVING at>=? AND at<?`).iterate(new Date(from).toJSON() ?? "", new Date(untilMs).toJSON() ?? "Z", from, untilMs)) {
            const c = clock(row);
            c.session = runSessions.get(c.run) ?? "";
            const matches = attributed(c);
            for (const e of matches)
                e.used = true;
            people.push({ recipe: key(row.recipe) || "default", episodes: matches });
        }
    }
    return { episodes, memory, skills, people, hits, episodesByRun: byRun };
}
export function boundEpisodes(db, options) {
    return readTransaction(db, () => collect(db, options, "overnight").episodes
        .filter(e => !options.shortfallOnly || e.status === "reported_shortfall"));
}
export function skillRouteSignals(db, options) {
    return readTransaction(db, () => [...collect(db, options, "skills").skills.values()].sort((a, b) => b.at - a.at));
}
const hurt = (episodes) => episodes.some(e => e.status === "reported_shortfall");
const ack = (episodes) => episodes.some(e => e.status === "acknowledged_success");
export function memorySignals(db, options, subjects) {
    const { hits, memory } = readTransaction(db, () => collect(db, options, "brightness", subjects));
    if (!hits)
        return undefined;
    return [...memory.values()].map(({ path, at, read, episodes }) => ({
        path, at, value: hurt(episodes) ? -1.35 : read && ack(episodes) ? 0.95 : read || ack(episodes) ? 0.8 : 0,
    }));
}
function counters() {
    return {
        byVerdict: { helped: 0, ignored: 0, hurt: 0 }, bySubjectKind: { memory_hit: 0, skill: 0, person_whisper: 0 },
        whispers: { proactive: { delivered: 0, read: 0 }, manual: { delivered: 0, read: 0 } },
        skills: { mature: 0, opened: 0 }, audited: new Set(),
    };
}
function metrics({ byVerdict, bySubjectKind, whispers, skills, audited }) {
    const shortfalls = [...audited].filter(e => e.status === "reported_shortfall").length;
    const bound = [...audited].filter(e => e.run).length;
    const audit = { audited: audited.size, shortfalls, bound, auditCoverage: audited.size ? bound / audited.size : null };
    return { totalOutcomes: byVerdict.helped + byVerdict.ignored + byVerdict.hurt, byVerdict, bySubjectKind,
        whisperUsedRate: whispers.proactive.delivered ? whispers.proactive.read / whispers.proactive.delivered : null,
        skillOpenRate: skills.mature ? skills.opened / skills.mature : null,
        shortfallsPer100Turns: audit.audited ? 100 * shortfalls / audit.audited : null,
        signals: { whispers, skills, audit } };
}
export function summarizeOutcomeSignals(db, options) {
    const data = readTransaction(db, () => collect(db, options, "report"));
    const all = counters(), recipes = new Map();
    if (!options.recipeHash)
        all.audited = new Set(data.episodes);
    function count(recipe, kind, episodes, explicit, tally) {
        if (options.recipeHash && options.recipeHash !== recipe)
            return;
        const group = recipes.get(recipe) ?? counters();
        recipes.set(recipe, group);
        for (const c of [group, all]) {
            c.bySubjectKind[kind]++;
            c.byVerdict[hurt(episodes) ? "hurt" : explicit || ack(episodes) ? "helped" : "ignored"]++;
            for (const e of episodes)
                c.audited.add(e);
            tally?.(c);
        }
    }
    for (const m of data.memory.values())
        count(m.recipe, "memory_hit", m.episodes, m.read, c => {
            if (!m.delivered)
                return;
            const bucket = m.proactive ? c.whispers.proactive : c.whispers.manual;
            bucket.delivered++;
            if (m.read)
                bucket.read++;
        });
    for (const s of data.skills.values())
        if (s.fresh && s.mature)
            count(s.recipe, "skill", s.incidents, s.opened, c => {
                // A routed but unopened skill contributes audit coverage without receiving blame.
                if (!s.opened)
                    for (const e of data.episodesByRun.get(s.run) ?? []) {
                        if (e.at >= s.at && e.at <= s.at + WINDOW)
                            c.audited.add(e);
                    }
                c.skills.mature++;
                if (s.opened)
                    c.skills.opened++;
            });
    for (const p of data.people)
        count(p.recipe, "person_whisper", p.episodes, false);
    return { ...metrics(all), byRecipe: Object.fromEntries([...recipes].map(([recipe, c]) => [recipe, metrics(c)])) };
}
