import fs from "node:fs";
import path from "node:path";
import { compileGlobs, matchesAnyGlob, walkDir } from "./glob.mjs";

const LONG_VOL_KEYS = new Set(["type", "source", "target", "read_only"]);

export function stripQuotes(raw) {
  const val = String(raw).trim();
  if (val.length >= 2 && val[0] === val[val.length - 1] && (val[0] === "'" || val[0] === '"')) {
    return val.slice(1, -1).trim();
  }
  return val;
}

export function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function splitKeyVal(text) {
  const idx = text.indexOf(":");
  return idx > 0 ? [stripQuotes(text.slice(0, idx)), stripQuotes(text.slice(idx + 1))] : null;
}

function matchesTargetPrefix(targetPath, dataTargets) {
  const norm = path.posix.normalize(String(targetPath || "").trim());
  return dataTargets.some((rawPrefix) => {
    const prefix = path.posix.normalize(String(rawPrefix).trim()).replace(/\/+$/, "");
    return norm === prefix || norm.startsWith(`${prefix}/`);
  });
}

function normalizeMountSource(source, stackName, hostRoot) {
  const cleaned = stripQuotes(source);
  if (cleaned.startsWith("/")) return path.posix.normalize(cleaned);
  if (cleaned.startsWith("./") || cleaned === ".") {
    const rel = cleaned.startsWith("./") ? cleaned.slice(2) : "";
    return path.posix.normalize(path.posix.join(hostRoot || "/opt/stacks", stackName, rel));
  }
  return null;
}

function extractShortMount(spec, stackName, hostRoot, dataTargets) {
  const parts = stripQuotes(spec).split(":");
  if (parts.length < 2) return null;
  const [source, target, mode = ""] = parts;
  if (mode.split(",").includes("ro") || !matchesTargetPrefix(target, dataTargets)) return null;
  return normalizeMountSource(source, stackName, hostRoot);
}

function flushLongVolume(state, { stackName, hostRoot, dataTargets }) {
  const vol = state.longVol;
  state.longVol = null;
  if (!vol || !state.currentService) return;
  const readOnly = String(vol.read_only || "").toLowerCase() === "true";
  if (readOnly || !matchesTargetPrefix(vol.target || "", dataTargets)) return;
  const norm = normalizeMountSource(vol.source || "", stackName, hostRoot);
  if (norm) state.serviceMeta.get(state.currentService).dataMounts.push(norm);
}

function handleVolumeLine(state, stripped, opts) {
  if (stripped.startsWith("- ")) {
    flushLongVolume(state, opts);
    const item = stripped.slice(2).trim();
    const pair = !/^[/.'"]/.test(item) ? splitKeyVal(item) : null;
    if (pair && LONG_VOL_KEYS.has(pair[0])) {
      state.longVol = { [pair[0]]: pair[1] };
      return;
    }
    const mount = extractShortMount(item, opts.stackName, opts.hostRoot, opts.dataTargets);
    if (mount) state.serviceMeta.get(state.currentService).dataMounts.push(mount);
    return;
  }
  const pair = state.longVol ? splitKeyVal(stripped) : null;
  if (pair && LONG_VOL_KEYS.has(pair[0])) state.longVol[pair[0]] = pair[1];
}

function handleServiceProperty(state, stripped, indent) {
  if (indent !== state.propIndent || stripped.startsWith("-")) return;
  const pair = splitKeyVal(stripped);
  if (!pair) return;
  const [key, val] = pair;
  const meta = state.serviceMeta.get(state.currentService);
  if (key === "image") meta.image = val;
  else if (key === "container_name") meta.containerName = val;
  else if (key === "volumes") {
    state.inVolumes = true;
    state.volumesIndent = indent;
  }
}

function startServiceEntry(state, stripped, indent, lineNum) {
  state.inVolumes = false;
  state.volumesIndent = null;
  if (!stripped.endsWith(":") || stripped.startsWith("-")) return;
  state.currentService = stripQuotes(stripped.slice(0, -1));
  state.serviceIndent = indent;
  state.propIndent = null;
  state.serviceMeta.set(state.currentService, {
    line: lineNum,
    image: "",
    containerName: "",
    dataMounts: [],
  });
}

function processComposeLine(state, rawLine, lineNum, opts) {
  const cleaned = stripInlineComment(rawLine);
  const stripped = cleaned.trim();
  if (!stripped) return true;

  const indent = cleaned.length - cleaned.trimStart().length;
  if (!state.inServices) {
    if (stripped === "services:") {
      state.inServices = true;
      state.servicesIndent = indent;
    }
    return true;
  }
  if (indent <= state.servicesIndent) return false;

  if (state.serviceIndent === null || indent === state.serviceIndent) {
    flushLongVolume(state, opts);
    startServiceEntry(state, stripped, indent, lineNum);
    return true;
  }
  if (!state.currentService || indent <= state.serviceIndent) return true;
  if (state.propIndent === null) state.propIndent = indent;

  if (state.inVolumes && state.volumesIndent !== null && indent > state.volumesIndent) {
    handleVolumeLine(state, stripped, opts);
    return true;
  }
  flushLongVolume(state, opts);
  state.inVolumes = false;
  state.volumesIndent = null;
  handleServiceProperty(state, stripped, indent);
  return true;
}

export function parseComposeDatabaseServices(composeText, rawOpts) {
  const {
    relPath,
    stackName,
    hostRoot = "/opt/stacks",
    dataTargets = ["/var/lib/postgresql"],
    imageRegex,
  } = rawOpts;
  const opts = { stackName, hostRoot, dataTargets };
  const state = {
    inServices: false,
    servicesIndent: null,
    currentService: null,
    serviceIndent: null,
    propIndent: null,
    inVolumes: false,
    volumesIndent: null,
    longVol: null,
    serviceMeta: new Map(),
  };

  const lines = composeText.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (!processComposeLine(state, lines[idx], idx + 1, opts)) break;
  }
  flushLongVolume(state, opts);

  return [...state.serviceMeta.entries()]
    .filter(([, meta]) => Boolean(meta.image && imageRegex.test(meta.image)))
    .map(([service, meta]) => ({
      stack: stackName,
      file: relPath,
      line: meta.line,
      service,
      containerName: meta.containerName || `${stackName}-${service}`,
      image: meta.image,
      dataMounts: meta.dataMounts,
    }));
}

export function discoverComposeDatabaseServices(cwd, config, imageRegex) {
  const globs = compileGlobs(config.composeGlobs);
  const matched = walkDir(cwd, cwd)
    .filter((entry) => matchesAnyGlob(entry.rel, globs))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const ignoreSet = new Set(config.ignoreContainers || []);
  const services = [];

  for (const entry of matched) {
    const stackName = path.posix.basename(path.posix.dirname(entry.rel)) || "root";
    const found = parseComposeDatabaseServices(fs.readFileSync(entry.abs, "utf8"), {
      relPath: entry.rel,
      stackName,
      hostRoot: config.hostRoot,
      dataTargets: config.dataTargets,
      imageRegex,
    });
    for (const svc of found) {
      if (!ignoreSet.has(svc.containerName)) services.push(svc);
    }
  }
  return { composeFilesCount: matched.length, services };
}
