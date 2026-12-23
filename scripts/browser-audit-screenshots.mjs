/**
 * Theme-aware full-page screenshot capture and GitHub Step Summary formatting
 * for Playwright browser audits. Zero third-party dependencies (Node built-ins only).
 */
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const ALLOWED_THEMES = new Set(["light", "dark"]);
const DEFAULT_THEMES = Object.freeze(["light", "dark"]);
const DEFAULT_SETTLE_DELAY_MS = 100;
const MAX_ROUTE_SLUG_LENGTH = 80;

export function parseScreenshotThemes(raw = "light,dark") {
  if (raw === undefined || raw === null) {
    return [...DEFAULT_THEMES];
  }
  const tokens = Array.isArray(raw)
    ? raw
        .map((item) =>
          String(item ?? "")
            .trim()
            .toLowerCase()
        )
        .filter(Boolean)
    : String(raw)
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);

  if (tokens.length === 0) {
    return [...DEFAULT_THEMES];
  }

  const resolved = [];
  const seen = new Set();
  for (const token of tokens) {
    if (!ALLOWED_THEMES.has(token)) {
      throw new Error(`Invalid screenshot theme "${token}" (expected "light" or "dark")`);
    }
    if (!seen.has(token)) {
      seen.add(token);
      resolved.push(token);
    }
  }
  return resolved;
}

function sanitizeSlug(value, fallback) {
  const slug = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || fallback;
}

function extractRouteParts(rawUrl) {
  const input = String(rawUrl ?? "").trim();
  if (!input) return { pathname: "/", search: "" };
  try {
    const parsed = new URL(input);
    return { pathname: parsed.pathname || "/", search: parsed.search || "" };
  } catch {
    const queryIdx = input.indexOf("?");
    if (queryIdx === -1) return { pathname: input, search: "" };
    return { pathname: input.slice(0, queryIdx) || "/", search: input.slice(queryIdx) };
  }
}

export function buildScreenshotFilename(url, viewportName, theme) {
  const { pathname, search } = extractRouteParts(url);
  const pathSlug = sanitizeSlug(pathname, "root");
  const querySlug = search ? sanitizeSlug(search, "") : "";
  const combined = querySlug ? `${pathSlug}-${querySlug}` : pathSlug;
  const routeSlug = combined.slice(0, MAX_ROUTE_SLUG_LENGTH).replace(/-+$/, "") || "root";
  const viewportSlug = sanitizeSlug(viewportName, "viewport");
  const themeSlug = sanitizeSlug(theme, "light");
  return `${routeSlug}--${viewportSlug}--${themeSlug}.png`;
}

function applyDomTheme(nextTheme) {
  try {
    localStorage.setItem("theme", nextTheme);
    localStorage.setItem("pd-theme", nextTheme);
    const customKey = document
      .querySelector?.("script[data-storage-key]")
      ?.getAttribute?.("data-storage-key");
    if (customKey) localStorage.setItem(customKey, nextTheme);
  } catch {
    // Ignore restricted storage contexts (opaque origins / sandboxed frames).
  }
  const root = document.documentElement;
  if (!root) return;
  if (root.dataset) {
    root.dataset.theme = nextTheme;
  } else {
    root.setAttribute?.("data-theme", nextTheme);
  }
  root.setAttribute?.("data-theme-preference", nextTheme);
  root.classList?.toggle("dark", nextTheme === "dark");
  root.classList?.toggle("light", nextTheme === "light");
}

export async function applyPageTheme(
  page,
  theme,
  { settleDelayMs = DEFAULT_SETTLE_DELAY_MS } = {}
) {
  const [normalized] = parseScreenshotThemes(theme);
  if (typeof page?.emulateMedia === "function") {
    await page.emulateMedia({ colorScheme: normalized });
  }
  if (typeof page?.evaluate === "function") {
    await page.evaluate(applyDomTheme, normalized);
  }
  if (settleDelayMs <= 0) return;
  if (typeof page?.waitForTimeout === "function") {
    await page.waitForTimeout(settleDelayMs);
  } else {
    await delay(settleDelayMs);
  }
}

export async function captureThemeScreenshots({
  page,
  url,
  viewport,
  themes = "light,dark",
  screenshotDir,
  settleDelayMs = DEFAULT_SETTLE_DELAY_MS,
}) {
  const resolvedDir = String(screenshotDir ?? "").trim();
  if (!resolvedDir) return [];

  const viewportName = typeof viewport === "string" ? viewport : (viewport?.name ?? "viewport");
  const parsedThemes = parseScreenshotThemes(themes);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const captured = [];
  for (const theme of parsedThemes) {
    await applyPageTheme(page, theme, { settleDelayMs });
    const filename = buildScreenshotFilename(url, viewportName, theme);
    const filePath = path.join(resolvedDir, filename);
    await page.screenshot({ path: filePath, fullPage: true });
    captured.push({ url, viewport: viewportName, theme, filename, filePath });
  }
  return captured;
}

function escapeTableCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

function formatRouteLabel(rawUrl) {
  const { pathname, search } = extractRouteParts(rawUrl);
  return `${pathname}${search}`;
}

function formatAuditStatus(result) {
  if (!result) return "—";
  if (result.ok) return "PASS";
  const count = Array.isArray(result.errors) ? result.errors.length : 0;
  return count > 0 ? `FAIL (${count})` : "FAIL";
}

function collectSummaryThemes(screenshots) {
  const themes = [];
  const seen = new Set();
  for (const shot of screenshots) {
    if (shot?.theme && !seen.has(shot.theme)) {
      seen.add(shot.theme);
      themes.push(shot.theme);
    }
  }
  return themes.length > 0 ? themes : [...DEFAULT_THEMES];
}

function collectSummaryUrls(results, screenshots) {
  const urls = [];
  const seen = new Set();
  for (const entry of [...results, ...screenshots]) {
    if (entry?.url && !seen.has(entry.url)) {
      seen.add(entry.url);
      urls.push(entry.url);
    }
  }
  return urls;
}

function buildSummaryHeaderCells(viewports, themes) {
  const cells = ["Route", "Desktop", "Mobile"];
  for (const viewport of viewports) {
    const label = viewport === "desktop" ? "Desktop" : "Mobile";
    for (const theme of themes) {
      cells.push(`${label} (${theme})`);
    }
  }
  return cells;
}

function buildSummaryRouteRow(url, { viewports, themes, resultMap, shotMap }) {
  const row = [
    `\`${escapeTableCell(formatRouteLabel(url))}\``,
    formatAuditStatus(resultMap.get(`${url}::desktop`)),
    formatAuditStatus(resultMap.get(`${url}::mobile`)),
  ];
  for (const viewport of viewports) {
    for (const theme of themes) {
      const shot = shotMap.get(`${url}::${viewport}::${theme}`);
      row.push(shot ? `\`${escapeTableCell(shot.filename)}\`` : "—");
    }
  }
  return `| ${row.join(" | ")} |`;
}

function formatArtifactNote(artifactName, screenshotCount) {
  const safeArtifact = escapeTableCell(artifactName || "browser-verify-screenshots");
  if (screenshotCount <= 0) {
    return `No screenshots were captured for artifact **\`${safeArtifact}\`**.`;
  }
  const plural = screenshotCount === 1 ? "PNG" : "PNGs";
  return `Download the **\`${safeArtifact}\`** artifact (${screenshotCount} ${plural}) from the workflow run Summary page to inspect full-page captures.`;
}

export function formatScreenshotsSummaryMarkdown({
  targetUrl = "",
  results = [],
  screenshots = [],
  artifactName = "browser-verify-screenshots",
} = {}) {
  const resultMap = new Map(results.map((item) => [`${item.url}::${item.viewport}`, item]));
  const shotMap = new Map(
    screenshots.map((shot) => [`${shot.url}::${shot.viewport}::${shot.theme}`, shot])
  );
  const themes = collectSummaryThemes(screenshots);
  const urls = collectSummaryUrls(results, screenshots);
  const viewports = ["desktop", "mobile"];
  const headerCells = buildSummaryHeaderCells(viewports, themes);

  const lines = ["### Browser Verify Screenshots", ""];
  if (targetUrl) {
    lines.push(`Target: \`${escapeTableCell(targetUrl)}\``, "");
  }

  lines.push(`| ${headerCells.join(" | ")} |`);
  lines.push(`| ${headerCells.map(() => "---").join(" | ")} |`);
  for (const url of urls) {
    lines.push(buildSummaryRouteRow(url, { viewports, themes, resultMap, shotMap }));
  }

  lines.push("", formatArtifactNote(artifactName, screenshots.length));
  return `${lines.join("\n")}\n`;
}

export function writeScreenshotsSummary(summaryFile, markdown) {
  const target = String(summaryFile ?? "").trim();
  if (!target || !markdown) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.appendFileSync(target, `${markdown.trimEnd()}\n\n`, "utf8");
}

export function writeScreenshotsSummaryReport({
  summaryFile,
  targetUrl,
  results,
  screenshots,
  artifactName,
}) {
  if (!String(summaryFile ?? "").trim()) return;
  const markdown = formatScreenshotsSummaryMarkdown({
    targetUrl,
    results,
    screenshots,
    artifactName,
  });
  writeScreenshotsSummary(summaryFile, markdown);
}
