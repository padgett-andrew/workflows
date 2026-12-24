import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  isPathExcludedByPatterns,
  parseComposeDatabaseServices,
  runChecks,
} from "../src/check/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_PATH = path.join(REPO_ROOT, "bin/padgett-check.mjs");

function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "padgett-compose-dr-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

describe("padgett-check: --compose-dr", () => {
  it("stays disabled with zero noise on --all when standards.json omits composeDr", () => {
    const dir = makeTempRepo({
      "stacks/billing/compose.yaml": [
        "services:",
        "  db:",
        "    image: postgres:17-alpine",
        "    container_name: billing-db",
        "    volumes:",
        "      - /opt/stacks/billing/pgdata:/var/lib/postgresql/data",
      ].join("\n"),
    });
    try {
      const report = runChecks({ cwd: dir, checks: ["composeDr"] });
      // Explicitly targeting checks: ["composeDr"] activates it with defaults
      assert.equal(report.ok, false);
      assert.ok(report.issues.some((i) => i.ruleId === "COMPOSE_DR_MISSING_BACKUP_SCRIPT"));

      // Running --all without composeDr in standards.json produces zero composeDr noise
      const allReport = runChecks({ cwd: dir });
      const drResult = allReport.results.find((r) => r.name === "composeDr");
      assert.ok(drResult);
      assert.equal(drResult.checkedCount, 0);
      assert.deepEqual(drResult.issues, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes cleanly for Postgres, PostGIS, and pgvector stacks with full backup, restore, and exclude parity", () => {
    const dir = makeTempRepo({
      "standards.json": JSON.stringify({
        composeDr: {
          composeGlobs: ["stacks/*/compose.{yaml,yml}", "stacks/*/docker-compose.yml"],
          backupScript: "scripts/backup.sh",
          restoreScript: "scripts/restore.sh",
          excludesFile: "scripts/restic-excludes.txt",
        },
      }),
      "stacks/billing/compose.yaml": [
        "services:",
        "  web:",
        "    image: ghcr.io/example/postgres-ui:1.0",
        "    container_name: billing-ui",
        "  db:",
        "    image: postgres:17-alpine # pinned",
        "    container_name: billing-db",
        "    volumes:",
        "      - /opt/stacks/billing/pgdata:/var/lib/postgresql/data",
        "      - ./init.sql:/docker-entrypoint-initdb.d/init.sql:ro",
      ].join("\n"),
      "stacks/geo/docker-compose.yml": [
        "services:",
        "  postgis:",
        "    image: postgis/postgis:17-3.5",
        "    container_name: geo-db",
        "    volumes:",
        "      - ./pgdata:/var/lib/postgresql/data",
      ].join("\n"),
      "stacks/vectors/compose.yml": [
        "services:",
        "  pgvector:",
        "    image: pgvector/pgvector:pg17",
        "    volumes:",
        "      - type: bind",
        "        source: /opt/stacks/vectors/data",
        "        target: /var/lib/postgresql/data",
        "      - type: bind",
        "        source: /opt/stacks/vectors/readonly",
        "        target: /var/lib/postgresql/conf",
        "        read_only: true",
      ].join("\n"),
      "scripts/backup.sh": [
        "#!/usr/bin/env bash",
        "dump_postgres() { :; }",
        'dump_postgres "billing-db" "billing" "billing"',
        'dump_postgres "geo-db" "geo" "geo"',
        'dump_postgres "vectors-pgvector" "vec" "vec"',
      ].join("\n"),
      "scripts/restore.sh": [
        "#!/usr/bin/env bash",
        "restore_postgres() { :; }",
        'restore_postgres "billing-db" "billing" "billing" "billing" "db"',
        'restore_postgres "geo-db" "geo" "geo" "geo" "postgis"',
        'restore_postgres "vectors-pgvector" "vec" "vec" "vectors" "pgvector"',
      ].join("\n"),
      "scripts/restic-excludes.txt": [
        "# Live database dirs",
        "/opt/stacks/**/pgdata",
        "/opt/stacks/vectors/data",
      ].join("\n"),
    });

    try {
      const report = runChecks({ cwd: dir, checks: ["composeDr"] });
      assert.equal(report.ok, true, JSON.stringify(report.issues));
      assert.equal(report.results[0].checkedCount, 3);
      assert.equal(report.errorCount, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags missing backup calls, missing restore calls, commented calls, and unexcluded live data mounts", () => {
    const dir = makeTempRepo({
      "standards.json": JSON.stringify({
        composeDr: {
          composeGlobs: ["stacks/*/compose.yaml"],
          backupScript: "scripts/backup.sh",
          restoreScript: "scripts/restore.sh",
          excludesFile: "scripts/restic-excludes.txt",
        },
      }),
      "stacks/analytics/compose.yaml": [
        "services:",
        "  db:",
        "    image: docker.io/library/postgres:18",
        "    container_name: analytics-db",
        "    volumes:",
        "      - /opt/stacks/analytics/postgres:/var/lib/postgresql/data",
      ].join("\n"),
      "stacks/orders/compose.yaml": [
        "services:",
        "  db:",
        "    image: postgres:16-alpine",
        "    container_name: orders-db",
        "    volumes:",
        "      - orders_vol:/var/lib/postgresql/data",
      ].join("\n"),
      "scripts/backup.sh": [
        "#!/usr/bin/env bash",
        "# dump_postgres analytics-db analytics analytics",
        'dump_postgres "orders-db" "orders" "orders"',
      ].join("\n"),
      "scripts/restore.sh": [
        "#!/usr/bin/env bash",
        'restore_postgres "analytics-db" "analytics" "analytics"',
      ].join("\n"),
      "scripts/restic-excludes.txt": "/opt/stacks/**/pgdata\n",
    });

    try {
      const report = runChecks({ cwd: dir, checks: ["composeDr"] });
      assert.equal(report.ok, false);
      const keys = report.issues.map((i) => `${i.ruleId}@${i.file}`);
      assert.ok(keys.includes("COMPOSE_DR_MISSING_BACKUP@stacks/analytics/compose.yaml"));
      assert.ok(keys.includes("COMPOSE_DR_UNEXCLUDED_DATA_MOUNT@stacks/analytics/compose.yaml"));
      assert.ok(keys.includes("COMPOSE_DR_MISSING_RESTORE@stacks/orders/compose.yaml"));
      // Named Docker volumes (`orders_vol:/var/lib/postgresql/data`) must not trigger host-path exclusion errors
      assert.ok(!keys.includes("COMPOSE_DR_UNEXCLUDED_DATA_MOUNT@stacks/orders/compose.yaml"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports ignoreContainers, enabled: false opt-out, custom commands, and empty excludes fail-closed", () => {
    const dir = makeTempRepo({
      "standards.json": JSON.stringify({
        composeDr: {
          backupScript: "ops/backup.sh",
          backupCommand: "pg_backup",
          restoreScript: "ops/restore.sh",
          restoreCommand: "pg_restore_db",
          excludesFile: "ops/excludes.txt",
          ignoreContainers: ["ephemeral-db"],
        },
      }),
      "stacks/app/compose.yaml": [
        "services:",
        "  db:",
        "    image: postgres:17",
        "    container_name: app-db",
        "    volumes:",
        "      - /opt/stacks/app/pgdata:/var/lib/postgresql/data",
        "  ephemeral:",
        "    image: postgres:17",
        "    container_name: ephemeral-db",
      ].join("\n"),
      "ops/backup.sh": 'pg_backup "app-db"\n',
      "ops/restore.sh": 'pg_restore_db "app-db"\n',
      "ops/excludes.txt": "# empty on purpose\n",
    });

    try {
      const report = runChecks({ cwd: dir, checks: ["composeDr"] });
      assert.equal(report.ok, false);
      assert.deepEqual(
        report.issues.map((i) => i.ruleId),
        ["COMPOSE_DR_EMPTY_EXCLUDES"]
      );

      // Disabling explicitly skips even when targeted
      fs.writeFileSync(
        path.join(dir, "standards.json"),
        JSON.stringify({ composeDr: { enabled: false } }),
        "utf8"
      );
      const disabledReport = runChecks({ cwd: dir, checks: ["composeDr"] });
      assert.equal(disabledReport.ok, true);
      assert.equal(disabledReport.results[0].checkedCount, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates composeDr schema errors and invalid imagePattern regexes", () => {
    const badSchemaDir = makeTempRepo({
      "standards.json": JSON.stringify({ composeDr: { unknownKey: true } }),
    });
    const badRegexDir = makeTempRepo({
      "standards.json": JSON.stringify({ composeDr: { imagePattern: "[unclosed" } }),
    });
    try {
      const schemaReport = runChecks({ cwd: badSchemaDir });
      assert.equal(schemaReport.ok, false);
      assert.equal(schemaReport.issues[0].ruleId, "STANDARDS_CONFIG_INVALID");

      const regexReport = runChecks({ cwd: badRegexDir, checks: ["composeDr"] });
      assert.equal(regexReport.ok, false);
      assert.equal(regexReport.issues[0].ruleId, "COMPOSE_DR_INVALID_REGEX");
    } finally {
      fs.rmSync(badSchemaDir, { recursive: true, force: true });
      fs.rmSync(badRegexDir, { recursive: true, force: true });
    }
  });

  it("matches ancestor directories and unanchored exclusion globs accurately", () => {
    assert.equal(
      isPathExcludedByPatterns("/opt/stacks/app/pgdata", ["/opt/stacks/**/pgdata"]),
      true
    );
    assert.equal(
      isPathExcludedByPatterns("/opt/stacks/app/postgres/data", ["/opt/stacks/app/postgres"]),
      true
    );
    assert.equal(isPathExcludedByPatterns("/opt/stacks/app/pgdata", ["pgdata"]), true);
    assert.equal(
      isPathExcludedByPatterns("/opt/stacks/app/postgres", ["/opt/stacks/**/pgdata"]),
      false
    );

    const parsed = parseComposeDatabaseServices(
      [
        "services:",
        "  db:",
        "    image: postgres:17-alpine",
        "    volumes:",
        "      - ./data:/var/lib/postgresql/data",
      ].join("\n"),
      {
        relPath: "stacks/demo/compose.yaml",
        stackName: "demo",
        hostRoot: "/srv/stacks",
        imageRegex: /(?:^|\/)postgres(?:[:@]|$)/i,
      }
    );
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].containerName, "demo-db");
    assert.deepEqual(parsed[0].dataMounts, ["/srv/stacks/demo/data"]);
  });

  it("exposes --compose-dr in CLI help and exits cleanly on valid synthetic repos", () => {
    const help = spawnSync(process.execPath, [BIN_PATH, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--compose-dr/);

    const dir = makeTempRepo({
      "standards.json": JSON.stringify({ composeDr: {} }),
      "stacks/app/compose.yaml": [
        "services:",
        "  db:",
        "    image: postgres:17-alpine",
        "    container_name: app-db",
        "    volumes:",
        "      - /opt/stacks/app/pgdata:/var/lib/postgresql/data",
      ].join("\n"),
      "scripts/backup.sh": 'dump_postgres "app-db" "app" "app"\n',
      "scripts/restore.sh": 'restore_postgres "app-db" "app" "app"\n',
      "scripts/restic-excludes.txt": "/opt/stacks/**/pgdata\n",
    });

    try {
      const cli = spawnSync(process.execPath, [BIN_PATH, "--compose-dr", "--cwd", dir, "--json"], {
        encoding: "utf8",
      });
      assert.equal(cli.status, 0, cli.stderr + cli.stdout);
      const parsed = JSON.parse(cli.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.results[0].name, "composeDr");
      assert.equal(parsed.results[0].checkedCount, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
