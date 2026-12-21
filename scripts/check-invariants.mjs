#!/usr/bin/env node
/**
 * Zero-dependency architectural invariant checker for `unblock-memory`.
 * Uses the existing `typescript` compiler API (single `ts.Program` over `tsconfig.build.json`)
 * to keep single-owner abstractions single and fail closed if an owner symbol disappears.
 *
 * Rules:
 *   1. closed-union-policy: No raw `===`, `!==`, `==`, `!=`, `switch`, `.includes()`, or `.has()` on
 *      guarded closed unions (`StewardErrorCode`, `DeepThoughtOutcome["status"]`) outside their owners.
 *   2. single-breaker-owner: No `consecutive*Failures` or `consecutiveInvalid*` identifiers outside `src/steward-pass.ts`.
 *   3. single-control-token-owner: No exact control-token literals (derived from `EXACT_CONTROL_TOKENS`
 *      in `src/synthetic-input.ts`) outside `src/synthetic-input.ts`.
 *   4. display-content-owner: No `openclawDisplayContent` (property, literal, or destructuring) or
 *      `.channel === "analysis"` outside the explicit canonical reader allowlists.
 *   5. snapshot-visitor-wrapper: Inside `#withPreviewSnapshot(...)` callbacks in
 *      `src/ooda-transcript-reader.ts`, call `callVisit(visit, ...)` instead of direct `visit(...)`.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const DISPLAY_OVERRIDE_OWNERS = new Set([
  "src/whisperer-context.ts",
  "src/steward-transcript.ts",
  "src/session-projector.ts",
  "src/events-reader.ts",
  "src/ooda-transcript-reader.ts",
  "src/people-learning-inventory.ts",
]);

const ANALYSIS_CHANNEL_OWNERS = new Set([
  ...DISPLAY_OVERRIDE_OWNERS,
  "src/inside-out-sources.ts",
  "src/query-generator.ts",
  "src/response-episodes.ts",
  "src/my-turn.ts",
]);

const CLOSED_UNION_GUARDS = [
  {
    name: "StewardErrorCode",
    sourceFile: "src/steward-runner.ts",
    typeSymbol: "StewardErrorCode",
    minSubsetSize: 3,
    owners: new Set([
      "src/steward-runner.ts",
      "src/steward-pass.ts",
      "src/steward-people-shadow.ts",
      "src/deep-thought.ts",
    ]),
  },
  {
    name: 'DeepThoughtOutcome["status"]',
    sourceFile: "src/deep-thought.ts",
    typeSymbol: "DeepThoughtOutcome",
    propertyName: "status",
    // Require >= 4 distinct status literals when not alias-matched so unrelated 3-state enums
    // like `"complete" | "failed" | "running"` never false-positive.
    minSubsetSize: 4,
    owners: new Set([
      "src/deep-thought.ts",
      "src/steward-overnight.ts",
    ]),
  },
];

const REQUIRED_OWNER_SYMBOLS = [
  { file: "src/steward-runner.ts", symbol: "STEWARD_ERROR_CODES" },
  { file: "src/steward-pass.ts", symbol: "classifyStewardFailure" },
  { file: "src/steward-pass.ts", symbol: "createStewardBreaker" },
  { file: "src/steward-pass.ts", symbol: "createSystemicInvalidGuard" },
  { file: "src/synthetic-input.ts", symbol: "isExactControlToken" },
  { file: "src/whisperer-context.ts", symbol: "messageText" },
  { file: "src/ooda-transcript-reader.ts", symbol: "callVisit" },
  { file: "src/deep-thought.ts", symbol: "DeepThoughtOutcome" },
];

function normalizeRel(rootDir, fileName) {
  return relative(rootDir, fileName).replace(/\\/gu, "/");
}

function positionOf(sourceFile, node) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: line + 1, column: character + 1 };
}

function stringLiteralMembers(type) {
  const members = new Set();
  const collect = current => {
    if (current.isUnion()) {
      for (const part of current.types) collect(part);
      return;
    }
    if (current.isStringLiteral()) {
      members.add(current.value);
    }
  };
  collect(type);
  return members;
}

/**
 * True when `expr`'s TypeScript type is a closed string-literal union (ignoring undefined/null)
 * whose members are a non-empty subset of `guard.members`, matched by alias name or at least
 * `guard.minSubsetSize` distinct members (avoiding false positives on generic 1-3 word enums).
 */
function isGuardedUnionExpression(checker, expr, guard) {
  if (ts.isStringLiteralLike(expr)) return false;
  const rawType = checker.getTypeAtLocation(expr);
  const nonNullable = checker.getNonNullableType(rawType);
  if (nonNullable.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.String | ts.TypeFlags.Never)) {
    return false;
  }
  const parts = nonNullable.isUnion() ? nonNullable.types : [nonNullable];
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (!part.isStringLiteral() || !guard.members.has(part.value)) return false;
  }
  return nonNullable.aliasSymbol?.name === guard.typeSymbol || parts.length >= guard.minSubsetSize;
}

function isGuardedMemberOperand(checker, expr, guard) {
  if (ts.isStringLiteralLike(expr)) return guard.members.has(expr.text);
  const rawType = checker.getTypeAtLocation(expr);
  const nonNullable = checker.getNonNullableType(rawType);
  return nonNullable.isStringLiteral() && guard.members.has(nonNullable.value);
}

function resolveControlTokens(program, rootDir) {
  const sf = program.getSourceFile(resolve(rootDir, "src/synthetic-input.ts"));
  if (!sf) return null;
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== "EXACT_CONTROL_TOKENS" || !decl.initializer) continue;
      let expr = decl.initializer;
      while (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) {
        expr = expr.expression;
      }
      if (!ts.isArrayLiteralExpression(expr)) continue;
      const tokens = new Set();
      for (const el of expr.elements) {
        if (ts.isStringLiteralLike(el)) tokens.add(el.text);
      }
      if (tokens.size > 0) return tokens;
    }
  }
  return null;
}

function resolveGuardMembers(program, checker, rootDir, guard) {
  const abs = resolve(rootDir, guard.sourceFile);
  const sf = program.getSourceFile(abs);
  if (!sf) return null;
  let declaredType;
  const visit = node => {
    if (declaredType) return;
    if ((ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name.text === guard.typeSymbol) {
      declaredType = checker.getTypeAtLocation(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!declaredType) return null;
  if (guard.propertyName) {
    const prop = declaredType.getProperty(guard.propertyName);
    if (!prop) return null;
    declaredType = checker.getTypeOfSymbolAtLocation(prop, sf);
  }
  const members = stringLiteralMembers(declaredType);
  return members.size > 0 ? members : null;
}

function hasTopLevelSymbol(sf, name) {
  for (const stmt of sf.statements) {
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && stmt.name?.text === name) {
      return true;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) {
          return true;
        }
      }
    }
  }
  return false;
}

function isDisplayOverrideBinding(node) {
  if (ts.isBindingElement(node)) {
    if (node.propertyName) {
      return (ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName)) &&
        node.propertyName.text === "openclawDisplayContent";
    }
    return ts.isIdentifier(node.name) && node.name.text === "openclawDisplayContent";
  }
  if (ts.isPropertyAssignment(node)) {
    return (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === "openclawDisplayContent";
  }
  if (ts.isShorthandPropertyAssignment(node)) {
    return node.name.text === "openclawDisplayContent";
  }
  return false;
}

function isAnalysisChannelComparison(node) {
  if (!ts.isBinaryExpression(node)) return false;
  const op = node.operatorToken.kind;
  if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return false;
  const check = (propSide, litSide) =>
    ts.isPropertyAccessExpression(propSide) &&
    propSide.name.text === "channel" &&
    ts.isStringLiteralLike(litSide) &&
    litSide.text === "analysis";
  return check(node.left, node.right) || check(node.right, node.left);
}

/**
 * Run all invariant checks against `rootDir` (optionally applying in-memory `overrides`:
 * `Record<relPath, string>` for positive-control tests without mutating disk).
 */
export function checkInvariants({ rootDir = DEFAULT_ROOT, overrides = {}, oldProgram } = {}) {
  const configPath = resolve(rootDir, "tsconfig.build.json");
  const configFile = ts.readConfigFile(configPath, p => readFileSync(p, "utf8"));
  if (configFile.error) {
    throw new Error(`Failed to read tsconfig.build.json: ${ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n")}`);
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, rootDir);
  const absOverrides = new Map(Object.entries(overrides).map(([rel, text]) => [resolve(rootDir, rel), text]));

  const rootNames = [...new Set([...parsed.fileNames, ...absOverrides.keys()])];
  const host = ts.createCompilerHost(parsed.options, true);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);
  host.fileExists = fileName => absOverrides.has(resolve(fileName)) || origFileExists(fileName);
  host.readFile = fileName => absOverrides.get(resolve(fileName)) ?? origReadFile(fileName);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const overridden = absOverrides.get(resolve(fileName));
    if (overridden !== undefined) {
      return ts.createSourceFile(fileName, overridden, languageVersion, true);
    }
    return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
  };

  const program = ts.createProgram({ rootNames, options: { ...parsed.options, noEmit: true }, host, oldProgram });
  const checker = program.getTypeChecker();
  const violations = [];

  const report = (rule, rel, sf, node, message) => {
    const pos = sf && node ? positionOf(sf, node) : { line: 1, column: 1 };
    violations.push({ rule, file: rel, line: pos.line, column: pos.column, message });
  };

  // Fail-closed check: every declared owner file & symbol must still exist.
  for (const req of REQUIRED_OWNER_SYMBOLS) {
    const abs = resolve(rootDir, req.file);
    const sf = program.getSourceFile(abs);
    if (!sf || !hasTopLevelSymbol(sf, req.symbol)) {
      report(
        "owner-symbol-missing",
        req.file,
        sf,
        undefined,
        `Expected owner symbol '${req.symbol}' in ${req.file} (update scripts/check-invariants.mjs if intentionally moved)`,
      );
    }
  }

  // Resolve closed union member sets and canonical control tokens from live source owners.
  const exactControlTokens = resolveControlTokens(program, rootDir);
  if (!exactControlTokens) {
    report("owner-symbol-missing", "src/synthetic-input.ts", undefined, undefined, "Could not resolve EXACT_CONTROL_TOKENS array in src/synthetic-input.ts");
  }
  const activeGuards = [];
  for (const guard of CLOSED_UNION_GUARDS) {
    const members = resolveGuardMembers(program, checker, rootDir, guard);
    if (!members) {
      report("owner-symbol-missing", guard.sourceFile, undefined, undefined, `Could not resolve closed union type '${guard.name}' in ${guard.sourceFile}`);
    } else {
      activeGuards.push({ ...guard, members });
    }
  }

  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const rel = normalizeRel(rootDir, sf.fileName);
    if (!rel.startsWith("src/") && rel !== "index.ts") continue;

    const visitAst = (node, insidePreviewSnapshot) => {
      // Rule 1: closed-union-policy (type-aware: ===, !==, ==, !=, switch, .includes, .has)
      if (ts.isBinaryExpression(node) && (
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken
      )) {
        for (const guard of activeGuards) {
          if (guard.owners.has(rel)) continue;
          const leftIsUnion = isGuardedUnionExpression(checker, node.left, guard);
          const rightIsUnion = isGuardedUnionExpression(checker, node.right, guard);
          if ((leftIsUnion && isGuardedMemberOperand(checker, node.right, guard)) ||
              (rightIsUnion && isGuardedMemberOperand(checker, node.left, guard))) {
            report(
              "closed-union-policy",
              rel,
              sf,
              node,
              `Raw comparison on closed union ${guard.name} outside its policy owners; use the shared classifier or an exhaustive Record<${guard.name}, ...> in an owner module`,
            );
          }
        }
      }
      if (ts.isSwitchStatement(node)) {
        for (const guard of activeGuards) {
          if (guard.owners.has(rel)) continue;
          if (isGuardedUnionExpression(checker, node.expression, guard)) {
            report(
              "closed-union-policy",
              rel,
              sf,
              node,
              `Raw switch on closed union ${guard.name} outside its policy owners; use the shared classifier or an exhaustive Record<${guard.name}, ...> in an owner module`,
            );
          }
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === "includes" || node.expression.name.text === "has") &&
          node.arguments.length >= 1) {
        const arg = node.arguments[0];
        for (const guard of activeGuards) {
          if (guard.owners.has(rel)) continue;
          if (isGuardedUnionExpression(checker, arg, guard)) {
            report(
              "closed-union-policy",
              rel,
              sf,
              node,
              `Raw .${node.expression.name.text}() check on closed union ${guard.name} outside its policy owners; use the shared classifier`,
            );
          }
        }
      }

      // Rule 2: single-breaker-owner
      if (rel !== "src/steward-pass.ts" && ts.isIdentifier(node) && /^consecutive(?:\w*Failures|Invalid\w*)$/u.test(node.text)) {
        report(
          "single-breaker-owner",
          rel,
          sf,
          node,
          `Hand-rolled '${node.text}' counter outside src/steward-pass.ts; use createStewardBreaker() or createSystemicInvalidGuard() instead`,
        );
      }

      // Rule 3: single-control-token-owner
      if (exactControlTokens && rel !== "src/synthetic-input.ts" && ts.isStringLiteralLike(node) && exactControlTokens.has(node.text)) {
        report(
          "single-control-token-owner",
          rel,
          sf,
          node,
          `Exact control-token literal "${node.text}" outside src/synthetic-input.ts; import isExactControlToken() instead`,
        );
      }

      // Rule 4a: display-content-owner (`openclawDisplayContent` property, string literal, or destructuring)
      if (!DISPLAY_OVERRIDE_OWNERS.has(rel)) {
        if ((ts.isPropertyAccessExpression(node) && node.name.text === "openclawDisplayContent") ||
            (ts.isStringLiteralLike(node) && node.text === "openclawDisplayContent") ||
            isDisplayOverrideBinding(node)) {
          report(
            "display-content-owner",
            rel,
            sf,
            node,
            `Reference to 'openclawDisplayContent' outside canonical readers; delegate to messageText() or add to DISPLAY_OVERRIDE_OWNERS + hostile-message matrix test`,
          );
        }
      }

      // Rule 4b: display-content-owner (`channel === "analysis"`)
      if (!ANALYSIS_CHANNEL_OWNERS.has(rel) && isAnalysisChannelComparison(node)) {
        report(
          "display-content-owner",
          rel,
          sf,
          node,
          `Check for channel === "analysis" outside canonical readers; delegate to messageText() or register in ANALYSIS_CHANNEL_OWNERS + hostile-message matrix test`,
        );
      }

      // Rule 5: snapshot-visitor-wrapper (OODA preview snapshot rollback safety)
      let nextInsideSnapshot = insidePreviewSnapshot;
      if (rel === "src/ooda-transcript-reader.ts") {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
            ts.isPrivateIdentifier(node.expression.name) && node.expression.name.text === "#withPreviewSnapshot") {
          nextInsideSnapshot = true;
        }
        if (insidePreviewSnapshot && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "visit") {
          report(
            "snapshot-visitor-wrapper",
            rel,
            sf,
            node,
            `Direct visit() call inside #withPreviewSnapshot callback swallows visitor errors as "unreadable"; wrap with callVisit(visit, ...)`,
          );
        }
      }

      ts.forEachChild(node, child => visitAst(child, nextInsideSnapshot));
    };

    visitAst(sf, false);
  }

  return { ok: violations.length === 0, violations, program, checkedFiles: program.getSourceFiles().filter(sf => !sf.isDeclarationFile && (normalizeRel(rootDir, sf.fileName).startsWith("src/") || normalizeRel(rootDir, sf.fileName) === "index.ts")).length };
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  if (!existsSync(resolve(DEFAULT_ROOT, "tsconfig.build.json"))) {
    console.error("check-invariants: tsconfig.build.json not found");
    process.exit(1);
  }
  const startedAt = Date.now();
  const result = checkInvariants();
  const elapsedMs = Date.now() - startedAt;
  if (!result.ok) {
    console.error(`check-invariants: FAILED (${result.violations.length} violation(s) across ${result.checkedFiles} files in ${elapsedMs}ms):`);
    for (const v of result.violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line}:${v.column} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`check-invariants: OK — 5 architectural invariants verified across ${result.checkedFiles} files (${elapsedMs}ms).`);
}
