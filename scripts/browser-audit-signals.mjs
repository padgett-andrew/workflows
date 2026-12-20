/**
 * Signal parsers and classifiers for Playwright browser audits.
 * Zero static third-party dependencies (Node built-ins only).
 */

const THIRD_PARTY_UNLOAD_POLICY_RE = /^Permissions policy violation: unload is not allowed/i;

function parseHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin === "null" ? null : parsed;
  } catch {
    return null;
  }
}

export function parseHttpOrigin(rawUrl) {
  return parseHttpUrl(rawUrl)?.origin ?? null;
}

function isFirstPartyOrigin(candidateOrigin, pageUrl, currentPageUrl) {
  if (!candidateOrigin) return false;
  const targetOrigin = parseHttpOrigin(pageUrl);
  if (targetOrigin && candidateOrigin === targetOrigin) return true;
  const activeOrigin = parseHttpOrigin(currentPageUrl);
  return Boolean(activeOrigin && candidateOrigin === activeOrigin);
}

function readTrimmedString(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim();
}

function parseJsonObject(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isThirdPartyUnloadPermissionsNotice({
  text,
  locationUrl,
  pageUrl,
  currentPageUrl,
}) {
  if (!THIRD_PARTY_UNLOAD_POLICY_RE.test(String(text ?? "").trim())) {
    return false;
  }
  const sourceOrigin = parseHttpOrigin(locationUrl);
  const targetOrigin = parseHttpOrigin(pageUrl);
  if (!sourceOrigin || !targetOrigin || sourceOrigin === targetOrigin) {
    return false;
  }
  const activeOrigin = parseHttpOrigin(currentPageUrl);
  return !activeOrigin || sourceOrigin !== activeOrigin;
}

export function formatThirdPartyUnloadNotice(text, locationUrl, pageUrl, currentPageUrl) {
  if (!isThirdPartyUnloadPermissionsNotice({ text, locationUrl, pageUrl, currentPageUrl })) {
    return null;
  }
  return `Third-party console notice (${parseHttpOrigin(locationUrl)}): ${text}`;
}

export function isTelemetryPathname(pathname) {
  return String(pathname ?? "")
    .replace(/\/+$/, "")
    .endsWith("/api/telemetry");
}

export function formatTelemetryErrorBeacon({
  method,
  requestUrl,
  postData,
  pageUrl,
  currentPageUrl = "",
}) {
  if (String(method ?? "").toUpperCase() !== "POST") {
    return null;
  }
  const parsedUrl = parseHttpUrl(requestUrl);
  if (!parsedUrl) {
    return null;
  }
  if (!isTelemetryPathname(parsedUrl.pathname)) {
    return null;
  }
  if (!isFirstPartyOrigin(parsedUrl.origin, pageUrl, currentPageUrl)) {
    return null;
  }

  const payload = parseJsonObject(postData);
  if (payload?.kind !== "error") {
    return null;
  }

  const source = readTrimmedString(payload.source);
  const name = readTrimmedString(payload.name);
  const message = readTrimmedString(payload.message) || "(no message)";
  const label = [source, name].filter(Boolean).join("/") || "unknown";
  return `Client telemetry error beacon (${label}): ${message}`;
}

export function inspectTelemetryErrorRequest(request, pageUrl, currentPageUrl = "") {
  try {
    const method = typeof request?.method === "function" ? request.method() : "";
    const requestUrl = typeof request?.url === "function" ? request.url() : "";
    const postData = typeof request?.postData === "function" ? request.postData() : null;
    return formatTelemetryErrorBeacon({
      method,
      requestUrl,
      postData,
      pageUrl,
      currentPageUrl,
    });
  } catch {
    return null;
  }
}

export async function enableTelemetryBodyInterception(page) {
  if (typeof page?.route !== "function") return;
  await page.route(
    (candidate) => isTelemetryPathname(candidate?.pathname),
    async (route) => {
      try {
        await route?.continue?.();
      } catch {
        // Ignore pass-through continuation failures when a page/context closes mid-beacon.
      }
    }
  );
}
