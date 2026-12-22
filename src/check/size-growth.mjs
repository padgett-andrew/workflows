import { execFileSync } from "node:child_process";
import { measureFileLines } from "./size-metrics.mjs";

function gitRefExists(cwd, ref) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}

export function resolveBaseRef(cwd, { explicitBaseRef = null, env = process.env } = {}) {
  if (explicitBaseRef) {
    return gitRefExists(cwd, explicitBaseRef)
      ? { ref: explicitBaseRef, invalidExplicitRef: null }
      : { ref: null, invalidExplicitRef: explicitBaseRef };
  }
  const ghBase = typeof env?.GITHUB_BASE_REF === "string" ? env.GITHUB_BASE_REF.trim() : "";
  if (!ghBase) return { ref: null, invalidExplicitRef: null };
  for (const candidate of [`origin/${ghBase}`, ghBase]) {
    if (gitRefExists(cwd, candidate)) return { ref: candidate, invalidExplicitRef: null };
  }
  return { ref: null, invalidExplicitRef: null };
}

export function readFileAtRef(cwd, ref, relPath) {
  try {
    return execFileSync("git", ["show", `${ref}:${relPath}`], {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

export function measureGrowth(cwd, baseRef, rel, currentLines, maxGrowthLines, metricOpts) {
  if (!baseRef || maxGrowthLines === null) return null;
  const prevContent = readFileAtRef(cwd, baseRef, rel);
  if (prevContent === null) return null;
  const baseLines = measureFileLines(prevContent, rel, metricOpts);
  return { baseRef, baseLines, delta: currentLines - baseLines, maxGrowthLines };
}
