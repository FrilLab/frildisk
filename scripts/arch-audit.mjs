import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOTS = ["core", "background", "ui", "entrypoints"];
const ALLOW_LARGE = new Set([
  "core/i18n/index.ts", // Localization dictionary (en/ko/ja)
  "core/storage/types.ts", // Cohesive canonical type definitions
  "core/inspection/sqlite-reader.ts", // Cohesive binary format parser
]);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

const files = [];
for (const r of ROOTS) {
  try {
    walk(resolve(r), files);
  } catch {
    // directory may not exist
  }
}

const warnings = [];
const layerViolations = [];
const graph = new Map();

for (const absPath of files) {
  const rel = relative(process.cwd(), absPath).replace(/\\/g, "/");
  const content = readFileSync(absPath, "utf-8");
  const lines = content.split("\n").length;

  if (!ALLOW_LARGE.has(rel)) {
    if (lines > 800) {
      warnings.push(`[OVER-800] ${rel}: ${lines} lines`);
    } else if (lines > 500) {
      warnings.push(`[OVER-500] ${rel}: ${lines} lines`);
    }
  }

  const imports = [];
  const re = /(?:import|export)\s+(?:type\s+)?[\s\S]*?from\s+["']([^"']+)["']/g;
  for (const match of content.matchAll(re)) {
    const spec = match[1];
    if (!spec || !spec.startsWith(".")) continue;
    const base = resolve(dirname(absPath), spec);
    const targetCandidates = [
      `${base}.ts`,
      `${base}.tsx`,
      join(base, "index.ts"),
      join(base, "index.tsx"),
    ];
    let targetRel = null;
    for (const c of targetCandidates) {
      try {
        if (statSync(c).isFile()) {
          targetRel = relative(process.cwd(), c).replace(/\\/g, "/");
          break;
        }
      } catch {
        // continue
      }
    }
    if (targetRel) {
      imports.push(targetRel);
      // Enforce unidirectional layer rules: core/ must never import ui/, background/, or entrypoints/
      if (
        rel.startsWith("core/") &&
        (targetRel.startsWith("ui/") ||
          targetRel.startsWith("background/") ||
          targetRel.startsWith("entrypoints/"))
      ) {
        layerViolations.push(`${rel} -> ${targetRel} (core must not depend on upper layers)`);
      }
      if (
        rel.startsWith("background/") &&
        (targetRel.startsWith("ui/") || targetRel.startsWith("entrypoints/"))
      ) {
        layerViolations.push(`${rel} -> ${targetRel} (background must not depend on UI/entrypoints)`);
      }
    }
  }
  graph.set(rel, imports);
}

// Detect circular dependencies
const cycles = [];
const visited = new Set();
const stack = [];
const onStack = new Set();

function dfs(node) {
  visited.add(node);
  stack.push(node);
  onStack.add(node);
  for (const next of graph.get(node) ?? []) {
    if (!visited.has(next)) {
      dfs(next);
    } else if (onStack.has(next)) {
      const idx = stack.indexOf(next);
      cycles.push([...stack.slice(idx), next].join(" -> "));
    }
  }
  stack.pop();
  onStack.delete(node);
}

for (const node of graph.keys()) {
  if (!visited.has(node)) dfs(node);
}

console.log(`Architecture audit scanned ${files.length} source files.`);
if (warnings.length > 0) {
  console.log("\nFile size review warnings:");
  for (const w of warnings) console.log(`  - ${w}`);
} else {
  console.log("File size review: PASS (no unexempted files > 500 lines)");
}

if (layerViolations.length > 0) {
  console.error("\nCross-layer import violations:");
  for (const v of layerViolations) console.error(`  - ${v}`);
  process.exitCode = 1;
} else {
  console.log("Layer dependency direction: PASS");
}

if (cycles.length > 0) {
  console.error("\nCircular dependencies detected:");
  for (const c of cycles) console.error(`  - ${c}`);
  process.exitCode = 1;
} else {
  console.log("Circular dependency check: PASS");
}
