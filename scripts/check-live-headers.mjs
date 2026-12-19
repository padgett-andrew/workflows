#!/usr/bin/env node
/**
 * Zero-dependency live HTTP security header & HTML sanity verifier.
 * Used by .github/workflows/browser-verify.yml (via browser-verify-core)
 * to catch missing security headers, CSP regressions, and Cloudflare
 * Workers Static Assets header bypasses against live or preview URLs.
 */
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const VALID_X_FRAME_OPTIONS = new Set(["deny", "sameorigin"]);
const VALID_COOP_VALUES = new Set(["same-origin", "same-origin-allow-popups"]);
const VALID_REFERRER_POLICIES = new Set([
  "no-referrer",
  "no-referrer-when-downgrade",
  "origin",
  "origin-when-cross-origin",
  "same-origin",
  "strict-origin",
  "strict-origin-when-cross-origin",
]);
const HSTS_MAX_AGE_RE = /(?:^|;)\s*max-age\s*=\s*(?:"(\d+)"|(\d+))(?:\s*;|\s*$)/i;

export function parseBooleanFlag(value, defaultValue = false) {
  if (typeof value === "boolean") return value;
  if (value === undefined || value === null || value === "") return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return defaultValue;
}

export function resolveTargetUrls(targetUrl, pathsCsv = "/") {
  const rawTarget = String(targetUrl ?? "").trim();
  if (!rawTarget) throw new Error("TARGET_URL is required");
  let base;
  try {
    base = new URL(rawTarget);
  } catch {
    throw new Error(`Invalid TARGET_URL: "${rawTarget}"`);
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error(`TARGET_URL must use http:// or https:// (got "${base.protocol}")`);
  }

  const rawPaths = Array.isArray(pathsCsv)
    ? pathsCsv.map((p) => String(p).trim()).filter(Boolean)
    : String(pathsCsv ?? "")
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);

  if (rawPaths.length === 0) return [base.href];
  if (rawPaths.length === 1 && rawPaths[0] === "/" && (base.pathname !== "/" || base.search)) {
    return [base.href];
  }

  const resolved = [];
  const seen = new Set();
  for (const segment of rawPaths) {
    const candidate = new URL(segment, base.origin);
    if (candidate.origin !== base.origin) {
      throw new Error(`Refusing cross-origin path "${segment}" for target "${base.origin}"`);
    }
    if (!seen.has(candidate.href)) {
      seen.add(candidate.href);
      resolved.push(candidate.href);
    }
  }
  return resolved;
}

function readHeader(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    return (headers.get(name) ?? "").trim();
  }
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === target && val !== undefined && val !== null) {
      return String(val).trim();
    }
  }
  return "";
}

export function hasFrameAncestorsDirective(cspValue) {
  if (!cspValue) return false;
  return String(cspValue)
    .split(",")
    .some((policy) =>
      policy.split(";").some((directive) => {
        const tokens = directive.trim().split(/\s+/).filter(Boolean);
        return (
          tokens.length >= 2 &&
          tokens[0].toLowerCase() === "frame-ancestors" &&
          !tokens.slice(1).includes("*")
        );
      })
    );
}

function checkClickjackingHeaders(xFrame, csp, errors) {
  const normalizedXFrame = xFrame.toLowerCase();
  const hasValidXFrame = VALID_X_FRAME_OPTIONS.has(normalizedXFrame);
  const hasFrameAncestors = hasFrameAncestorsDirective(csp);

  if (!hasValidXFrame && !hasFrameAncestors) {
    const detail = xFrame
      ? `invalid X-Frame-Options "${xFrame}" and no CSP frame-ancestors`
      : "missing both X-Frame-Options (DENY/SAMEORIGIN) and CSP frame-ancestors";
    errors.push(`Clickjacking protection missing: ${detail}`);
  }
}

function checkOptionalHeaders(headers, options, errors) {
  const csp = readHeader(headers, "content-security-policy");
  if (options.requireCsp !== false && (!csp || !/[a-z-]+\s+\S+/i.test(csp))) {
    errors.push("Missing enforcing Content-Security-Policy header");
  }

  if (options.requireHsts !== false) {
    const hsts = readHeader(headers, "strict-transport-security");
    const firstHsts = hsts.split(",")[0].trim();
    const match = HSTS_MAX_AGE_RE.exec(firstHsts);
    const rawMaxAge = match?.[1] ?? match?.[2];
    const maxAge = rawMaxAge ? Number.parseInt(rawMaxAge, 10) : 0;
    if (!firstHsts || !Number.isFinite(maxAge) || maxAge <= 0) {
      errors.push(
        `Missing or invalid Strict-Transport-Security header (got "${hsts || "<missing>"}")`
      );
    }
  }

  if (options.requireCoop === true) {
    const rawCoop = readHeader(headers, "cross-origin-opener-policy");
    const coop = rawCoop.split(";")[0].trim().toLowerCase();
    if (!VALID_COOP_VALUES.has(coop)) {
      errors.push(
        `Missing or weak Cross-Origin-Opener-Policy header (got "${rawCoop || "<missing>"}")`
      );
    }
  }

  if (options.requirePermissionsPolicy === true && !readHeader(headers, "permissions-policy")) {
    errors.push("Missing Permissions-Policy header");
  }
}

export function validateSecurityHeaders(headers, options = {}) {
  const errors = [];
  const xcto = readHeader(headers, "x-content-type-options").toLowerCase();
  if (xcto !== "nosniff") {
    errors.push(`Expected X-Content-Type-Options: nosniff (got "${xcto || "<missing>"}")`);
  }

  const referrer = readHeader(headers, "referrer-policy").toLowerCase();
  const referrerTokens = referrer
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const effectiveReferrer = referrerTokens[referrerTokens.length - 1] ?? "";
  if (!effectiveReferrer || !VALID_REFERRER_POLICIES.has(effectiveReferrer)) {
    errors.push(`Missing or unsafe Referrer-Policy header (got "${referrer || "<missing>"}")`);
  }

  const xFrame = readHeader(headers, "x-frame-options");
  const csp = readHeader(headers, "content-security-policy");
  checkClickjackingHeaders(xFrame, csp, errors);
  checkOptionalHeaders(headers, options, errors);

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function validateHtmlBody(body, contentType = "") {
  const errors = [];
  const normalizedType = String(contentType ?? "").toLowerCase();
  if (!normalizedType.includes("text/html")) {
    errors.push(`Expected Content-Type containing text/html (got "${contentType || "<missing>"}")`);
  }

  const trimmed = String(body ?? "").trim();
  if (trimmed.length === 0) {
    errors.push("Response HTML body is empty");
  } else if (!/<!doctype\s+html\b|<html\b/i.test(trimmed)) {
    errors.push("Response body does not appear to be a valid HTML document");
  }

  return { ok: errors.length === 0, errors };
}

function isTransientStatus(status) {
  return status === 404 || status === 429 || status >= 500;
}

async function cancelBodyQuietly(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Ignore cancellation errors on already-closed or locked streams.
  }
}

async function fetchWithRetry(url, { fetchImpl, retries, retryDelayMs, timeoutMs }) {
  let lastError = null;
  let lastResponse = null;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    lastResponse = null;
    try {
      const response = await fetchImpl(url, {
        redirect: "follow",
        headers: { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastResponse = response;
      if (response.status === 200 || !isTransientStatus(response.status)) {
        return { response, error: null, attempts: attempt };
      }
      lastError = new Error(`HTTP ${response.status}`);
      await cancelBodyQuietly(response);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    if (attempt < retries && retryDelayMs > 0) await delay(retryDelayMs);
  }

  return { response: lastResponse, error: lastError, attempts: retries };
}

export async function checkLiveTarget({
  targetUrl,
  paths = "/",
  requireCsp = true,
  requireHsts = true,
  requireCoop = false,
  requirePermissionsPolicy = false,
  retries = 4,
  retryDelayMs = 3000,
  timeoutMs = 15000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const urls = resolveTargetUrls(targetUrl, paths);
  const results = [];
  const errors = [];

  for (const url of urls) {
    const { response, error, attempts } = await fetchWithRetry(url, {
      fetchImpl,
      retries,
      retryDelayMs,
      timeoutMs,
    });

    if (!response) {
      const msg = `${url}: fetch failed after ${attempts} attempt(s) (${error?.message ?? "unknown error"})`;
      results.push({ url, status: 0, ok: false, errors: [msg] });
      errors.push(msg);
      continue;
    }

    const urlErrors = [];
    if (response.status !== 200) {
      await cancelBodyQuietly(response);
      urlErrors.push(`Expected HTTP 200 (got HTTP ${response.status})`);
    } else {
      const body = await response.text();
      const bodyCheck = validateHtmlBody(body, readHeader(response.headers, "content-type"));
      const headerCheck = validateSecurityHeaders(response.headers, {
        requireCsp,
        requireHsts,
        requireCoop,
        requirePermissionsPolicy,
      });
      urlErrors.push(...bodyCheck.errors, ...headerCheck.errors);
    }

    results.push({ url, status: response.status, ok: urlErrors.length === 0, errors: urlErrors });
    for (const err of urlErrors) errors.push(`${url}: ${err}`);
  }

  return { ok: errors.length === 0, results, errors };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--url" && argv[i + 1]) {
      opts.targetUrl = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--paths" && argv[i + 1]) {
      opts.paths = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

function parsePositiveEnvInt(raw, fallback) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function runCli() {
  const cli = parseCliArgs(process.argv.slice(2));
  const report = await checkLiveTarget({
    targetUrl: cli.targetUrl ?? process.env.TARGET_URL,
    paths: cli.paths ?? process.env.CHECK_PATHS ?? process.env.AXE_PATHS ?? "/",
    requireCsp: parseBooleanFlag(process.env.REQUIRE_CSP, true),
    requireHsts: parseBooleanFlag(process.env.REQUIRE_HSTS, true),
    requireCoop: parseBooleanFlag(process.env.REQUIRE_COOP, false),
    requirePermissionsPolicy: parseBooleanFlag(process.env.REQUIRE_PERMISSIONS_POLICY, false),
    retries: parsePositiveEnvInt(process.env.CHECK_RETRIES, 4),
    retryDelayMs: parsePositiveEnvInt(process.env.CHECK_RETRY_DELAY_MS, 3000),
    timeoutMs: parsePositiveEnvInt(process.env.CHECK_TIMEOUT_MS, 15000),
  });

  for (const item of report.results) {
    if (item.ok) {
      console.log(`PASS [headers] ${item.url} (HTTP ${item.status})`);
    } else {
      console.error(`FAIL [headers] ${item.url} (HTTP ${item.status})`);
      for (const err of item.errors) {
        console.error(`::error title=Live Header Check Failed::${item.url} — ${err}`);
      }
    }
  }

  if (!report.ok) {
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`::error title=Live Header Check Error::${message}`);
    process.exit(1);
  });
}
