export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const ALLOWED_ALLOWLIST_KEYS = new Set(["maxLines", "expires", "reason", "permanent"]);
const ALLOWED_EXT_LIMIT_KEYS = new Set(["targetLimit", "hardLimit"]);

function validateAllowlistEntry(file, entry, errors) {
  if (typeof entry === "number") {
    if (!Number.isInteger(entry) || entry <= 0) {
      errors.push(`sizes.allowlist["${file}"] must be a positive integer`);
    }
    return;
  }
  if (!isPlainObject(entry)) {
    errors.push(`sizes.allowlist["${file}"] must be a positive integer or object`);
    return;
  }
  for (const k of Object.keys(entry)) {
    if (!ALLOWED_ALLOWLIST_KEYS.has(k)) {
      errors.push(`Unknown key sizes.allowlist["${file}"].${k}`);
    }
  }
  if (!Number.isInteger(entry.maxLines) || entry.maxLines <= 0) {
    errors.push(`sizes.allowlist["${file}"].maxLines must be a positive integer`);
  }
  if (entry.expires !== undefined && !isValidIsoDate(entry.expires)) {
    errors.push(`sizes.allowlist["${file}"].expires must be a valid YYYY-MM-DD date`);
  }
  if (entry.reason !== undefined && typeof entry.reason !== "string") {
    errors.push(`sizes.allowlist["${file}"].reason must be a string`);
  }
  if (entry.permanent !== undefined && typeof entry.permanent !== "boolean") {
    errors.push(`sizes.allowlist["${file}"].permanent must be a boolean`);
  }
  if (entry.permanent === true && (typeof entry.reason !== "string" || !entry.reason.trim())) {
    errors.push(
      `sizes.allowlist["${file}"].reason must be a non-empty string when permanent is true`
    );
  }
}

function validateAllowlist(obj, errors) {
  if (!isPlainObject(obj)) {
    errors.push("sizes.allowlist must be a JSON object mapping paths to limits");
    return;
  }
  for (const [file, entry] of Object.entries(obj)) {
    validateAllowlistEntry(file, entry, errors);
  }
}

function validateExtensionLimitEntry(ext, entry, errors) {
  if (entry === null) return;
  if (!isPlainObject(entry)) {
    errors.push(`sizes.extensionLimits["${ext}"] must be an object or null`);
    return;
  }
  const keys = Object.keys(entry);
  if (keys.length === 0) {
    errors.push(`sizes.extensionLimits["${ext}"] must define targetLimit and/or hardLimit`);
    return;
  }
  for (const k of keys) {
    if (!ALLOWED_EXT_LIMIT_KEYS.has(k)) {
      errors.push(`Unknown key sizes.extensionLimits["${ext}"].${k}`);
    }
  }
  if (
    entry.targetLimit !== undefined &&
    (!Number.isInteger(entry.targetLimit) || entry.targetLimit <= 0)
  ) {
    errors.push(`sizes.extensionLimits["${ext}"].targetLimit must be a positive integer`);
  }
  if (
    entry.hardLimit !== undefined &&
    (!Number.isInteger(entry.hardLimit) || entry.hardLimit <= 0)
  ) {
    errors.push(`sizes.extensionLimits["${ext}"].hardLimit must be a positive integer`);
  }
  if (
    Number.isInteger(entry.targetLimit) &&
    Number.isInteger(entry.hardLimit) &&
    entry.targetLimit > entry.hardLimit
  ) {
    errors.push(`sizes.extensionLimits["${ext}"].targetLimit must be <= hardLimit`);
  }
}

function validateExtensionLimits(obj, errors) {
  if (!isPlainObject(obj)) {
    errors.push(
      "sizes.extensionLimits must be a JSON object mapping extensions to limit overrides"
    );
    return;
  }
  for (const [ext, entry] of Object.entries(obj)) {
    validateExtensionLimitEntry(ext, entry, errors);
  }
}

function validateThemeInitSync(value, errors) {
  if (value === null || value === false || typeof value === "string") return;
  if (!isPlainObject(value)) {
    errors.push("hygiene.themeInitSync must be null, false, a file path string, or an object");
    return;
  }
  for (const k of Object.keys(value)) {
    if (k !== "target" && k !== "source") {
      errors.push(`Unknown key hygiene.themeInitSync.${k}`);
    }
  }
  if (typeof value.target !== "string" || value.target.trim().length === 0) {
    errors.push("hygiene.themeInitSync.target must be a non-empty string");
  }
  if (value.source !== undefined && (typeof value.source !== "string" || !value.source.trim())) {
    errors.push("hygiene.themeInitSync.source must be a non-empty string");
  }
}

function validateNonNegIntMap(label, value, errors) {
  if (!isPlainObject(value)) {
    errors.push(`${label} must be an object mapping directories to non-negative integers`);
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (!Number.isInteger(v) || v < 0) {
      errors.push(`${label}["${k}"] must be a non-negative integer`);
    }
  }
}

const FIELD_VALIDATORS = {
  "string[]": (label, value, errors) => {
    if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
      errors.push(`${label} must be an array of strings`);
    }
  },
  posInt: (label, value, errors) => {
    if (!Number.isInteger(value) || value <= 0) errors.push(`${label} must be a positive integer`);
  },
  nullablePosInt: (label, value, errors) => {
    if (value === null || value === false) return;
    if (!Number.isInteger(value) || value <= 0) {
      errors.push(`${label} must be a positive integer, false, or null`);
    }
  },
  countMode: (label, value, errors) => {
    if (value !== "logical" && value !== "raw") {
      errors.push(`${label} must be "logical" or "raw"`);
    }
  },
  boolean: (label, value, errors) => {
    if (typeof value !== "boolean") errors.push(`${label} must be a boolean`);
  },
  string: (label, value, errors) => {
    if (typeof value !== "string") errors.push(`${label} must be a string`);
  },
  nullableString: (label, value, errors) => {
    if (value === null) return;
    if (typeof value !== "string" || value.trim().length === 0) {
      errors.push(`${label} must be a non-empty string or null`);
    }
  },
  isoDate: (label, value, errors) => {
    if (!isValidIsoDate(value)) errors.push(`${label} must be a valid YYYY-MM-DD date`);
  },
  allowlist: (_label, value, errors) => validateAllowlist(value, errors),
  extensionLimits: (_label, value, errors) => validateExtensionLimits(value, errors),
  nonNegIntMap: (label, value, errors) => validateNonNegIntMap(label, value, errors),
  themeInitSync: (_label, value, errors) => validateThemeInitSync(value, errors),
};

export function validateConfigAgainstSchema(parsed, sectionSchemas) {
  if (!isPlainObject(parsed)) {
    return ["Root value in standards.json must be a JSON object"];
  }
  const topLevelKeys = new Set([...Object.keys(sectionSchemas), "$schema"]);
  const errors = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (!topLevelKeys.has(key)) {
      errors.push(`Unknown top-level key "${key}" (allowed: ${[...topLevelKeys].join(", ")})`);
      continue;
    }
    if (key === "$schema") {
      if (typeof value !== "string") errors.push("$schema must be a string");
      continue;
    }
    if (!isPlainObject(value)) {
      errors.push(`Section "${key}" must be a JSON object`);
      continue;
    }
    const schema = sectionSchemas[key];
    for (const [field, fieldVal] of Object.entries(value)) {
      if (!Object.hasOwn(schema, field)) {
        errors.push(`Unknown key "${key}.${field}" (allowed: ${Object.keys(schema).join(", ")})`);
        continue;
      }
      FIELD_VALIDATORS[schema[field]]?.(`${key}.${field}`, fieldVal, errors);
    }
  }
  return errors;
}
