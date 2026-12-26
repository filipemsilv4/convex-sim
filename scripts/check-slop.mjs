import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_CODE_ROOTS = ["src", "tests", "scripts", "bench"];
const DEFAULT_DOC_FILES = [
  "README.md",
  "COMPATIBILITY.md",
  "DEFAULTS.md",
  "CONTRIBUTING.md",
  "CHANGELOG.md",
  "SECURITY.md",
  "bench/README.md",
  "bench/RESULTS.md",
];
const APACHE_ALLOWED = new Set([
  "src/engine/transactionMetrics.ts",
  "src/engine/validators.ts",
  "src/harness/context.ts",
  "src/harness/fastCtx.ts",
  "src/harness/runtime.ts",
]);
const ALLOWED_WEAKMAPS = new Set([
  "src/engine/validators.ts:compiledValidatorCache",
  "src/engine/validators.ts:compiledStoredValidatorCache",
  "src/engine/validators.ts:parsedSchemaCache",
  "src/harness/context.ts:globalProxySetters",
  "src/harness/context.ts:virtualDateCache",
  "src/harness/runtime.ts:specifiedModuleCache",
  "src/harness/runtime.ts:defaultModuleCache",
  "src/harness/runtime.ts:resolvedValidatorCache",
]);
const BANNED_DASH_RE = /[\u2014\u2013]/;
const APACHE_LICENSE_RE = /Licensed under the Apache License, Version 2\.0/;
const TRIPLE_SLASH_REF_RE = /^\/\/\/\s*<reference\b[^>]*\/>$/;
const TS_EXPECT_ERROR_RE = /^\/\/\s*@ts-expect-error(?:\s|$)/;

function toPosixRel(fullPath) {
  return relative(ROOT, fullPath).split(sep).join("/");
}

function collectFiles(targetPath, codeFiles, docFiles) {
  if (!existsSync(targetPath)) return;
  const st = statSync(targetPath);
  if (st.isDirectory()) {
    for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
      collectFiles(join(targetPath, entry.name), codeFiles, docFiles);
    }
    return;
  }
  const rel = toPosixRel(targetPath);
  if (rel.startsWith("convex/")) return;
  if (/\.(ts|mjs)$/.test(rel)) {
    codeFiles.add(rel);
  } else if (rel.endsWith(".md")) {
    docFiles.add(rel);
  }
}

function checkBannedDashes(rel, text, errors) {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (BANNED_DASH_RE.test(lines[i])) {
      errors.push(`${rel}:${i + 1}: banned em/en-dash character`);
    }
  }
}

function getRootIdentifier(expr) {
  let cur = expr;
  while (
    ts.isPropertyAccessExpression(cur) ||
    ts.isCallExpression(cur) ||
    ts.isTaggedTemplateExpression(cur)
  ) {
    cur = ts.isTaggedTemplateExpression(cur) ? cur.tag : cur.expression;
  }
  return ts.isIdentifier(cur) ? cur.text : null;
}

function isEachOrForCallee(expr) {
  if (
    ts.isPropertyAccessExpression(expr) &&
    (expr.name.text === "each" || expr.name.text === "for")
  ) {
    const root = getRootIdentifier(expr.expression);
    return root === "test" || root === "it";
  }
  return false;
}

function isTestCallExpr(expr) {
  if (ts.isIdentifier(expr) && (expr.text === "test" || expr.text === "it")) {
    return true;
  }
  if (
    ts.isPropertyAccessExpression(expr) &&
    (expr.name.text === "concurrent" || expr.name.text === "sequential") &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === "test" || expr.expression.text === "it")
  ) {
    return true;
  }
  if (ts.isCallExpression(expr) && isEachOrForCallee(expr.expression)) {
    return true;
  }
  if (ts.isTaggedTemplateExpression(expr) && isEachOrForCallee(expr.tag)) {
    return true;
  }
  return false;
}

function unwrapUp(expr) {
  let cur = expr;
  while (
    cur.parent &&
    (ts.isParenthesizedExpression(cur.parent) ||
      ts.isAsExpression(cur.parent) ||
      ts.isSatisfiesExpression(cur.parent) ||
      ts.isNonNullExpression(cur.parent) ||
      ts.isTypeAssertionExpression(cur.parent)) &&
    cur.parent.expression === cur
  ) {
    cur = cur.parent;
  }
  return cur;
}

function isInTypePosition(node) {
  let cur = node;
  while (cur && cur.parent) {
    const parent = cur.parent;
    if (
      ts.isTypeAliasDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeReferenceNode(parent) ||
      ts.isImportTypeNode(parent)
    ) {
      return true;
    }
    if (
      (ts.isAsExpression(parent) ||
        ts.isSatisfiesExpression(parent) ||
        ts.isTypeAssertionExpression(parent)) &&
      parent.type === cur
    ) {
      return true;
    }
    if (ts.isTypeNode(parent)) {
      if (
        ts.isExpressionWithTypeArguments(parent) &&
        parent.expression === cur &&
        parent.parent &&
        ts.isHeritageClause(parent.parent) &&
        parent.parent.token === ts.SyntaxKind.ExtendsKeyword &&
        parent.parent.parent &&
        ts.isClassLike(parent.parent.parent)
      ) {
        return false;
      }
      return true;
    }
    if (ts.isImportClause(parent) && parent.isTypeOnly) {
      return true;
    }
    cur = parent;
  }
  return false;
}

function isInsideTopLevelModuleIife(node) {
  let cur = node.parent;
  let sawIife = false;
  while (cur) {
    if (ts.isSourceFile(cur)) {
      return sawIife;
    }
    if (ts.isClassLike(cur)) {
      return false;
    }
    if (ts.isFunctionLike(cur)) {
      if (
        !ts.isArrowFunction(cur) &&
        !ts.isFunctionExpression(cur)
      ) {
        return false;
      }
      const wrapped = unwrapUp(cur);
      if (
        !wrapped.parent ||
        !ts.isCallExpression(wrapped.parent) ||
        wrapped.parent.expression !== wrapped
      ) {
        return false;
      }
      sawIife = true;
      cur = wrapped.parent.parent;
      continue;
    }
    cur = cur.parent;
  }
  return false;
}

function isAllowedWeakMapReference(rel, node) {
  const newExpr = node.parent;
  if (!newExpr || !ts.isNewExpression(newExpr) || newExpr.expression !== node) {
    return false;
  }
  const initExpr = unwrapUp(newExpr);
  const parent = initExpr.parent;
  if (
    parent &&
    ts.isVariableDeclaration(parent) &&
    parent.initializer === initExpr &&
    ts.isIdentifier(parent.name)
  ) {
    const declList = parent.parent;
    const varStmt =
      declList && ts.isVariableDeclarationList(declList)
        ? declList.parent
        : null;
    if (
      varStmt &&
      ts.isVariableStatement(varStmt) &&
      varStmt.parent &&
      ts.isSourceFile(varStmt.parent)
    ) {
      return ALLOWED_WEAKMAPS.has(`${rel}:${parent.name.text}`);
    }
    return false;
  }
  if (
    parent &&
    ts.isPropertyAssignment(parent) &&
    parent.initializer === initExpr &&
    ts.isIdentifier(parent.name) &&
    ALLOWED_WEAKMAPS.has(`${rel}:${parent.name.text}`)
  ) {
    return isInsideTopLevelModuleIife(parent);
  }
  return false;
}

function isNonReferenceIdentifier(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (
    ts.isPropertyAssignment(parent) &&
    parent.name === node
  ) {
    return true;
  }
  if (
    (ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  return false;
}

function findDirectBareReturns(block, sf) {
  const lines = [];
  const scan = (node) => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression === undefined) {
      lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
      return;
    }
    ts.forEachChild(node, scan);
  };
  ts.forEachChild(block, scan);
  return lines;
}

function checkCodeFile(rel, errors) {
  const fullPath = join(ROOT, rel);
  const text = readFileSync(fullPath, "utf8");
  checkBannedDashes(rel, text, errors);

  const sf = ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS,
  );

  const seenComments = new Set();
  const checkComments = (ranges) => {
    if (!ranges) return;
    for (const r of ranges) {
      const key = `${r.pos}:${r.end}`;
      if (seenComments.has(key)) continue;
      seenComments.add(key);
      const raw = text.slice(r.pos, r.end);
      const trimmed = raw.trim();
      const line = sf.getLineAndCharacterOfPosition(r.pos).line + 1;
      const isApache =
        line === 1 &&
        APACHE_ALLOWED.has(rel) &&
        trimmed.startsWith("/*") &&
        APACHE_LICENSE_RE.test(trimmed);
      const isDirective = TRIPLE_SLASH_REF_RE.test(trimmed) || TS_EXPECT_ERROR_RE.test(trimmed);
      if (!isApache && !isDirective) {
        errors.push(`${rel}:${line}: banned comment (${trimmed.slice(0, 48).replace(/\s+/g, " ")})`);
      }
    }
  };

  const visit = (node) => {
    checkComments(ts.getLeadingCommentRanges(text, node.pos));
    checkComments(ts.getTrailingCommentRanges(text, node.end));

    if (rel.startsWith("src/")) {
      if (
        ts.isIdentifier(node) &&
        node.text === "WeakMap" &&
        !isInTypePosition(node) &&
        !isNonReferenceIdentifier(node) &&
        !isAllowedWeakMapReference(rel, node)
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        errors.push(
          `${rel}:${line}: disallowed WeakMap reference; avoid per-world or per-call WeakMaps`,
        );
      } else if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        node.text === "WeakMap" &&
        !isInTypePosition(node)
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        errors.push(
          `${rel}:${line}: disallowed WeakMap string reference; avoid per-world or per-call WeakMaps`,
        );
      }
    }

    if (
      rel === "src/transactionMetrics.ts" &&
      ts.isExportDeclaration(node) &&
      (!node.exportClause || ts.isNamespaceExport(node.exportClause))
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      errors.push(`${rel}:${line}: wildcard export * forbidden in public subpath`);
    }

    if (
      rel.startsWith("tests/") &&
      ts.isPropertyAccessExpression(node) &&
      (node.name.text === "skip" || node.name.text === "only")
    ) {
      const rootName = getRootIdentifier(node.expression);
      if (rootName === "test" || rootName === "it" || rootName === "describe") {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        errors.push(`${rel}:${line}: forbidden ${rootName}.${node.name.text}`);
      }
    }

    if (rel.startsWith("tests/") && ts.isCallExpression(node)) {
      const expr = node.expression;
      if (isTestCallExpr(expr)) {
        for (const arg of node.arguments) {
          if (ts.isFunctionLike(arg) && arg.body && ts.isBlock(arg.body)) {
            for (const retLine of findDirectBareReturns(arg.body, sf)) {
              errors.push(
                `${rel}:${retLine}: silent bare return inside ${getRootIdentifier(expr)}()`,
              );
            }
          }
        }
      }
    }

    for (const child of node.getChildren(sf)) {
      visit(child);
    }
  };

  visit(sf);
}

function main() {
  const cliTargets = process.argv.slice(2);
  const codeFiles = new Set();
  const docFiles = new Set();

  if (cliTargets.length > 0) {
    for (const target of cliTargets) {
      collectFiles(resolve(ROOT, target), codeFiles, docFiles);
    }
  } else {
    for (const dir of DEFAULT_CODE_ROOTS) {
      collectFiles(join(ROOT, dir), codeFiles, docFiles);
    }
    for (const doc of DEFAULT_DOC_FILES) {
      const fullPath = join(ROOT, doc);
      if (existsSync(fullPath)) {
        docFiles.add(doc);
      }
    }
  }

  const errors = [];
  for (const rel of [...codeFiles].sort()) {
    checkCodeFile(rel, errors);
  }
  for (const rel of [...docFiles].sort()) {
    checkBannedDashes(rel, readFileSync(join(ROOT, rel), "utf8"), errors);
  }

  if (errors.length > 0) {
    console.error(`check-slop failed with ${errors.length} violation(s):\n${errors.join("\n")}`);
    process.exit(1);
  }

  console.log(
    `check-slop: 0 violations across ${codeFiles.size} code file(s) and ${docFiles.size} doc file(s).`,
  );
}

main();
