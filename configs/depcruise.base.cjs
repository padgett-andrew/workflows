/**
 * Shared dependency-cruiser base configuration factory for layered TypeScript apps.
 *
 * Usage in consumer `.dependency-cruiser.cjs`:
 *   const { createDepcruiseConfig } = require("@apadgett/standards/depcruise");
 *   module.exports = createDepcruiseConfig({
 *     layers: [
 *       { name: "db-no-services", from: "^src/db/", cannotImport: ["^src/services/", "^src/routes/"] },
 *     ],
 *   });
 */

const DEFAULT_ORPHAN_EXCLUSIONS = [
  "(^|/)\\.[^/]+\\.(?:js|cjs|mjs|ts|json)$",
  "\\.d\\.ts$",
  "(^|/)tsconfig\\.json$",
  "(?:^|/)[^/]+\\.config\\.(?:js|cjs|mjs|ts)$",
  "\\.(?:test|spec)\\.(?:js|jsx|ts|tsx|mjs)$",
  "^(?:tests|e2e|scripts|src/scripts)/",
  "^src/(?:routes|pages|entry-|worker|middleware|Document|main|index)",
];

function createDefaultForbidden() {
  return [
    {
      name: "no-circular",
      severity: "error",
      comment: "Circular module dependencies obscure layer boundaries and cause runtime init bugs.",
      from: {},
      to: { circular: true },
    },
    {
      name: "not-to-unresolvable",
      severity: "error",
      comment: "Every import must resolve to a real module on disk or in package dependencies.",
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: "no-orphans",
      severity: "warn",
      comment:
        "Unreachable source modules should be deleted or explicitly wired into an entrypoint.",
      from: {
        orphan: true,
        pathNot: DEFAULT_ORPHAN_EXCLUSIONS,
      },
      to: {},
    },
  ];
}

function buildLayerRules(layers = []) {
  return layers.map((layer) => ({
    name: layer.name,
    severity: layer.severity || "error",
    comment:
      layer.comment ||
      `Layer boundary: ${layer.from} must not import ${(layer.cannotImport || []).join(", ")}.`,
    from: {
      path: layer.from,
      ...(layer.fromNot ? { pathNot: layer.fromNot } : {}),
    },
    to: {
      path: layer.cannotImport,
      ...(layer.dependencyTypesNot ? { dependencyTypesNot: layer.dependencyTypesNot } : {}),
    },
  }));
}

function createDepcruiseConfig({ layers = [], forbidden = [], options = {} } = {}) {
  const { tsConfig, ...restOptions } = options;
  return {
    forbidden: [...createDefaultForbidden(), ...buildLayerRules(layers), ...forbidden],
    options: {
      doNotFollow: { path: ["node_modules", "dist", "\\.wrangler", "\\.astro"] },
      tsPreCompilationDeps: true,
      ...(tsConfig ? { tsConfig } : { tsConfig: { fileName: "tsconfig.json" } }),
      enhancedResolveOptions: {
        exportsFields: ["exports"],
        conditionNames: ["import", "require", "node", "default"],
      },
      reporterOptions: {
        text: { highlightFocused: true },
      },
      ...restOptions,
    },
  };
}

module.exports = {
  DEFAULT_ORPHAN_EXCLUSIONS,
  createDefaultForbidden,
  buildLayerRules,
  createDepcruiseConfig,
};
