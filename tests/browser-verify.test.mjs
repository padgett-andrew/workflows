import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  applyPageTheme,
  buildScreenshotFilename,
  captureThemeScreenshots,
  formatScreenshotsSummaryMarkdown,
  parseScreenshotThemes,
} from "../scripts/browser-audit-screenshots.mjs";
import {
  checkLiveTarget,
  hasFrameAncestorsDirective,
  parseBooleanFlag,
  resolveTargetUrls,
  validateHtmlBody,
  validateSecurityHeaders,
} from "../scripts/check-live-headers.mjs";
import {
  auditPageTarget,
  filterBlockingAxeViolations,
  formatAxeViolation,
  formatTelemetryErrorBeacon,
  isThirdPartyUnloadPermissionsNotice,
  runBrowserAudit,
  VIEWPORTS,
} from "../scripts/run-browser-audit.mjs";

const execFileAsync = promisify(execFile);

const STRICT_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; object-src 'none'",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "cross-origin-opener-policy": "same-origin",
};

function makeResponse(status, body, headersObj = STRICT_HEADERS) {
  return {
    status,
    headers: new Headers(headersObj),
    async text() {
      return body;
    },
  };
}

function createMockPlaywrightDeps(scenario = {}) {
  const visited = [];
  const emulatedMedia = [];
  const screenshotsTaken = [];

  const chromium = {
    async launch() {
      return {
        async newContext(opts) {
          const listeners = new Map();
          let currentUrl = "about:blank";
          const page = {
            _viewport: opts.viewport,
            _isMobile: opts.isMobile,
            url() {
              return currentUrl;
            },
            on(event, fn) {
              const list = listeners.get(event) ?? [];
              list.push(fn);
              listeners.set(event, list);
            },
            async goto(url) {
              currentUrl = scenario.redirectUrl ?? url;
              visited.push({ url, width: opts.viewport.width, height: opts.viewport.height });
              if (scenario.onGoto) {
                return scenario.onGoto({ url, viewport: opts.viewport, listeners });
              }
              if (scenario.pageErrors) {
                for (const err of scenario.pageErrors) {
                  for (const fn of listeners.get("pageerror") ?? []) fn(err);
                }
              }
              if (scenario.consoleErrors) {
                for (const entry of scenario.consoleErrors) {
                  const text = typeof entry === "string" ? entry : entry.text;
                  const locationUrl = typeof entry === "string" ? "" : (entry.url ?? "");
                  for (const fn of listeners.get("console") ?? []) {
                    fn({
                      type: () => "error",
                      text: () => text,
                      location: () => ({ url: locationUrl, lineNumber: 0, columnNumber: 0 }),
                    });
                  }
                }
              }
              if (scenario.consoleWarnings) {
                for (const text of scenario.consoleWarnings) {
                  for (const fn of listeners.get("console") ?? []) {
                    fn({ type: () => "warning", text: () => text });
                  }
                }
              }
              if (scenario.requests) {
                for (const req of scenario.requests) {
                  for (const fn of listeners.get("request") ?? []) {
                    fn(req);
                  }
                }
              }
              const status = scenario.status ?? 200;
              return { status: () => status };
            },
            async waitForLoadState() {},
            async waitForTimeout() {},
            async emulateMedia(mediaOpts) {
              emulatedMedia.push({
                url: currentUrl,
                viewport: opts.viewport,
                ...mediaOpts,
              });
            },
            async screenshot(shotOpts) {
              screenshotsTaken.push({
                url: currentUrl,
                viewport: opts.viewport,
                ...shotOpts,
              });
              if (shotOpts?.path) {
                fs.writeFileSync(shotOpts.path, Buffer.from("PNG"));
              }
            },
            async evaluate() {
              const mobileWidth = opts.viewport.width;
              const extra = opts.isMobile ? (scenario.mobileOverflowPx ?? 0) : 0;
              return {
                scrollWidth: mobileWidth + extra,
                clientWidth: mobileWidth,
                delta: extra,
              };
            },
          };
          return {
            async newPage() {
              return page;
            },
            async close() {},
          };
        },
        async close() {},
      };
    },
  };

  class MockAxeBuilder {
    constructor({ page }) {
      this.page = page;
      this.tags = [];
    }
    withTags(tags) {
      this.tags = tags;
      return this;
    }
    async analyze() {
      assert.deepEqual(this.tags, ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
      return { violations: scenario.axeViolations ?? [] };
    }
  }

  return { chromium, AxeBuilder: MockAxeBuilder, visited, emulatedMedia, screenshotsTaken };
}

describe("scripts/check-live-headers.mjs", () => {
  it("parses boolean flags and resolves same-origin target URLs safely", () => {
    assert.equal(parseBooleanFlag("true", false), true);
    assert.equal(parseBooleanFlag("FALSE", true), false);
    assert.equal(parseBooleanFlag("", true), true);
    assert.equal(parseBooleanFlag(false, true), false);

    assert.deepEqual(resolveTargetUrls("https://preview.workers.dev", "/,/about,/radar"), [
      "https://preview.workers.dev/",
      "https://preview.workers.dev/about",
      "https://preview.workers.dev/radar",
    ]);
    assert.deepEqual(resolveTargetUrls("https://apadgett.com/projects/decision-lab", "/"), [
      "https://apadgett.com/projects/decision-lab",
    ]);

    assert.throws(() => resolveTargetUrls("", "/"), /TARGET_URL is required/);
    assert.throws(() => resolveTargetUrls("ftp://example.com", "/"), /http:\/\/ or https:\/\//);
    assert.throws(
      () => resolveTargetUrls("https://preview.workers.dev", "https://evil.example/"),
      /cross-origin/
    );
  });

  it("validates baseline and optional security headers including CSP frame-ancestors", () => {
    assert.equal(hasFrameAncestorsDirective("default-src 'self'; frame-ancestors 'none'"), true);
    assert.equal(hasFrameAncestorsDirective("default-src 'self'"), false);

    const strictPass = validateSecurityHeaders(STRICT_HEADERS, {
      requireCsp: true,
      requireHsts: true,
      requireCoop: true,
      requirePermissionsPolicy: true,
    });
    assert.deepEqual(strictPass, { ok: true, errors: [] });

    // Allows CSP frame-ancestors even when X-Frame-Options is omitted, and same-origin-allow-popups COOP
    const cspFrameOnly = validateSecurityHeaders(
      {
        "x-content-type-options": "nosniff",
        "referrer-policy": "same-origin",
        "content-security-policy": "default-src 'self'; frame-ancestors 'self'",
        "strict-transport-security": "max-age=31536000",
        "cross-origin-opener-policy": "same-origin-allow-popups",
      },
      { requireCsp: true, requireHsts: true, requireCoop: true, requirePermissionsPolicy: false }
    );
    assert.equal(cspFrameOnly.ok, true);

    // Catches Cloudflare Static Assets header bypass (missing CSP, HSTS, XCTO, Referrer, clickjacking)
    const bypass = validateSecurityHeaders(
      {
        "content-type": "text/html",
        "content-security-policy-report-only": "default-src 'self'; frame-ancestors 'none'",
      },
      { requireCsp: true, requireHsts: true, requireCoop: true, requirePermissionsPolicy: true }
    );
    assert.equal(bypass.ok, false);
    assert.ok(bypass.errors.some((e) => e.includes("X-Content-Type-Options")));
    assert.ok(bypass.errors.some((e) => e.includes("Referrer-Policy")));
    assert.ok(bypass.errors.some((e) => e.includes("Clickjacking")));
    assert.ok(bypass.errors.some((e) => e.includes("Content-Security-Policy")));
    assert.ok(bypass.errors.some((e) => e.includes("Strict-Transport-Security")));
    assert.ok(bypass.errors.some((e) => e.includes("Cross-Origin-Opener-Policy")));
    assert.ok(bypass.errors.some((e) => e.includes("Permissions-Policy")));

    // Rejects max-age=0 HSTS and unsafe-url Referrer-Policy
    const weak = validateSecurityHeaders(
      {
        "x-content-type-options": "nosniff",
        "referrer-policy": "unsafe-url",
        "x-frame-options": "DENY",
        "strict-transport-security": "max-age=0",
      },
      { requireCsp: false, requireHsts: true }
    );
    assert.equal(weak.ok, false);
    assert.equal(weak.errors.length, 2);

    // Multi-value CSP header joining + wildcard frame-ancestors * rejection
    assert.equal(hasFrameAncestorsDirective("default-src 'self', frame-ancestors 'none'"), true);
    assert.equal(hasFrameAncestorsDirective("default-src 'self';, frame-ancestors 'self'"), true);
    assert.equal(hasFrameAncestorsDirective("default-src 'self'; frame-ancestors *"), false);
    assert.equal(
      hasFrameAncestorsDirective("default-src 'self'; frame-ancestors https://a.example *"),
      false
    );

    // RFC 6797 HSTS quoted max-age, first-header precedence, junk rejection, and COOP structured params
    const quotedAndParams = validateSecurityHeaders(
      {
        "x-content-type-options": "nosniff",
        "referrer-policy": "strict-origin-when-cross-origin",
        "content-security-policy": "default-src 'self', frame-ancestors 'none'",
        "strict-transport-security": 'max-age="31536000"; includeSubDomains, max-age=0',
        "cross-origin-opener-policy": 'same-origin; report-to="coop-endpoint"',
      },
      { requireCsp: true, requireHsts: true, requireCoop: true }
    );
    assert.deepEqual(quotedAndParams, { ok: true, errors: [] });

    for (const badHsts of [
      "max-age=31536000-bad",
      'max-age="31536000',
      "max-age=0, max-age=31536000",
    ]) {
      const res = validateSecurityHeaders(
        {
          "x-content-type-options": "nosniff",
          "referrer-policy": "same-origin",
          "x-frame-options": "DENY",
          "strict-transport-security": badHsts,
        },
        { requireCsp: false, requireHsts: true }
      );
      assert.equal(res.ok, false, `Expected HSTS "${badHsts}" to fail`);
    }

    const badCoopParam = validateSecurityHeaders(
      {
        "x-content-type-options": "nosniff",
        "referrer-policy": "same-origin",
        "x-frame-options": "DENY",
        "cross-origin-opener-policy": 'unsafe-none; report-to="default"',
      },
      { requireCsp: false, requireHsts: false, requireCoop: true }
    );
    assert.equal(badCoopParam.ok, false);
  });

  it("validates HTML body sanity and retries only transient preview propagation errors", async () => {
    assert.equal(
      validateHtmlBody("<!doctype html><html><body>OK</body></html>", "text/html").ok,
      true
    );
    assert.equal(validateHtmlBody("", "text/html").ok, false);
    assert.equal(validateHtmlBody('{"ok":true}', "application/json").ok, false);

    let attempts = 0;
    let cancelledBodies = 0;
    const recovered = await checkLiveTarget({
      targetUrl: "https://pr-42-app.workers.dev",
      paths: "/,/about",
      retries: 3,
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        attempts += 1;
        if (url.endsWith("/") && attempts === 1) {
          return {
            ...makeResponse(503, "warming up", {}),
            body: {
              async cancel() {
                cancelledBodies += 1;
              },
            },
          };
        }
        return makeResponse(200, "<!doctype html><html><body>Hello</body></html>", STRICT_HEADERS);
      },
    });
    assert.equal(recovered.ok, true);
    assert.equal(attempts, 3);
    assert.equal(cancelledBodies, 1);

    // Final network error after an earlier 503 must report the network error (not stale HTTP 503)
    let netAttempts = 0;
    let netCancelled = 0;
    const netAfter503 = await checkLiveTarget({
      targetUrl: "https://pr-42-flaky.workers.dev",
      retries: 2,
      retryDelayMs: 0,
      fetchImpl: async () => {
        netAttempts += 1;
        if (netAttempts === 1) {
          return {
            ...makeResponse(503, "warming up", {}),
            body: {
              async cancel() {
                netCancelled += 1;
              },
            },
          };
        }
        throw new Error("ECONNRESET");
      },
    });
    assert.equal(netAfter503.ok, false);
    assert.equal(netCancelled, 1);
    assert.equal(netAfter503.results[0].status, 0);
    assert.ok(
      netAfter503.errors.some((e) => e.includes("fetch failed after 2 attempt(s) (ECONNRESET)"))
    );

    // Deterministic HTTP 200 missing CSP fails immediately without wasting retries
    let deterministicAttempts = 0;
    const missingCsp = await checkLiveTarget({
      targetUrl: "https://pr-42-weather.workers.dev",
      retries: 4,
      retryDelayMs: 0,
      fetchImpl: async () => {
        deterministicAttempts += 1;
        return makeResponse(200, "<!doctype html><html><body>App</body></html>", {
          "content-type": "text/html",
        });
      },
    });
    assert.equal(missingCsp.ok, false);
    assert.equal(deterministicAttempts, 1);
    assert.ok(missingCsp.errors.some((e) => e.includes("Content-Security-Policy")));
  });

  it("executes check-live-headers.mjs CLI against a local HTTP server (pass and fail)", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/insecure") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<!doctype html><html><body>No headers</body></html>");
        return;
      }
      res.writeHead(200, STRICT_HEADERS);
      res.end("<!doctype html><html><body><h1>Secure</h1></body></html>");
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const scriptPath = path.resolve("scripts/check-live-headers.mjs");

    try {
      const passRun = await execFileAsync(process.execPath, [scriptPath], {
        encoding: "utf8",
        env: {
          ...process.env,
          TARGET_URL: baseUrl,
          AXE_PATHS: "/",
          REQUIRE_CSP: "true",
          REQUIRE_HSTS: "true",
          REQUIRE_COOP: "true",
          REQUIRE_PERMISSIONS_POLICY: "true",
          CHECK_RETRIES: "1",
        },
      });
      assert.match(passRun.stdout, /PASS \[headers\]/);

      await assert.rejects(
        execFileAsync(process.execPath, [scriptPath], {
          encoding: "utf8",
          env: {
            ...process.env,
            TARGET_URL: baseUrl,
            AXE_PATHS: "/insecure",
            REQUIRE_CSP: "true",
            REQUIRE_HSTS: "true",
            CHECK_RETRIES: "1",
          },
        }),
        (err) => {
          assert.equal(err.code, 1);
          assert.match(err.stderr, /::error title=Live Header Check Failed::/);
          return true;
        }
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("scripts/run-browser-audit.mjs", () => {
  it("filters serious/critical WCAG 2.1 AA axe violations and ignores moderate/minor", () => {
    const violations = [
      {
        id: "color-contrast",
        impact: "serious",
        help: "Contrast too low",
        nodes: [{ target: ["main h1"] }],
      },
      {
        id: "landmark-one-main",
        impact: "moderate",
        help: "Add main landmark",
        nodes: [{ target: ["body"] }],
      },
      {
        id: "label",
        impact: "critical",
        help: "Input missing label",
        nodes: [{ target: ["input#q"] }],
      },
    ];
    const blocking = filterBlockingAxeViolations(violations);
    assert.deepEqual(
      blocking.map((v) => v.id),
      ["color-contrast", "label"]
    );
    assert.match(formatAxeViolation(blocking[0]), /axe\(serious\) color-contrast:.*\[main h1\]/);
  });

  it("audits desktop 1280x800 and mobile 390x844 and allows <=1px subpixel tolerance", async () => {
    const mock = createMockPlaywrightDeps({
      mobileOverflowPx: 1,
      consoleWarnings: ["benign warning"],
      axeViolations: [
        { id: "region", impact: "moderate", help: "Region notice", nodes: [{ target: ["div"] }] },
      ],
    });

    const report = await runBrowserAudit({
      targetUrl: "https://pr-7-site.workers.dev",
      axePaths: "/,/projects",
      loadDeps: () => mock,
      navRetries: 0,
    });
    assert.equal(report.ok, true);
    assert.equal(report.results.length, 4);
    assert.deepEqual(
      mock.visited.map((v) => `${v.width}x${v.height}:${v.url}`),
      [
        "1280x800:https://pr-7-site.workers.dev/",
        "1280x800:https://pr-7-site.workers.dev/projects",
        "390x844:https://pr-7-site.workers.dev/",
        "390x844:https://pr-7-site.workers.dev/projects",
      ]
    );
    assert.equal(report.results[0].notices.length, 1);
  });

  it("fails on pageerror, console.error, >1px mobile overflow, serious axe violation, or HTTP 500", async () => {
    const mock = createMockPlaywrightDeps({
      mobileOverflowPx: 14,
      pageErrors: [new Error("ReferenceError: boom is not defined")],
      consoleErrors: ["Hydration mismatch"],
      axeViolations: [
        {
          id: "image-alt",
          impact: "critical",
          help: "Images must have alternate text",
          nodes: [{ target: ["img.hero"] }],
        },
      ],
    });

    const report = await runBrowserAudit({
      targetUrl: "https://pr-8-site.workers.dev",
      loadDeps: () => mock,
      navRetries: 0,
    });
    assert.equal(report.ok, false);
    assert.ok(
      report.errors.some((e) => e.includes("Horizontal overflow detected on 390px mobile"))
    );
    assert.ok(report.errors.some((e) => e.includes("Uncaught pageerror: ReferenceError")));
    assert.ok(report.errors.some((e) => e.includes("Console error: Hydration mismatch")));
    assert.ok(report.errors.some((e) => e.includes("axe(critical) image-alt")));

    const serverErrMock = createMockPlaywrightDeps({ status: 500 });
    const serverErrReport = await runBrowserAudit({
      targetUrl: "https://pr-8-site.workers.dev",
      loadDeps: () => serverErrMock,
      navRetries: 0,
      navRetryDelayMs: 0,
    });
    assert.equal(serverErrReport.ok, false);
    assert.ok(serverErrReport.errors.some((e) => e.includes("Document returned HTTP 500")));
  });

  it("clears retry error buffers and resets stale responses across navigation retries", async () => {
    const attemptByViewport = new Map();
    const recoverMock = createMockPlaywrightDeps({
      onGoto({ viewport, listeners }) {
        const key = `${viewport.width}x${viewport.height}`;
        const n = (attemptByViewport.get(key) ?? 0) + 1;
        attemptByViewport.set(key, n);
        if (n === 1) {
          for (const fn of listeners.get("console") ?? []) {
            fn({
              type: () => "error",
              text: () => "Failed to load resource: the server responded with a status of 503",
            });
          }
          for (const fn of listeners.get("pageerror") ?? []) {
            fn(new Error("Transient 503 error page script"));
          }
          return { status: () => 503 };
        }
        return { status: () => 200 };
      },
    });

    const recovered = await runBrowserAudit({
      targetUrl: "https://pr-9-site.workers.dev",
      loadDeps: () => recoverMock,
      navRetries: 1,
      navRetryDelayMs: 0,
    });
    assert.equal(
      recovered.ok,
      true,
      `Expected clean recovery, got: ${recovered.errors.join("; ")}`
    );

    const timeoutAttemptByViewport = new Map();
    const timeoutAfter503Mock = createMockPlaywrightDeps({
      onGoto({ viewport }) {
        const key = `${viewport.width}x${viewport.height}`;
        const n = (timeoutAttemptByViewport.get(key) ?? 0) + 1;
        timeoutAttemptByViewport.set(key, n);
        if (n === 1) return { status: () => 503 };
        throw new Error("net::ERR_TIMED_OUT");
      },
    });

    const failedReport = await runBrowserAudit({
      targetUrl: "https://pr-9-site.workers.dev",
      loadDeps: () => timeoutAfter503Mock,
      navRetries: 1,
      navRetryDelayMs: 0,
    });
    assert.equal(failedReport.ok, false);
    assert.ok(
      failedReport.errors.every((e) => e.includes("Navigation failed: net::ERR_TIMED_OUT"))
    );
    assert.equal(
      failedReport.errors.some((e) => e.includes("Document returned HTTP 503")),
      false
    );
  });

  it("downgrades ONLY cross-origin Chromium unload Permissions-Policy deprecation logs to non-fatal notices", async () => {
    const unloadText = "Permissions policy violation: unload is not allowed in this document.";
    const target = "https://pr-5-kantorei-web.apadgettski.workers.dev/support";
    const thirdPartyScript = "https://secure.lglforms.com/assets/form_engine/application-abc123.js";

    assert.equal(
      isThirdPartyUnloadPermissionsNotice({
        text: unloadText,
        locationUrl: thirdPartyScript,
        pageUrl: target,
        currentPageUrl: target,
      }),
      true
    );
    assert.equal(
      isThirdPartyUnloadPermissionsNotice({
        text: unloadText,
        locationUrl: "https://pr-5-kantorei-web.apadgettski.workers.dev/_astro/app.js",
        pageUrl: target,
        currentPageUrl: target,
      }),
      false
    );
    assert.equal(
      isThirdPartyUnloadPermissionsNotice({
        text: unloadText,
        locationUrl: "https://www.kantorei.net/_astro/app.js",
        pageUrl: "https://kantorei.net/support",
        currentPageUrl: "https://www.kantorei.net/support",
      }),
      false
    );
    for (const badLocation of ["", "about:blank", "javascript:void(0)", "data:text/javascript,1"]) {
      assert.equal(
        isThirdPartyUnloadPermissionsNotice({
          text: unloadText,
          locationUrl: badLocation,
          pageUrl: target,
          currentPageUrl: target,
        }),
        false,
        `Expected location "${badLocation}" to fail closed`
      );
    }
    assert.equal(
      isThirdPartyUnloadPermissionsNotice({
        text: "Permissions policy violation: payment is not allowed in this document.",
        locationUrl: thirdPartyScript,
        pageUrl: target,
        currentPageUrl: target,
      }),
      false
    );
    assert.equal(
      isThirdPartyUnloadPermissionsNotice({
        text: "Refused to load the script 'https://evil.example/x.js' because it violates the following Content Security Policy directive",
        locationUrl: thirdPartyScript,
        pageUrl: target,
        currentPageUrl: target,
      }),
      false
    );

    const thirdPartyUnloadMock = createMockPlaywrightDeps({
      consoleErrors: [{ text: unloadText, url: thirdPartyScript }],
    });
    const passReport = await runBrowserAudit({
      targetUrl: "https://pr-5-kantorei-web.apadgettski.workers.dev",
      axePaths: "/support",
      loadDeps: () => thirdPartyUnloadMock,
      navRetries: 0,
    });
    assert.equal(passReport.ok, true, `Expected pass, got: ${passReport.errors.join("; ")}`);
    assert.equal(passReport.errors.length, 0);
    assert.equal(passReport.results.length, 2);
    for (const result of passReport.results) {
      assert.ok(
        result.notices.some(
          (n) =>
            n.includes("Third-party console notice (https://secure.lglforms.com)") &&
            n.includes(unloadText)
        )
      );
    }

    const firstPartyUnloadMock = createMockPlaywrightDeps({
      consoleErrors: [
        {
          text: unloadText,
          url: "https://pr-5-kantorei-web.apadgettski.workers.dev/_astro/app.js",
        },
      ],
    });
    const firstPartyFail = await runBrowserAudit({
      targetUrl: "https://pr-5-kantorei-web.apadgettski.workers.dev",
      axePaths: "/support",
      loadDeps: () => firstPartyUnloadMock,
      navRetries: 0,
    });
    assert.equal(firstPartyFail.ok, false);
    assert.ok(firstPartyFail.errors.some((e) => e.includes(`Console error: ${unloadText}`)));

    const cspAndOtherErrorsMock = createMockPlaywrightDeps({
      consoleErrors: [
        {
          text: "Refused to connect to 'https://evil.example/api' because it violates the following Content Security Policy directive",
          url: thirdPartyScript,
        },
        {
          text: "Permissions policy violation: payment is not allowed in this document.",
          url: thirdPartyScript,
        },
        {
          text: unloadText,
          url: "",
        },
      ],
    });
    const strictFail = await runBrowserAudit({
      targetUrl: "https://pr-5-kantorei-web.apadgettski.workers.dev",
      axePaths: "/support",
      loadDeps: () => cspAndOtherErrorsMock,
      navRetries: 0,
    });
    assert.equal(strictFail.ok, false);
    assert.ok(strictFail.errors.some((e) => e.includes("Content Security Policy")));
    assert.ok(strictFail.errors.some((e) => e.includes("payment is not allowed")));
    assert.ok(strictFail.errors.some((e) => e.includes(`Console error: ${unloadText}`)));
  });

  it("fails auditPageTarget on same-origin POST /api/telemetry error beacons and ignores vitals, cross-origin, and non-JSON bodies", async () => {
    const makeMockRequest = ({ method = "POST", url, body }) => ({
      method: () => method,
      url: () => url,
      postData: () => (typeof body === "function" ? body() : body),
    });

    const createDirectPage = ({ requests = [], currentUrl, onGoto } = {}) => {
      const listeners = new Map();
      let activeUrl = "about:blank";
      return {
        url: () => activeUrl,
        on(event, fn) {
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
        },
        async goto(url) {
          activeUrl = currentUrl ?? url;
          if (onGoto) {
            return onGoto({ url, listeners });
          }
          for (const req of requests) {
            for (const fn of listeners.get("request") ?? []) {
              fn(req);
            }
          }
          return { status: () => 200 };
        },
        async waitForLoadState() {},
      };
    };

    class PassAxeBuilder {
      withTags() {
        return this;
      }
      async analyze() {
        return { violations: [] };
      }
    }

    const baseUrl = "https://finance-demo.apadgett.com/";
    const desktopViewport = VIEWPORTS[0];

    // 1. Same-origin POST /api/telemetry with kind === "error" fails auditPageTarget
    const errorBeaconPage = createDirectPage({
      requests: [
        makeMockRequest({
          url: "https://finance-demo.apadgett.com/api/telemetry",
          body: JSON.stringify({
            kind: "error",
            name: "Error",
            source: "RootErrorFallback",
            message: "Hydration mismatch on root tree",
          }),
        }),
      ],
    });
    const errorBeaconResult = await auditPageTarget({
      page: errorBeaconPage,
      url: baseUrl,
      viewport: desktopViewport,
      AxeBuilder: PassAxeBuilder,
      navRetries: 0,
    });
    assert.equal(errorBeaconResult.ok, false);
    assert.deepEqual(errorBeaconResult.errors, [
      "Client telemetry error beacon (RootErrorFallback/Error): Hydration mismatch on root tree",
    ]);

    // 2. Same-origin POST /api/telemetry with kind === "vital" does NOT fail
    const vitalBeaconPage = createDirectPage({
      requests: [
        makeMockRequest({
          url: "https://finance-demo.apadgett.com/api/telemetry",
          body: JSON.stringify({ kind: "vital", name: "LCP", value: 250 }),
        }),
      ],
    });
    const vitalBeaconResult = await auditPageTarget({
      page: vitalBeaconPage,
      url: baseUrl,
      viewport: desktopViewport,
      AxeBuilder: PassAxeBuilder,
      navRetries: 0,
    });
    assert.equal(vitalBeaconResult.ok, true);
    assert.deepEqual(vitalBeaconResult.errors, []);

    // 3. Cross-origin telemetry POSTs, non-JSON bodies, GETs, non-telemetry endpoints, and throwing postData do not crash or fail
    const noisyPage = createDirectPage({
      requests: [
        makeMockRequest({
          url: "https://third-party.example/api/telemetry",
          body: JSON.stringify({
            kind: "error",
            name: "Error",
            source: "ThirdPartyWidget",
            message: "Ignore cross-origin error",
          }),
        }),
        makeMockRequest({
          url: "https://finance-demo.apadgett.com/api/telemetry",
          body: "not valid json {{{",
        }),
        makeMockRequest({
          url: "https://finance-demo.apadgett.com/api/telemetry",
          body: null,
        }),
        makeMockRequest({
          url: "https://finance-demo.apadgett.com/api/telemetry",
          body: JSON.stringify(["not", "an", "object"]),
        }),
        makeMockRequest({
          url: "https://finance-demo.apadgett.com/api/telemetry",
          body: () => {
            throw new Error("Binary postData unreadable");
          },
        }),
        makeMockRequest({
          method: "GET",
          url: "https://finance-demo.apadgett.com/api/telemetry",
          body: JSON.stringify({ kind: "error", name: "Error", message: "GET ignored" }),
        }),
        makeMockRequest({
          url: "https://finance-demo.apadgett.com/api/telemetry-debug",
          body: JSON.stringify({ kind: "error", name: "Error", message: "Wrong path" }),
        }),
        makeMockRequest({
          url: "https://finance-demo.apadgett.com/api/other",
          body: JSON.stringify({ kind: "error", name: "Error", message: "Other API" }),
        }),
        null,
      ],
    });
    const noisyResult = await auditPageTarget({
      page: noisyPage,
      url: baseUrl,
      viewport: desktopViewport,
      AxeBuilder: PassAxeBuilder,
      navRetries: 0,
    });
    assert.equal(noisyResult.ok, true, `Expected pass, got: ${noisyResult.errors.join("; ")}`);
    assert.deepEqual(noisyResult.errors, []);

    // 4. Redirected first-party origin and subpath/query telemetry beacons are caught, and fallback labels stay readable
    assert.equal(
      formatTelemetryErrorBeacon({
        method: "post",
        requestUrl: "https://www.finance.apadgett.com/sub/api/telemetry?v=1",
        postData: JSON.stringify({ kind: "error", message: "Fallback label check" }),
        pageUrl: "https://finance.apadgett.com/",
        currentPageUrl: "https://www.finance.apadgett.com/login",
      }),
      "Client telemetry error beacon (unknown): Fallback label check"
    );
    assert.equal(
      formatTelemetryErrorBeacon({
        method: "POST",
        requestUrl: "https://finance.apadgett.com/api/telemetry/",
        postData: JSON.stringify({ kind: "error", source: "RouteErrorCard" }),
        pageUrl: "https://finance.apadgett.com/",
      }),
      "Client telemetry error beacon (RouteErrorCard): (no message)"
    );

    // 5. Retries reset collected telemetryErrors inside onBeforeAttempt alongside pageErrors/consoleErrors
    let attempt = 0;
    const retryPage = createDirectPage({
      onGoto({ listeners }) {
        attempt += 1;
        if (attempt === 1) {
          for (const fn of listeners.get("request") ?? []) {
            fn(
              makeMockRequest({
                url: "https://finance-demo.apadgett.com/api/telemetry",
                body: JSON.stringify({
                  kind: "error",
                  name: "Error",
                  source: "RootErrorFallback",
                  message: "Transient 503 boot error",
                }),
              })
            );
          }
          return { status: () => 503 };
        }
        return { status: () => 200 };
      },
    });
    const retryResult = await auditPageTarget({
      page: retryPage,
      url: baseUrl,
      viewport: desktopViewport,
      AxeBuilder: PassAxeBuilder,
      navRetries: 1,
      navRetryDelayMs: 0,
    });
    assert.equal(
      retryResult.ok,
      true,
      `Expected clean retry, got: ${retryResult.errors.join("; ")}`
    );
    assert.equal(attempt, 2);

    // 6. Minimal mocked page objects without page.on or page.url remain backward compatible
    const minimalPage = {
      async goto() {
        return { status: () => 200 };
      },
    };
    const minimalResult = await auditPageTarget({
      page: minimalPage,
      url: baseUrl,
      viewport: desktopViewport,
      AxeBuilder: PassAxeBuilder,
      navRetries: 0,
    });
    assert.equal(minimalResult.ok, true);
    assert.deepEqual(minimalResult.errors, []);

    // 7. End-to-end runBrowserAudit surfaces telemetry error beacons per viewport
    const beaconAuditMock = createMockPlaywrightDeps({
      requests: [
        makeMockRequest({
          url: "https://pr-12-site.workers.dev/api/telemetry",
          body: JSON.stringify({
            kind: "error",
            name: "TypeError",
            source: "RouteErrorCard",
            message: "Cannot read properties of undefined",
          }),
        }),
      ],
    });
    const beaconReport = await runBrowserAudit({
      targetUrl: "https://pr-12-site.workers.dev",
      loadDeps: () => beaconAuditMock,
      navRetries: 0,
    });
    assert.equal(beaconReport.ok, false);
    assert.ok(
      beaconReport.errors.some((e) =>
        e.includes(
          "Client telemetry error beacon (RouteErrorCard/TypeError): Cannot read properties of undefined"
        )
      )
    );
  });

  it("registers a guarded pass-through page.route for /api/telemetry before navigation and ignores route.continue() rejections", async () => {
    const events = [];
    const registeredRoutes = [];
    const page = {
      url: () => "https://finance-demo.apadgett.com/",
      on() {},
      async route(matcher, handler) {
        events.push("route");
        registeredRoutes.push({ matcher, handler });
      },
      async goto() {
        events.push("goto");
        return { status: () => 200 };
      },
      async waitForLoadState() {},
    };

    class PassAxeBuilder {
      withTags() {
        return this;
      }
      async analyze() {
        return { violations: [] };
      }
    }

    const result = await auditPageTarget({
      page,
      url: "https://finance-demo.apadgett.com/",
      viewport: VIEWPORTS[0],
      AxeBuilder: PassAxeBuilder,
      navRetries: 0,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(events, ["route", "goto"]);
    assert.equal(registeredRoutes.length, 1);

    const { matcher, handler } = registeredRoutes[0];
    assert.equal(matcher(new URL("https://finance-demo.apadgett.com/api/telemetry")), true);
    assert.equal(matcher(new URL("https://finance-demo.apadgett.com/api/telemetry/")), true);
    assert.equal(matcher(new URL("https://finance-demo.apadgett.com/sub/api/telemetry?v=1")), true);
    assert.equal(matcher(new URL("https://finance-demo.apadgett.com/api/telemetry-debug")), false);
    assert.equal(matcher(new URL("https://finance-demo.apadgett.com/api/health")), false);
    assert.equal(matcher(null), false);

    let continueCalls = 0;
    await handler({
      async continue() {
        continueCalls += 1;
      },
    });
    assert.equal(continueCalls, 1);

    // Must swallow async rejections and sync throws when page/context closes mid-beacon
    await assert.doesNotReject(() =>
      handler({
        continue: () =>
          Promise.reject(new Error("Target page, context or browser has been closed")),
      })
    );
    await assert.doesNotReject(() =>
      handler({
        continue() {
          throw new Error("Route already handled");
        },
      })
    );
  });
});

describe("scripts/browser-audit-screenshots.mjs", () => {
  it("parses comma-separated themes, deduplicates, defaults blank input, and rejects invalid themes", () => {
    assert.deepEqual(parseScreenshotThemes("light,dark"), ["light", "dark"]);
    assert.deepEqual(parseScreenshotThemes(" DARK , light "), ["dark", "light"]);
    assert.deepEqual(parseScreenshotThemes("light,light"), ["light"]);
    assert.deepEqual(parseScreenshotThemes(["dark", "light", "dark"]), ["dark", "light"]);
    assert.deepEqual(parseScreenshotThemes(""), ["light", "dark"]);
    assert.deepEqual(parseScreenshotThemes(undefined), ["light", "dark"]);

    assert.throws(() => parseScreenshotThemes("sepia"), /Invalid screenshot theme "sepia"/);
    assert.throws(() => parseScreenshotThemes("light,system"), /Invalid screenshot theme "system"/);
  });

  it("builds deterministic sanitized screenshot filenames for root, nested, query, and unsafe paths", () => {
    assert.equal(
      buildScreenshotFilename("https://pr-42.workers.dev/", "desktop", "light"),
      "root--desktop--light.png"
    );
    assert.equal(
      buildScreenshotFilename("https://pr-42.workers.dev/login", "mobile", "dark"),
      "login--mobile--dark.png"
    );
    assert.equal(
      buildScreenshotFilename(
        "https://pr-42.workers.dev/projects/decision-lab/",
        "desktop",
        "dark"
      ),
      "projects-decision-lab--desktop--dark.png"
    );
    assert.equal(
      buildScreenshotFilename("https://pr-42.workers.dev/?tab=overview", "mobile", "light"),
      "root-tab-overview--mobile--light.png"
    );
    assert.equal(buildScreenshotFilename("/", "desktop", "light"), "root--desktop--light.png");
    assert.equal(
      buildScreenshotFilename("/../../etc/passwd", "desktop", "dark"),
      "etc-passwd--desktop--dark.png"
    );
  });

  it("applies colorScheme, localStorage, data-theme, .dark/.light classes, and settle wait in applyPageTheme", async () => {
    const storage = new Map();
    const classes = new Set(["light"]);
    const attributes = new Map();
    const dataset = {};
    const emulated = [];
    const waited = [];

    const prevLocalStorage = globalThis.localStorage;
    const prevDocument = globalThis.document;
    globalThis.localStorage = {
      setItem(k, v) {
        storage.set(k, v);
      },
    };
    globalThis.document = {
      querySelector(selector) {
        if (selector === "script[data-storage-key]") {
          return {
            getAttribute(name) {
              return name === "data-storage-key" ? "custom-app-theme" : null;
            },
          };
        }
        return null;
      },
      documentElement: {
        dataset,
        setAttribute(k, v) {
          attributes.set(k, v);
        },
        classList: {
          toggle(cls, force) {
            if (force) classes.add(cls);
            else classes.delete(cls);
          },
        },
      },
    };

    const page = {
      async emulateMedia(opts) {
        emulated.push(opts);
      },
      async evaluate(fn, arg) {
        return fn(arg);
      },
      async waitForTimeout(ms) {
        waited.push(ms);
      },
    };

    try {
      await applyPageTheme(page, "dark", { settleDelayMs: 25 });
      assert.deepEqual(emulated, [{ colorScheme: "dark" }]);
      assert.equal(storage.get("theme"), "dark");
      assert.equal(storage.get("pd-theme"), "dark");
      assert.equal(storage.get("custom-app-theme"), "dark");
      assert.equal(dataset.theme, "dark");
      assert.equal(attributes.get("data-theme-preference"), "dark");
      assert.equal(classes.has("dark"), true);
      assert.equal(classes.has("light"), false);
      assert.deepEqual(waited, [25]);

      await applyPageTheme(page, "light", { settleDelayMs: 0 });
      assert.deepEqual(emulated, [{ colorScheme: "dark" }, { colorScheme: "light" }]);
      assert.equal(storage.get("theme"), "light");
      assert.equal(dataset.theme, "light");
      assert.equal(classes.has("dark"), false);
      assert.equal(classes.has("light"), true);

      await assert.rejects(() => applyPageTheme(page, "neon"), /Invalid screenshot theme "neon"/);
    } finally {
      globalThis.localStorage = prevLocalStorage;
      globalThis.document = prevDocument;
    }
  });

  it("captures full-page screenshots across themes and formats crisp markdown summaries", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-verify-shots-"));
    const calls = [];
    const page = {
      async emulateMedia(opts) {
        calls.push(`media:${opts.colorScheme}`);
      },
      async evaluate() {
        calls.push("evaluate");
      },
      async waitForTimeout() {},
      async screenshot(opts) {
        calls.push(`shot:${path.basename(opts.path)}:fullPage=${opts.fullPage}`);
        fs.writeFileSync(opts.path, Buffer.from("PNG"));
      },
    };

    try {
      const captured = await captureThemeScreenshots({
        page,
        url: "https://pr-42.workers.dev/login",
        viewport: { name: "mobile" },
        themes: "light,dark",
        screenshotDir: tmpDir,
        settleDelayMs: 0,
      });

      assert.equal(captured.length, 2);
      assert.deepEqual(
        captured.map((c) => ({
          url: c.url,
          viewport: c.viewport,
          theme: c.theme,
          filename: c.filename,
        })),
        [
          {
            url: "https://pr-42.workers.dev/login",
            viewport: "mobile",
            theme: "light",
            filename: "login--mobile--light.png",
          },
          {
            url: "https://pr-42.workers.dev/login",
            viewport: "mobile",
            theme: "dark",
            filename: "login--mobile--dark.png",
          },
        ]
      );
      assert.deepEqual(calls, [
        "media:light",
        "evaluate",
        "shot:login--mobile--light.png:fullPage=true",
        "media:dark",
        "evaluate",
        "shot:login--mobile--dark.png:fullPage=true",
      ]);
      for (const shot of captured) {
        assert.equal(fs.existsSync(shot.filePath), true);
      }

      const emptyCapture = await captureThemeScreenshots({
        page,
        url: "https://pr-42.workers.dev/",
        viewport: "desktop",
        themes: "light",
        screenshotDir: "",
      });
      assert.deepEqual(emptyCapture, []);

      const markdown = formatScreenshotsSummaryMarkdown({
        targetUrl: "https://pr-42.workers.dev",
        results: [
          { url: "https://pr-42.workers.dev/", viewport: "desktop", ok: true, errors: [] },
          { url: "https://pr-42.workers.dev/", viewport: "mobile", ok: true, errors: [] },
          {
            url: "https://pr-42.workers.dev/login",
            viewport: "desktop",
            ok: false,
            errors: ["axe(serious) color-contrast"],
          },
          { url: "https://pr-42.workers.dev/login", viewport: "mobile", ok: true, errors: [] },
        ],
        screenshots: captured,
        artifactName: "my-preview-shots",
      });
      assert.match(markdown, /### Browser Verify Screenshots/);
      assert.match(markdown, /Target: `https:\/\/pr-42\.workers\.dev`/);
      assert.match(
        markdown,
        /\| Route \| Desktop \| Mobile \| Desktop \(light\) \| Desktop \(dark\) \| Mobile \(light\) \| Mobile \(dark\) \|/
      );
      assert.match(
        markdown,
        /\| `\/login` \| FAIL \(1\) \| PASS \| — \| — \| `login--mobile--light\.png` \| `login--mobile--dark\.png` \|/
      );
      assert.match(markdown, /Download the \*\*`my-preview-shots`\*\* artifact \(2 PNGs\)/);

      const lightOnlyMd = formatScreenshotsSummaryMarkdown({
        targetUrl: "https://kantorei.workers.dev",
        results: [
          { url: "https://kantorei.workers.dev/", viewport: "desktop", ok: true, errors: [] },
        ],
        screenshots: [
          {
            url: "https://kantorei.workers.dev/",
            viewport: "desktop",
            theme: "light",
            filename: "root--desktop--light.png",
            filePath: "/tmp/root--desktop--light.png",
          },
        ],
        artifactName: "kantorei-shots",
      });
      assert.match(
        lightOnlyMd,
        /\| Route \| Desktop \| Mobile \| Desktop \(light\) \| Mobile \(light\) \|/
      );
      assert.doesNotMatch(lightOnlyMd, /\(dark\)/);
      assert.match(lightOnlyMd, /\(1 PNG\)/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("integrates optional screenshot capture and summary writing into runBrowserAudit", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-audit-e2e-"));
    const screenshotDir = path.join(tmpDir, "shots");
    const summaryFile = path.join(tmpDir, "summary.md");

    try {
      // 1. Default behavior (screenshotDir empty) takes zero screenshots and writes no summary
      const noShotMock = createMockPlaywrightDeps();
      const noShotReport = await runBrowserAudit({
        targetUrl: "https://pr-10-site.workers.dev",
        axePaths: "/,/login",
        loadDeps: () => noShotMock,
        navRetries: 0,
        summaryFile,
      });
      assert.equal(noShotReport.ok, true);
      assert.deepEqual(noShotReport.screenshots, []);
      assert.equal(noShotMock.screenshotsTaken.length, 0);
      assert.equal(noShotMock.emulatedMedia.length, 0);
      assert.equal(fs.existsSync(summaryFile), false);

      // 2. When screenshotDir is set, captures every (url, viewport, theme) and writes summary
      const withShotMock = createMockPlaywrightDeps();
      const withShotReport = await runBrowserAudit({
        targetUrl: "https://pr-10-site.workers.dev",
        axePaths: "/,/login",
        loadDeps: () => withShotMock,
        navRetries: 0,
        screenshotDir,
        screenshotThemes: "light,dark",
        summaryFile,
        artifactName: "pr-10-previews",
      });
      assert.equal(withShotReport.ok, true);
      assert.equal(withShotReport.screenshots.length, 8);
      assert.equal(withShotMock.screenshotsTaken.length, 8);
      assert.ok(withShotMock.screenshotsTaken.every((s) => s.fullPage === true));
      assert.deepEqual(
        withShotReport.screenshots.map((s) => s.filename),
        [
          "root--desktop--light.png",
          "root--desktop--dark.png",
          "login--desktop--light.png",
          "login--desktop--dark.png",
          "root--mobile--light.png",
          "root--mobile--dark.png",
          "login--mobile--light.png",
          "login--mobile--dark.png",
        ]
      );
      for (const shot of withShotReport.screenshots) {
        assert.equal(fs.existsSync(shot.filePath), true);
      }

      const writtenSummary = fs.readFileSync(summaryFile, "utf8");
      assert.match(writtenSummary, /### Browser Verify Screenshots/);
      assert.match(writtenSummary, /`root--desktop--light\.png`/);
      assert.match(writtenSummary, /`login--mobile--dark\.png`/);
      assert.match(writtenSummary, /`pr-10-previews`/);

      // 3. When navigation fails, skips screenshot capture for that route cleanly without throwing
      const navFailMock = createMockPlaywrightDeps({
        onGoto() {
          throw new Error("net::ERR_CONNECTION_REFUSED");
        },
      });
      const failSummaryFile = path.join(tmpDir, "fail-summary.md");
      const navFailReport = await runBrowserAudit({
        targetUrl: "https://pr-11-down.workers.dev",
        axePaths: "/",
        loadDeps: () => navFailMock,
        navRetries: 0,
        screenshotDir: path.join(tmpDir, "fail-shots"),
        summaryFile: failSummaryFile,
      });
      assert.equal(navFailReport.ok, false);
      assert.deepEqual(navFailReport.screenshots, []);
      assert.equal(navFailMock.screenshotsTaken.length, 0);
      assert.match(
        fs.readFileSync(failSummaryFile, "utf8"),
        /No screenshots were captured for artifact/
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
