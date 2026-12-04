// Pure analysis helpers for tools/qa/loadtime.mjs.  Keeping this side-effect free makes the
// startup-metrics logic testable without launching Chrome or touching the GPU.

export const LOADTIME_SCHEMA = "violet-reach.loadtime/v1";

/**
 * Self-contained init script installed before document scripts. It must not close over module
 * imports because Playwright serialises the function source into the browser.
 */
export function loadProbeInit() {
    const probe = window.__vrLoadProbe = {
      version: 1,
      createdAt: performance.now(),
      timeOrigin: performance.timeOrigin,
      events: [],
      statusEvents: [],
      statusPropertyEvents: [],
      longTasks: [],
      paintEntries: [],
      statusHiddenAt: null, // legacy alias of the mutation-observer delivery time
      statusHiddenSetAt: null,
      statusHiddenObservedAt: null,
      statusHiddenNextFrameAt: null,
      statusHiddenSetterHook: false,
      statusHiddenSetterHookError: null,
      readyAt: null,
      longTaskObserver: false,
      longTaskObserverError: null,
    };
    const now = () => performance.now();
    const event = (name, data = {}) => probe.events.push({ t: now(), name, ...data });
    event("init", { readyState: document.readyState });
    document.addEventListener("readystatechange", () => event("readystatechange", { readyState: document.readyState }));
    document.addEventListener("DOMContentLoaded", () => event("domcontentloaded"), { capture: true });
    window.addEventListener("load", () => event("load"), { capture: true });
    document.addEventListener("visibilitychange", () => event("visibilitychange", { visibilityState: document.visibilityState }));

    try {
      const longObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          let attribution = [];
          try {
            attribution = (entry.attribution ?? []).map((item) => ({
              name: item.name ?? null,
              containerType: item.containerType ?? null,
              containerSrc: item.containerSrc ?? null,
              containerId: item.containerId ?? null,
              containerName: item.containerName ?? null,
            }));
          } catch {}
          probe.longTasks.push({ startTime: entry.startTime, duration: entry.duration, name: entry.name, attribution });
        }
      });
      longObserver.observe({ type: "longtask", buffered: true });
      probe.longTaskObserver = true;
    } catch (error) {
      probe.longTaskObserverError = String(error?.message ?? error);
    }
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) probe.paintEntries.push({ name: entry.name, startTime: entry.startTime, duration: entry.duration });
      }).observe({ type: "paint", buffered: true });
    } catch {}

    // MutationObserver callbacks are task/microtask-delivered and can be many seconds late when the
    // first render blocks the main thread. Hook the reflected hidden setter as well; this records the
    // exact synchronous `status.hidden = true` transition without changing runtime source files.
    try {
      const owner = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "hidden") ? HTMLElement.prototype : Element.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(owner, "hidden");
      if (!descriptor?.get || !descriptor?.set || !descriptor.configurable) throw new Error("hidden accessor is not configurable");
      Object.defineProperty(owner, "hidden", {
        configurable: true,
        enumerable: descriptor.enumerable,
        get() { return descriptor.get.call(this); },
        set(value) {
          if (this?.id === "status") {
            const hidden = !!value;
            const item = { t: now(), reason: "property-set", hidden, text: hidden ? "<hidden-pending>" : String(this.textContent ?? "") };
            probe.statusPropertyEvents.push(item);
            if (hidden && probe.statusHiddenSetAt === null) {
              probe.statusHiddenSetAt = item.t;
              event("status-hidden-set");
            }
          }
          return descriptor.set.call(this, value);
        },
      });
      probe.statusHiddenSetterHook = true;
    } catch (error) {
      probe.statusHiddenSetterHookError = String(error?.message ?? error);
    }

    let statusObserver = null;
    const noteStatus = (reason) => {
      const status = document.querySelector("#status");
      if (!status) return;
      const hidden = status.hidden === true;
      const text = hidden ? "<hidden>" : String(status.textContent ?? "");
      const last = probe.statusEvents.at(-1);
      if (!last || last.hidden !== hidden || last.text !== text) {
        const item = { t: now(), reason, hidden, text };
        probe.statusEvents.push(item);
        if (hidden) {
          if (probe.statusHiddenObservedAt === null) probe.statusHiddenObservedAt = item.t;
          if (probe.statusHiddenAt === null) probe.statusHiddenAt = item.t;
        }
      }
    };
    const attachStatus = () => {
      if (statusObserver) return true;
      const status = document.querySelector("#status");
      if (!status) return false;
      noteStatus("attach");
      statusObserver = new MutationObserver(() => noteStatus("mutation"));
      statusObserver.observe(status, { attributes: true, childList: true, characterData: true, subtree: true });
      return true;
    };
    if (!attachStatus()) {
      const documentObserver = new MutationObserver(() => {
        if (attachStatus()) documentObserver.disconnect();
      });
      documentObserver.observe(document, { childList: true, subtree: true });
    }

    let frameWatches = 0;
    const watchFrame = () => {
      frameWatches++;
      if (document.querySelector("#status")?.hidden === true && probe.statusHiddenNextFrameAt === null) {
        probe.statusHiddenNextFrameAt = now();
        event("status-hidden-next-frame");
      }
      if (window.__vr?.ready === true && probe.readyAt === null) {
        probe.readyAt = now();
        event("ready");
      }
      if ((probe.statusHiddenNextFrameAt === null || probe.readyAt === null) && frameWatches < 36000) requestAnimationFrame(watchFrame);
    };
    requestAnimationFrame(watchFrame);
}

export function roundMs(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

function numberOrZero(value) {
  return Number.isFinite(value) ? value : 0;
}

export function resourceEndTime(entry) {
  if (!entry) return 0;
  if (Number.isFinite(entry.endTime)) return entry.endTime;
  if (Number.isFinite(entry.responseEnd)) return entry.responseEnd;
  return numberOrZero(entry.startTime) + numberOrZero(entry.duration);
}

/** Canonical key used to match Vite import edges with ResourceTiming URLs: path without query/hash. */
export function moduleKeyFromUrl(value, base = "http://vite.local/") {
  try {
    const url = new URL(value, base);
    return decodeURI(url.pathname);
  } catch {
    return String(value ?? "").split(/[?#]/, 1)[0];
  }
}

export function resolveModuleSpecifier(specifier, importerKey) {
  if (!specifier || /^(?:[a-z]+:)?\/\//i.test(specifier) || /^(?:data|blob|node|npm):/i.test(specifier)) return null;
  if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("@")) return null;
  try {
    const base = `http://vite.local${importerKey?.startsWith("/") ? importerKey : "/src/main.ts"}`;
    const path = specifier.startsWith("/") ? specifier : specifier.startsWith("@") ? `/${specifier}` : new URL(specifier, base).pathname;
    const key = decodeURI(new URL(path, "http://vite.local/").pathname);
    return isViteModuleKey(key) ? key : null;
  } catch {
    return null;
  }
}

export function isViteModuleKey(key) {
  return typeof key === "string" && /^\/(?:src|node_modules|@fs|@vite|@id)(?:\/|$)/.test(key);
}

function skipWhitespaceAndComments(source, index) {
  let i = index;
  for (;;) {
    while (/\s/.test(source[i] ?? "")) i++;
    if (source.startsWith("//", i)) {
      const end = source.indexOf("\n", i + 2);
      i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    return i;
  }
}

function skipQuoted(source, index) {
  const quote = source[index];
  let i = index + 1;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] === quote) return i + 1;
    // Template expressions are not needed for static module-graph reconstruction; skipping the
    // whole template is safer than interpreting its text as JavaScript syntax.
    i++;
  }
  return i;
}

function readIdentifier(source, index) {
  if (!/[A-Za-z_$]/.test(source[index] ?? "")) return null;
  let end = index + 1;
  while (/[\w$]/.test(source[end] ?? "")) end++;
  return { word: source.slice(index, end), end };
}

function readSimpleString(source, index) {
  const quote = source[index];
  if (quote !== "'" && quote !== '"') return null;
  let end = index + 1;
  let value = "";
  while (end < source.length) {
    const ch = source[end];
    if (ch === "\\") {
      value += source.slice(end, end + 2);
      end += 2;
      continue;
    }
    if (ch === quote) return { value, end: end + 1 };
    value += ch;
    end++;
  }
  return null;
}

/**
 * Extracts literal static import/export-from and simple dynamic import specifiers from JavaScript.
 * This deliberately avoids a full parser dependency; strings/comments are scanned lexically so
 * shader or documentation text inside quoted literals does not become a false import edge.
 */
export function extractImportSpecifiers(source) {
  const out = [];
  const seen = new Set();
  const add = (specifier) => {
    if (specifier && !seen.has(specifier)) {
      seen.add(specifier);
      out.push(specifier);
    }
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(source, i);
      continue;
    }
    if (source.startsWith("//", i)) {
      const end = source.indexOf("\n", i + 2);
      i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    const ident = readIdentifier(source, i);
    if (!ident) {
      i++;
      continue;
    }
    i = ident.end;
    if (ident.word !== "import" && ident.word !== "export") continue;
    const previous = source.slice(Math.max(0, ident.end - ident.word.length - 2), ident.end - ident.word.length);
    if (previous.endsWith(".")) continue;

    let cursor = skipWhitespaceAndComments(source, i);
    // import.meta is a property access, not a module dependency. Without this guard the clause
    // scanner could accidentally associate the next unrelated string literal with it.
    if (ident.word === "import" && source[cursor] === ".") continue;
    if (ident.word === "import" && source[cursor] === "(") {
      cursor = skipWhitespaceAndComments(source, cursor + 1);
      const literal = readSimpleString(source, cursor);
      if (literal) add(literal.value);
      continue;
    }

    // Scan the import/export clause only until its first string literal or semicolon. For static
    // imports that first literal is the module specifier; for exports it only counts after `from`.
    let seenFrom = false;
    let literal = null;
    let braces = 0;
    const clauseStart = cursor;
    const limit = Math.min(source.length, clauseStart + 20000);
    while (cursor < limit) {
      cursor = skipWhitespaceAndComments(source, cursor);
      const c = source[cursor];
      if (!c) break;
      if (c === "'" || c === '"') {
        literal = readSimpleString(source, cursor);
        break;
      }
      if (c === "`") {
        cursor = skipQuoted(source, cursor);
        continue;
      }
      if (c === ";" && braces === 0) break;
      if (c === "{" || c === "(" || c === "[") braces++;
      if ((c === "}" || c === ")" || c === "]") && braces > 0) braces--;
      const word = readIdentifier(source, cursor);
      if (word) {
        if (word.word === "from") seenFrom = true;
        cursor = word.end;
        continue;
      }
      cursor++;
    }
    if (literal && (ident.word === "import" || seenFrom)) add(literal.value);
  }
  return out;
}

/** Classifies observed resources into actionable startup-cost buckets. */
export function classifyResource(entry) {
  const raw = entry?.url ?? entry?.name ?? "";
  let pathname = raw;
  try { pathname = new URL(raw, "http://local/").pathname; } catch {}
  const path = pathname.toLowerCase();
  if (isViteModuleKey(path) || /\.(?:[cm]?[jt]s|css)(?:$|\?)/.test(path) && (path.startsWith("/src/") || path.startsWith("/node_modules/"))) return "vite-module";
  if (path.startsWith("/terrain/") && path.endsWith(".r16")) return "terrain-tile";
  if (/^\/(?:slice|hydrology|placements)\.json$/.test(path) || path.startsWith("/farveg/") || path === "/terrain/manifest.json") return "world-data";
  if (path.endsWith(".glb") || path.endsWith(".gltf")) return "asset-glb";
  if (/\.(?:webp|png|jpe?g|avif|ktx2|dds)(?:$|\?)/.test(path)) return "texture";
  if (path.endsWith(".json")) return "json";
  if ((entry?.initiatorType ?? "") === "script") return "script";
  return "other";
}

export function normaliseResourceEntry(entry, origin = "") {
  const rawUrl = entry?.url ?? entry?.name ?? "";
  let url = rawUrl;
  let path = rawUrl;
  try {
    const parsed = new URL(rawUrl, origin || "http://local/");
    url = parsed.href;
    path = parsed.pathname + parsed.search;
  } catch {}
  const startTime = numberOrZero(entry?.startTime);
  const duration = numberOrZero(entry?.duration);
  const responseEnd = Number.isFinite(entry?.responseEnd) ? entry.responseEnd : startTime + duration;
  const endTime = Number.isFinite(entry?.endTime) ? entry.endTime : responseEnd;
  const normalised = {
    url,
    path,
    moduleKey: moduleKeyFromUrl(url),
    initiatorType: entry?.initiatorType ?? "other",
    startTime,
    duration,
    responseEnd,
    endTime,
    transferSize: numberOrZero(entry?.transferSize),
    encodedBodySize: numberOrZero(entry?.encodedBodySize),
    decodedBodySize: numberOrZero(entry?.decodedBodySize),
    nextHopProtocol: entry?.nextHopProtocol ?? null,
  };
  normalised.class = classifyResource(normalised);
  return normalised;
}

function resourceForReport(r) {
  return {
    path: r.path,
    class: r.class,
    startTime: roundMs(r.startTime),
    endTime: roundMs(resourceEndTime(r)),
    duration: roundMs(r.duration),
    transferSize: r.transferSize,
    encodedBodySize: r.encodedBodySize,
    decodedBodySize: r.decodedBodySize,
    initiatorType: r.initiatorType,
  };
}

export function analyseResources(rawEntries, origin = "") {
  const entries = rawEntries.map((entry) => entry?.class ? entry : normaliseResourceEntry(entry, origin));
  const byClass = {};
  for (const entry of entries) {
    const cls = entry.class;
    byClass[cls] ??= { count: 0, transferBytes: 0, decodedBytes: 0, totalDurationMs: 0, maxDurationMs: 0, firstStartMs: Infinity, lastEndMs: 0 };
    const bucket = byClass[cls];
    const end = resourceEndTime(entry);
    bucket.count++;
    bucket.transferBytes += entry.transferSize;
    bucket.decodedBytes += entry.decodedBodySize;
    bucket.totalDurationMs += entry.duration;
    bucket.maxDurationMs = Math.max(bucket.maxDurationMs, entry.duration);
    bucket.firstStartMs = Math.min(bucket.firstStartMs, entry.startTime);
    bucket.lastEndMs = Math.max(bucket.lastEndMs, end);
  }
  for (const bucket of Object.values(byClass)) {
    if (!Number.isFinite(bucket.firstStartMs)) bucket.firstStartMs = null;
    bucket.totalDurationMs = roundMs(bucket.totalDurationMs);
    bucket.maxDurationMs = roundMs(bucket.maxDurationMs);
    bucket.firstStartMs = roundMs(bucket.firstStartMs);
    bucket.lastEndMs = roundMs(bucket.lastEndMs);
  }
  const ends = entries.map(resourceEndTime);
  const viteEntries = entries.filter((entry) => entry.class === "vite-module");
  return {
    count: entries.length,
    totalTransferBytes: entries.reduce((sum, entry) => sum + entry.transferSize, 0),
    totalEncodedBytes: entries.reduce((sum, entry) => sum + entry.encodedBodySize, 0),
    totalDecodedBytes: entries.reduce((sum, entry) => sum + entry.decodedBodySize, 0),
    firstStartMs: entries.length ? roundMs(Math.min(...entries.map((entry) => entry.startTime))) : null,
    lastEndMs: entries.length ? roundMs(Math.max(...ends)) : null,
    byClass,
    viteModules: {
      count: viteEntries.length,
      transferBytes: viteEntries.reduce((sum, entry) => sum + entry.transferSize, 0),
      decodedBytes: viteEntries.reduce((sum, entry) => sum + entry.decodedBodySize, 0),
      firstStartMs: viteEntries.length ? roundMs(Math.min(...viteEntries.map((entry) => entry.startTime))) : null,
      lastEndMs: viteEntries.length ? roundMs(Math.max(...viteEntries.map(resourceEndTime))) : null,
    },
    slowestByDuration: entries.slice().sort((a, b) => b.duration - a.duration).slice(0, 15).map(resourceForReport),
    latestByEnd: entries.slice().sort((a, b) => resourceEndTime(b) - resourceEndTime(a)).slice(0, 15).map(resourceForReport),
    entries: entries.map(resourceForReport),
  };
}

/**
 * Greedy backwards temporal resource chain ending at the latest resource before a milestone.
 * This is NOT proof of causality: edges only mean that the predecessor completed before the next
 * resource started. In a waterfall it exposes serialised resource chains; heavily parallel resources
 * correctly do not form edges merely because they overlap.
 */
export function temporalResourceCriticalPath(entries, milestoneEndMs = Infinity, { toleranceMs = 1 } = {}) {
  const eligible = entries
    .filter((entry) => resourceEndTime(entry) <= milestoneEndMs + toleranceMs && entry.duration > 0)
    .sort((a, b) => resourceEndTime(a) - resourceEndTime(b));
  if (!eligible.length) return { endMs: null, spanMs: null, busyMs: 0, gapMs: null, chain: [], note: "temporal precedence only, not causal proof" };
  let current = eligible.reduce((latest, entry) => resourceEndTime(entry) > resourceEndTime(latest) ? entry : latest, eligible[0]);
  const reversed = [];
  const used = new Set();
  while (current && !used.has(current)) {
    used.add(current);
    reversed.push(current);
    let predecessor = null;
    for (const candidate of eligible) {
      if (used.has(candidate)) continue;
      if (resourceEndTime(candidate) <= current.startTime + toleranceMs
        && (!predecessor || resourceEndTime(candidate) > resourceEndTime(predecessor))) predecessor = candidate;
    }
    current = predecessor;
  }
  const chainEntries = reversed.reverse();
  let previousEnd = null;
  const chain = chainEntries.map((entry) => {
    const reported = resourceForReport(entry);
    reported.gapBeforeMs = previousEnd === null ? null : roundMs(Math.max(0, entry.startTime - previousEnd));
    previousEnd = resourceEndTime(entry);
    return reported;
  });
  const first = chainEntries[0];
  const last = chainEntries.at(-1);
  const busy = chainEntries.reduce((sum, entry) => sum + entry.duration, 0);
  const span = resourceEndTime(last) - first.startTime;
  return {
    endMs: roundMs(resourceEndTime(last)),
    spanMs: roundMs(span),
    busyMs: roundMs(busy),
    gapMs: roundMs(Math.max(0, span - busy)),
    chain,
    note: "temporal precedence only, not causal proof",
  };
}

/**
 * Builds the transformed Vite module graph by scanning literal imports. `fetchText` is injected so
 * unit tests can exercise the exact graph logic without a server. Keys are canonical URL paths.
 */
export async function buildModuleGraph(fetchText, entryKey = "/src/main.ts", { maxNodes = 300 } = {}) {
  const nodes = new Map();
  const queue = [entryKey];
  while (queue.length && nodes.size < maxNodes) {
    const key = queue.shift();
    if (nodes.has(key)) continue;
    const node = { key, imports: [], error: null, bytes: null };
    nodes.set(key, node);
    try {
      const source = await fetchText(key);
      node.bytes = source.length;
      for (const specifier of extractImportSpecifiers(source)) {
        const child = resolveModuleSpecifier(specifier, key);
        if (!child) continue;
        if (!node.imports.includes(child)) node.imports.push(child);
        if (!nodes.has(child) && !queue.includes(child)) queue.push(child);
      }
    } catch (error) {
      node.error = String(error?.message ?? error);
    }
  }
  return {
    entryKey,
    truncated: queue.length > 0,
    nodes: [...nodes.values()],
  };
}

/**
 * Finds the slowest dependency branch in the observed Vite module graph. This is a network/module
 * criticality path, not a JavaScript execution profile: importer completion cannot precede any
 * dependency completion, so at each node the dependency subtree with the latest end is critical.
 */
export function analyseModuleGraph(graph, resourceEntries) {
  const timings = new Map();
  for (const entry of resourceEntries) {
    const key = entry.moduleKey ?? moduleKeyFromUrl(entry.url ?? entry.path ?? "");
    if (!timings.has(key) || resourceEndTime(entry) > resourceEndTime(timings.get(key))) timings.set(key, entry);
  }
  const nodes = new Map((graph?.nodes ?? []).map((node) => [node.key, node]));
  const memo = new Map();
  const visiting = new Set();
  const endOf = (key) => {
    const timing = timings.get(key);
    return timing ? resourceEndTime(timing) : 0;
  };
  const subtreeEnd = (key) => {
    if (memo.has(key)) return memo.get(key);
    if (visiting.has(key)) return endOf(key);
    visiting.add(key);
    const node = nodes.get(key);
    let end = endOf(key);
    for (const child of node?.imports ?? []) end = Math.max(end, subtreeEnd(child));
    visiting.delete(key);
    memo.set(key, end);
    return end;
  };

  const entryKey = graph?.entryKey ?? "/src/main.ts";
  const criticalKeys = [];
  const missing = [];
  let cursor = entryKey;
  const seen = new Set();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    criticalKeys.push(cursor);
    const node = nodes.get(cursor);
    if (!node) {
      missing.push(cursor);
      break;
    }
    let best = null;
    let bestEnd = endOf(cursor);
    for (const child of node.imports) {
      const end = subtreeEnd(child);
      if (end > bestEnd + 0.01) {
        best = child;
        bestEnd = end;
      }
    }
    cursor = best;
  }

  const path = criticalKeys.map((key, index) => {
    const timing = timings.get(key);
    const node = nodes.get(key);
    return {
      key,
      depth: index,
      observed: !!timing,
      startTime: timing ? roundMs(timing.startTime) : null,
      endTime: timing ? roundMs(resourceEndTime(timing)) : null,
      duration: timing ? roundMs(timing.duration) : null,
      transferSize: timing?.transferSize ?? null,
      decodedBodySize: timing?.decodedBodySize ?? null,
      imports: node?.imports?.length ?? 0,
      fetchError: node?.error ?? null,
    };
  });
  const edges = (graph?.nodes ?? []).reduce((sum, node) => sum + node.imports.length, 0);
  const observedModuleCount = [...timings.keys()].filter(isViteModuleKey).length;
  const unobservedNodes = (graph?.nodes ?? []).filter((node) => !timings.has(node.key)).map((node) => node.key);
  return {
    entryKey,
    nodeCount: nodes.size,
    edgeCount: edges,
    truncated: !!graph?.truncated,
    observedModuleCount,
    unobservedNodeCount: unobservedNodes.length,
    unobservedNodes: unobservedNodes.slice(0, 30),
    criticalEndMs: roundMs(subtreeEnd(entryKey)),
    criticalPath: path,
  };
}

/** Clips long-task entries to a page-timeline interval and sums their overlap. */
export function summariseLongTasks(entries = [], endMs = Infinity, startMs = 0) {
  const clipped = [];
  for (const entry of entries) {
    const start = numberOrZero(entry.startTime);
    const duration = numberOrZero(entry.duration);
    const end = start + duration;
    const overlap = Math.max(0, Math.min(end, endMs) - Math.max(startMs, start));
    if (overlap <= 0) continue;
    clipped.push({
      startTime: roundMs(start),
      endTime: roundMs(end),
      duration: roundMs(duration),
      overlapMs: roundMs(overlap),
      name: entry.name ?? "longtask",
      attribution: entry.attribution ?? [],
    });
  }
  return {
    count: clipped.length,
    totalMs: roundMs(clipped.reduce((sum, entry) => sum + entry.overlapMs, 0)),
    maxMs: roundMs(clipped.reduce((max, entry) => Math.max(max, entry.duration), 0)),
    entries: clipped.slice(0, 100),
    truncated: clipped.length > 100,
  };
}

export function diffCdpMetrics(before = {}, after = {}) {
  const seconds = (name) => Math.max(0, numberOrZero(after[name]) - numberOrZero(before[name])) * 1000;
  const taskMs = seconds("TaskDuration");
  const scriptMs = seconds("ScriptDuration");
  const layoutMs = seconds("LayoutDuration");
  const recalcStyleMs = seconds("RecalcStyleDuration");
  return {
    taskMs: roundMs(taskMs),
    scriptMs: roundMs(scriptMs),
    layoutMs: roundMs(layoutMs),
    recalcStyleMs: roundMs(recalcStyleMs),
    otherTaskMs: roundMs(Math.max(0, taskMs - scriptMs - layoutMs - recalcStyleMs)),
  };
}

/** Combines CDP cumulative task metrics, observed long tasks and wall time for one milestone. */
export function analyseMainThreadWindow({ beforeMetrics, afterMetrics, longTasks, milestonePageMs, wallMs, startPageMs = 0 }) {
  const cdp = beforeMetrics && afterMetrics ? diffCdpMetrics(beforeMetrics, afterMetrics) : null;
  const tasks = summariseLongTasks(longTasks, milestonePageMs ?? Infinity, startPageMs);
  return {
    wallMs: roundMs(wallMs),
    cdp,
    longTasks: {
      count: tasks.count,
      totalMs: tasks.totalMs,
      maxMs: tasks.maxMs,
      shareOfWall: Number.isFinite(wallMs) && wallMs > 0 ? roundMs(tasks.totalMs / wallMs) : null,
    },
    // This is deliberately not called "idle": short tasks, raster/GPU hand-off, IPC and browser
    // work are outside CDP TaskDuration. It is the part of wall time not explained as main-thread task time.
    waitingOrNonMainThreadMs: cdp && Number.isFinite(wallMs) ? roundMs(Math.max(0, wallMs - cdp.taskMs)) : null,
  };
}

export function inferMainModuleStartMs(statusHiddenPageMs, visibleTotalMs) {
  return Number.isFinite(statusHiddenPageMs) && Number.isFinite(visibleTotalMs)
    ? roundMs(statusHiddenPageMs - visibleTotalMs)
    : null;
}

/** Decomposes external visible time into browser-navigation overhead + pre-module time + in-module load. */
export function decomposeVisibleTime({ timeOriginAfterGotoStartMs, inferredMainModuleStartMs, visibleTotalMs, statusHiddenWallMs }) {
  const components = [timeOriginAfterGotoStartMs, inferredMainModuleStartMs, visibleTotalMs];
  if (!components.every(Number.isFinite) || !Number.isFinite(statusHiddenWallMs)) return null;
  const reconstructed = components.reduce((sum, value) => sum + value, 0);
  return {
    navigationToGotoMs: roundMs(timeOriginAfterGotoStartMs),
    preMainModuleMs: roundMs(inferredMainModuleStartMs),
    inMainModuleVisibleTotalMs: roundMs(visibleTotalMs),
    reconstructedMs: roundMs(reconstructed),
    residualMs: roundMs(statusHiddenWallMs - reconstructed),
  };
}

export function summariseNumbers(values) {
  const finite = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!finite.length) return { count: 0, min: null, median: null, max: null, mean: null };
  const mid = Math.floor(finite.length / 2);
  const median = finite.length % 2 ? finite[mid] : (finite[mid - 1] + finite[mid]) / 2;
  return {
    count: finite.length,
    min: roundMs(finite[0]),
    median: roundMs(median),
    max: roundMs(finite.at(-1)),
    mean: roundMs(finite.reduce((sum, value) => sum + value, 0) / finite.length),
  };
}

/** Small aggregate used at the top level so optimisation iterations can compare runs quickly. */
export function summariseLoadRuns(runs) {
  const value = (run, path) => path.split(".").reduce((object, key) => object?.[key], run);
  const successful = runs.filter((run) => run?.ok !== false && Number.isFinite(value(run, "wallMs.statusHidden")));
  return {
    runs: runs.length,
    successful: successful.length,
    externalStatusHiddenMs: summariseNumbers(runs.map((run) => value(run, "wallMs.statusHidden"))),
    externalStatusHiddenObservedMs: summariseNumbers(runs.map((run) => value(run, "wallMs.statusHiddenObserved"))),
    externalStatusHiddenNextFrameMs: summariseNumbers(runs.map((run) => value(run, "wallMs.statusHiddenNextFrame"))),
    serverStartToStatusHiddenMs: summariseNumbers(runs.map((run) => value(run, "wallMs.serverStartToStatusHidden"))),
    serverStartToStatusHiddenNextFrameMs: summariseNumbers(runs.map((run) => value(run, "wallMs.serverStartToStatusHiddenNextFrame"))),
    internalVisibleTotalMs: summariseNumbers(runs.map((run) => value(run, "internalLoad.visibleTotalMs"))),
    externalReadyMs: summariseNumbers(runs.map((run) => value(run, "wallMs.ready"))),
    serverStartToReadyMs: summariseNumbers(runs.map((run) => value(run, "wallMs.serverStartToReady"))),
    preMainModuleMs: summariseNumbers(runs.map((run) => value(run, "pageMs.inferredMainModuleStart"))),
    longTaskToVisibleMs: summariseNumbers(runs.map((run) => value(run, "mainThread.toStatusHidden.longTasks.totalMs"))),
  };
}

/** Aggregates a Chrome CPU sampling profile by self time, preserving the existing --profile workflow. */
export function analyseCpuProfile(profile) {
  if (!profile?.nodes || !profile?.samples || !profile?.timeDeltas) return null;
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const self = new Map();
  profile.samples.forEach((id, index) => {
    const node = byId.get(id);
    if (!node) return;
    const frame = node.callFrame;
    const file = (frame.url || "(anonymous)").split("/").pop().split("?")[0] || "(anonymous)";
    const key = `${frame.functionName || "(anon)"} ${file}:${frame.lineNumber}`;
    self.set(key, (self.get(key) ?? 0) + numberOrZero(profile.timeDeltas[index]) / 1000);
  });
  const byFile = new Map();
  for (const [key, value] of self) {
    const file = key.split(" ").slice(1).join(" ").split(":")[0] || key;
    byFile.set(file, (byFile.get(file) ?? 0) + value);
  }
  const entry = ([name, ms]) => ({ name, selfMs: roundMs(ms) });
  return {
    topSelf: [...self].sort((a, b) => b[1] - a[1]).slice(0, 30).map(entry),
    selfByFile: [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 15).map(entry),
  };
}
