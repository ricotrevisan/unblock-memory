#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import manifest from "../ooda.plugin.json" with { type: "json" };
import { nonBlank, record } from "./guards.js";
import { resolveOodaConfig, resolveOodaPath } from "./ooda-config.js";
import { oodaCancelMethod, oodaCliFlags, oodaRpcMethods, validateOodaRpcArgs } from "./ooda-rpc-methods.js";
import { setLongTimeout } from "./long-timer.js";
const OFFLINE_CODES = new Set(["ENOENT", "ECONNREFUSED"]);
class Offline extends Error {
}
async function rpc(socket, method, params, signal, detachAfterSend = false) {
    const endpoint = socket && lstatSync(socket, { throwIfNoEntry: false });
    if (!socket || !endpoint)
        throw new Offline("OODA socket is unavailable");
    if (!endpoint.isSocket() || (endpoint.mode & 0o777) !== 0o600 ||
        (process.getuid && endpoint.uid !== process.getuid()))
        throw new Error("OODA socket must be owned by this user and have mode 0600");
    const body = JSON.stringify({ params });
    return new Promise((resolve, reject) => {
        let connected = false;
        const req = request({ socketPath: socket, method: "POST", path: `/v1/plugins/unblock-memory/rpc/${encodeURIComponent(method)}`,
            signal, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, res => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("error", reject);
            res.on("end", () => {
                try {
                    const data = record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
                    if (res.statusCode === 200 && data?.ok === true)
                        resolve(data.result);
                    else
                        reject(new Error(nonBlank(record(data?.error)?.message) ?? `OODA RPC failed (HTTP ${res.statusCode ?? "unknown"})`));
                }
                catch (error) {
                    reject(error);
                }
            });
        });
        req.on("socket", transport => transport.once("connect", () => { connected = true; }));
        req.on("error", error => reject(!connected && OFFLINE_CODES.has(String(record(error)?.code)) ? new Offline(error.message) : error));
        if (detachAfterSend)
            req.once("finish", () => req.socket?.unref());
        req.end(body);
    });
}
function livePid(path) {
    if (!lstatSync(path, { throwIfNoEntry: false }))
        return;
    const raw = readFileSync(path, "utf8").trim();
    let pid;
    try {
        const value = JSON.parse(raw);
        pid = typeof value === "number" ? value : record(value)?.pid;
    }
    catch {
        return;
    }
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
        return;
    try {
        process.kill(pid, 0);
        return pid;
    }
    catch (error) {
        if (record(error)?.code === "EPERM")
            return pid;
    }
}
const cliBooleans = ["help", "version", "json"];
const cliStrings = ["config", "socket", "params", "agent", "timeout-ms"];
const numericFlags = new Set(oodaCliFlags.numbers);
const options = {
    ...Object.fromEntries([...cliBooleans, ...oodaCliFlags.booleans].map(key => [key, { type: "boolean" }])),
    ...Object.fromEntries([...cliStrings, ...oodaCliFlags.numbers, ...oodaCliFlags.strings].map(key => [key, { type: "string" }])),
    help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
};
function help(family) {
    const commands = oodaRpcMethods.filter(method => !family || method === family || method.startsWith(`${family}.`));
    return [
        "Usage: unblock-memory [--config PATH] [--socket PATH] [--agent ID] [--timeout-ms MS] [--json] <command> [options]",
        "", ...(commands.length ? commands : oodaRpcMethods).map(method => `  ${method.replace(".", " ")}`),
        "Use --params with a JSON object, or pass flags such as --run, --limit, --since, or --dry-run.",
        "Offline: diagnostics, steward status, extract report, responses report, emotions report, people status.",
    ].join("\n");
}
// Mirror the agent/API/plugin projection of ooda-core's config loader. This binary
// also runs offline and does not require the daemon or its runner dependencies.
function interpolate(value, env) {
    if (typeof value === "string")
        return value.replace(/\$\{([A-Za-z0-9_]+)\}/gu, (_, key) => process.env[key] ?? env[key] ?? "");
    if (Array.isArray(value))
        return value.map(item => interpolate(item, env));
    const object = record(value);
    return object ? Object.fromEntries(Object.entries(object).map(([key, item]) => [key, interpolate(item, env)])) : value;
}
function readOptional(path) {
    try {
        return readFileSync(path, "utf8");
    }
    catch (error) {
        if (record(error)?.code !== "ENOENT")
            throw error;
    }
}
function loadTarget(explicit) {
    const cwd = process.cwd(), local = resolve(cwd, "ooda.json");
    const path = explicit ?? process.env.OODA_CONFIG;
    if (path !== undefined && !nonBlank(path))
        throw new Error("OODA config path must be non-blank");
    const configPath = path !== undefined ? resolveOodaPath(path, cwd) : existsSync(local) ? local
        : resolveOodaPath("~/.ooda/ooda.json", cwd);
    const authored = path !== undefined ? readFileSync(configPath, "utf8") : readOptional(configPath);
    const config = record(interpolate(JSON.parse(authored ?? "{}"), parseEnv(readOptional(join(dirname(configPath), ".env")) ?? "")));
    if (!config)
        throw new Error("Expected an OODA config object");
    const agent = { id: "ooda", stateDir: "~/.ooda/state", workspace: "~/.ooda/workspace",
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York", ...record(config.agent) };
    const api = { enabled: true, socketPath: "~/.ooda/ooda.sock", ...record(config.api) };
    if ((config.agent !== undefined && !record(config.agent)) || typeof agent.id !== "string" ||
        typeof agent.stateDir !== "string" || typeof agent.workspace !== "string" || typeof agent.timezone !== "string") {
        throw new Error("Invalid OODA config section: agent");
    }
    if ((config.api !== undefined && !record(config.api)) || typeof api.enabled !== "boolean" ||
        (api.socketPath !== null && typeof api.socketPath !== "string"))
        throw new Error("Invalid OODA config section: api");
    return { configPath, agent, api, plugins: config.plugins, found: authored !== undefined };
}
async function main(argv) {
    const { positionals, values } = parseArgs({ args: argv, options, allowPositionals: true, allowNegative: true });
    const { config: explicit, socket: socketOption, agent: agentOption, "timeout-ms": timeoutOption, json, help: showHelp, version, params: rawParams, ...flags } = values;
    if (version) {
        console.log(manifest.version);
        return;
    }
    if (showHelp || !positionals[0]) {
        console.log(help(positionals[0]));
        return;
    }
    const [family, subcommand, ...rest] = positionals;
    const method = oodaRpcMethods.find(name => name === (family === "diagnostics" ? family : `${family}.${subcommand ?? ""}`));
    if (!method || (family === "diagnostics" && subcommand) || rest.length > 1 ||
        (rest.length && !["steward.skill-review", "steward.skill-apply", "steward.skill-revert"].includes(method)))
        throw new Error("Unknown command; see --help");
    const params = rawParams === undefined ? {} : record(JSON.parse(String(rawParams)));
    if (!params)
        throw new Error("--params must be a JSON object");
    if (rest[0])
        params.id = rest[0];
    for (const [key, value] of Object.entries(flags)) {
        if (value === undefined)
            continue;
        const name = key.replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase());
        if (numericFlags.has(key)) {
            const number = Number(value);
            if (value === "" || !Number.isFinite(number))
                throw new Error(`--${key} must be numeric`);
            params[name] = number;
        }
        else
            params[name] = value;
    }
    const { configPath, agent, api, plugins, found } = loadTarget(explicit);
    const base = dirname(configPath);
    const requestedAgent = agentOption ?? params.agent ?? params.agentId;
    if (requestedAgent !== undefined && !nonBlank(requestedAgent))
        throw new Error("--agent must be a non-blank string");
    const agentId = nonBlank(requestedAgent) ?? agent.id;
    delete params.agent;
    if (found || requestedAgent !== undefined)
        params.agentId = agentId;
    if (timeoutOption !== undefined)
        params.timeoutMs = timeoutOption === "" ? NaN : Number(timeoutOption);
    validateOodaRpcArgs(method, params);
    const stateDir = resolveOodaPath(agent.stateDir, base);
    if (socketOption !== undefined && !nonBlank(socketOption))
        throw new Error("--socket must be a non-blank path");
    const socket = !api.enabled ? undefined : socketOption !== undefined ? resolveOodaPath(String(socketOption), process.cwd())
        : api.socketPath ? resolveOodaPath(api.socketPath, base) : undefined;
    const controller = new AbortController();
    const requestId = randomUUID();
    const cancel = (reason) => {
        if (controller.signal.aborted)
            return;
        // Pinned Core does not forward HTTP disconnects to plugin RPC handlers.
        // Send an explicit cancellation, but don't hold the CLI open for its reply.
        if (socket)
            void rpc(socket, oodaCancelMethod, { requestId, agentId: params.agentId }, undefined, true).catch(() => { });
        controller.abort(reason);
    };
    const interrupt = () => cancel(new Error("Interrupted"));
    const timer = typeof params.timeoutMs === "number" && params.timeoutMs > 0
        ? setLongTimeout(() => cancel(new Error(`OODA request timed out after ${params.timeoutMs} ms`)), params.timeoutMs, { unref: true }) : undefined;
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    let result;
    try {
        result = await rpc(socket, method, { ...params, requestId }, controller.signal);
    }
    catch (error) {
        controller.signal.throwIfAborted();
        if (!(error instanceof Offline))
            throw error;
        const { isOfflineMethod, readOodaReport } = await import("./ooda-reports.js");
        controller.signal.throwIfAborted();
        const pid = livePid(join(stateDir, "ooda.lock"));
        if (!isOfflineMethod(method) && !api.enabled)
            throw new Error("OODA API is disabled in the selected config");
        if (!isOfflineMethod(method))
            throw new Error(pid
                ? `OODA daemon PID ${pid} is live but the socket is unavailable; refused ${method}`
                : `${method} requires a running OODA daemon`);
        if (requestedAgent !== undefined && agent.id !== agentId)
            throw new Error(`OODA agent mismatch: expected ${agentId}, local config serves ${agent.id}`);
        const plugin = Array.isArray(plugins) ? plugins.map(record).find(entry => entry?.id === manifest.id) : undefined;
        const settings = resolveOodaConfig({ configPath, agentId, stateDir,
            workspace: resolveOodaPath(agent.workspace, base),
            timezone: agent.timezone,
            pluginConfig: record(plugin?.config) ?? {},
            transcripts: { agentId, dbPath: join(stateDir, "ooda.db"), readerModuleUrl: "", getConversation: () => null },
        });
        result = readOodaReport(method, settings.env, settings.config, params, true);
    }
    finally {
        timer?.clear();
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", interrupt);
    }
    console.log(typeof result === "string" && !json ? result.trimEnd() : JSON.stringify(result ?? null, null, json ? 0 : 2));
    const status = record(result), sync = record(status?.sessionSync);
    if (["unavailable", "failed", "error"].includes(String(status?.status)) ||
        (method === "sync.run" && params.wait !== false &&
            (sync?.status === "failed" || Number(sync?.failed ?? status?.failed ?? 0) > 0)))
        process.exitCode = 1;
}
const invoked = process.argv[1] && lstatSync(resolve(process.argv[1]), { throwIfNoEntry: false });
if (invoked && pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
    await main(process.argv.slice(2)).catch(error => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}
