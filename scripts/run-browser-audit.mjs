#!/usr/bin/env node
/**
 * Real-browser Playwright + @axe-core/playwright verifier for live/preview URLs.
 * Runs desktop (1280x800) and mobile (390x844) checks across target paths:
 * - HTTP document sanity (< 400)
 * - Zero uncaught pageerror events, zero fatal console.error logs, and zero client telemetry error beacons
 * - Zero horizontal overflow on 390px mobile (> 1px tolerance)
 * - Zero serious/critical WCAG 2.1 AA axe-core violations
 */
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  captureThemeScreenshots,
  parseScreenshotThemes,
  writeScreenshotsSummaryReport,
} from "./browser-audit-screenshots.mjs";
import {
  enableTelemetryBodyInterception,
  formatTelemetryErrorBeacon,
  formatThirdPartyUnloadNotice,
  inspectTelemetryErrorRequest,
  isThirdPartyUnloadPermissionsNotice,
} from "./browser-audit-signals.mjs";
import { resolveTargetUrls } from "./check-live-headers.mjs";

export {
  enableTelemetryBodyInterception,
  formatTelemetryErrorBeacon,
  isThirdPartyUnloadPermissionsNotice,
};

export const VIEWPORTS = Object.freeze([
  Object.freeze({
    name: "desktop",
    width: 1280,
    height: 800,
    isMobile: false,
    hasTouch: false,
    checkOverflow: false,
  }),
  Object.freeze({
    name: "mobile",
    width: 390,
    height: 844,
    isMobile: true,
    hasTouch: true,
    checkOverflow: true,
  }),
]);

export const WCAG_AA_TAGS = Object.freeze(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
export const BLOCKING_AXE_IMPACTS = new Set(["serious", "critical"]);

export function filterBlockingAxeViolations(violations = []) {
  return violations.filter((v) => BLOCKING_AXE_IMPACTS.has(String(v?.impact ?? "").toLowerCase()));
}

export function formatAxeViolation(violation) {
  const impact = violation?.impact ?? "unknown";
  const id = violation?.id ?? "unknown-rule";
  const help = violation?.help ?? violation?.description ?? "WCAG violation";
  const nodes = Array.isArray(violation?.nodes) ? violation.nodes : [];
  const targets = nodes
    .slice(0, 3)
    .map((node) => (Array.isArray(node?.target) ? node.target.join(" ") : ""))
    .filter(Boolean)
    .join(", ");
  const suffix = targets ? ` [${targets}]` : "";
  return `axe(${impact}) ${id}: ${help} (${nodes.length} node(s))${suffix}`;
}

export function loadPlaywrightDeps(toolsDir = process.env.TOOLS_DIR) {
  const anchor = toolsDir
    ? path.join(path.resolve(toolsDir), "package.json")
    : path.join(process.cwd(), "package.json");
  const requireFromTools = createRequire(anchor);
  const playwright = requireFromTools("playwright");
  const axeMod = requireFromTools("@axe-core/playwright");
  const AxeBuilder = axeMod?.default ?? axeMod?.AxeBuilder ?? axeMod;
  if (!playwright?.chromium || typeof AxeBuilder !== "function") {
    throw new Error("Failed to load playwright chromium and @axe-core/playwright AxeBuilder");
  }
  return { chromium: playwright.chromium, AxeBuilder };
}

function isTransientNavStatus(status) {
  return status === 404 || status === 429 || status >= 500;
}

async function navigateWithRetry(
  page,
  url,
  { navTimeoutMs, navRetries, navRetryDelayMs, onBeforeAttempt }
) {
  let lastError = null;
  let lastResponse = null;

  for (let attempt = 0; attempt <= navRetries; attempt += 1) {
    lastResponse = null;
    onBeforeAttempt?.();
    try {
      const response = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: navTimeoutMs,
      });
      lastResponse = response;
      const status = response?.status?.() ?? 200;
      if (status < 400 || !isTransientNavStatus(status)) {
        return { response, error: null };
      }
      lastError = new Error(`HTTP ${status}`);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    if (attempt < navRetries && navRetryDelayMs > 0) {
      await delay(navRetryDelayMs);
    }
  }

  return { response: lastResponse, error: lastError };
}

async function measureHorizontalOverflow(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const scrollWidth = doc ? doc.scrollWidth : 0;
    const clientWidth = doc ? doc.clientWidth : 0;
    return { scrollWidth, clientWidth, delta: scrollWidth - clientWidth };
  });
}

function attachPageListeners(
  page,
  url,
  { pageErrors, consoleErrors, consoleNotices, telemetryErrors }
) {
  if (typeof page?.on !== "function") return;
  const getCurrentUrl = () => (typeof page.url === "function" ? page.url() : "");

  page.on("pageerror", (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });
  page.on("console", (msg) => {
    if (msg?.type?.() !== "error") return;
    const text = String(msg.text?.() ?? "console.error");
    const notice = formatThirdPartyUnloadNotice(
      text,
      msg.location?.()?.url ?? "",
      url,
      getCurrentUrl()
    );
    if (notice) {
      consoleNotices.push(notice);
    } else {
      consoleErrors.push(text);
    }
  });
  page.on("request", (request) => {
    const telemetryError = inspectTelemetryErrorRequest(request, url, getCurrentUrl());
    if (telemetryError) {
      telemetryErrors.push(telemetryError);
    }
  });
}

export async function auditPageTarget({
  page,
  url,
  viewport,
  AxeBuilder,
  navTimeoutMs = 30000,
  networkIdleTimeoutMs = 8000,
  navRetries = 1,
  navRetryDelayMs = 3000,
}) {
  const pageErrors = [];
  const consoleErrors = [];
  const consoleNotices = [];
  const telemetryErrors = [];
  const errors = [];
  const notices = [];

  attachPageListeners(page, url, { pageErrors, consoleErrors, consoleNotices, telemetryErrors });
  await enableTelemetryBodyInterception(page);

  const { response, error: navError } = await navigateWithRetry(page, url, {
    navTimeoutMs,
    navRetries,
    navRetryDelayMs,
    onBeforeAttempt: () => {
      pageErrors.length = 0;
      consoleErrors.length = 0;
      consoleNotices.length = 0;
      telemetryErrors.length = 0;
    },
  });

  if (navError && !response) {
    errors.push(`Navigation failed: ${navError.message}`);
    return { url, viewport: viewport.name, ok: false, errors, notices };
  }

  const status = response?.status?.() ?? 200;
  if (status >= 400) {
    errors.push(`Document returned HTTP ${status}`);
    return { url, viewport: viewport.name, ok: false, errors, notices };
  }

  if (typeof page.waitForLoadState === "function") {
    await page.waitForLoadState("networkidle", { timeout: networkIdleTimeoutMs }).catch(() => {});
  }

  if (viewport.checkOverflow) {
    const overflow = await measureHorizontalOverflow(page);
    if (overflow.delta > 1) {
      errors.push(
        `Horizontal overflow detected on ${viewport.width}px mobile (scrollWidth=${overflow.scrollWidth}, clientWidth=${overflow.clientWidth}, overflow=${overflow.delta}px)`
      );
    }
  }

  const axeReport = await new AxeBuilder({ page }).withTags([...WCAG_AA_TAGS]).analyze();
  const allViolations = Array.isArray(axeReport?.violations) ? axeReport.violations : [];
  const blockingViolations = filterBlockingAxeViolations(allViolations);
  for (const v of blockingViolations) {
    errors.push(formatAxeViolation(v));
  }
  for (const v of allViolations) {
    if (!BLOCKING_AXE_IMPACTS.has(String(v?.impact ?? "").toLowerCase())) {
      notices.push(formatAxeViolation(v));
    }
  }

  for (const notice of consoleNotices) {
    notices.push(notice);
  }
  for (const msg of pageErrors) {
    errors.push(`Uncaught pageerror: ${msg}`);
  }
  for (const msg of consoleErrors) {
    errors.push(`Console error: ${msg}`);
  }
  for (const msg of telemetryErrors) {
    errors.push(msg);
  }

  return {
    url,
    viewport: viewport.name,
    ok: errors.length === 0,
    errors,
    notices,
  };
}

export async function runBrowserAudit({
  targetUrl,
  axePaths = "/",
  toolsDir = process.env.TOOLS_DIR,
  loadDeps = loadPlaywrightDeps,
  navTimeoutMs = 30000,
  networkIdleTimeoutMs = 8000,
  navRetries = 1,
  navRetryDelayMs = 3000,
  screenshotDir = "",
  screenshotThemes = "light,dark",
  summaryFile = "",
  artifactName = "browser-verify-screenshots",
} = {}) {
  const urls = resolveTargetUrls(targetUrl, axePaths);
  const resolvedScreenshotDir = String(screenshotDir ?? "").trim();
  const parsedThemes = resolvedScreenshotDir ? parseScreenshotThemes(screenshotThemes) : [];
  const { chromium, AxeBuilder } = loadDeps(toolsDir);
  const results = [];
  const errors = [];
  const screenshots = [];

  const browser = await chromium.launch({ headless: true });
  try {
    for (const viewport of VIEWPORTS) {
      for (const url of urls) {
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          isMobile: viewport.isMobile,
          hasTouch: viewport.hasTouch,
        });
        try {
          const page = await context.newPage();
          const result = await auditPageTarget({
            page,
            url,
            viewport,
            AxeBuilder,
            navTimeoutMs,
            networkIdleTimeoutMs,
            navRetries,
            navRetryDelayMs,
          });
          results.push(result);
          for (const err of result.errors) {
            errors.push(`[${viewport.name}] ${url}: ${err}`);
          }
          if (
            resolvedScreenshotDir &&
            !result.errors.some((e) => e.startsWith("Navigation failed:"))
          ) {
            screenshots.push(
              ...(await captureThemeScreenshots({
                page,
                url,
                viewport,
                themes: parsedThemes,
                screenshotDir: resolvedScreenshotDir,
              }))
            );
          }
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }

  if (resolvedScreenshotDir) {
    writeScreenshotsSummaryReport({ summaryFile, targetUrl, results, screenshots, artifactName });
  }

  return { ok: errors.length === 0, results, errors, screenshots };
}

function parsePositiveEnvInt(raw, fallback) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function runCli() {
  const screenshotDir = process.env.SCREENSHOT_DIR ?? "";
  const report = await runBrowserAudit({
    targetUrl: process.env.TARGET_URL,
    axePaths: process.env.AXE_PATHS ?? "/",
    toolsDir: process.env.TOOLS_DIR,
    navTimeoutMs: parsePositiveEnvInt(process.env.NAV_TIMEOUT_MS, 30000),
    networkIdleTimeoutMs: parsePositiveEnvInt(process.env.NETWORK_IDLE_TIMEOUT_MS, 8000),
    screenshotDir,
    screenshotThemes: process.env.SCREENSHOT_THEMES ?? "light,dark",
    summaryFile: process.env.SCREENSHOT_SUMMARY_FILE ?? "",
    artifactName: process.env.ARTIFACT_NAME || "browser-verify-screenshots",
  });

  for (const item of report.results) {
    if (item.ok) {
      console.log(`PASS [browser:${item.viewport}] ${item.url}`);
    } else {
      console.error(`FAIL [browser:${item.viewport}] ${item.url}`);
      for (const err of item.errors) {
        console.error(
          `::error title=Browser Verify Failed (${item.viewport})::${item.url} — ${err}`
        );
      }
    }
    for (const notice of item.notices) {
      console.log(`INFO [browser:${item.viewport}] ${item.url} — ${notice}`);
    }
  }

  if (report.screenshots.length > 0) {
    console.log(`Captured ${report.screenshots.length} screenshot(s) in ${screenshotDir}`);
  }

  if (!report.ok) {
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`::error title=Browser Verify Error::${message}`);
    process.exit(1);
  });
}
