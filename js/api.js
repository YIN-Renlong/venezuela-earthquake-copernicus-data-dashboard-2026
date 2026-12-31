"use strict";

import {
  COPERNICUS_API_URL,
  COPERNICUS_CACHE_TTL_MS,
  COPERNICUS_MANIFEST_CACHE_KEY,
} from "./config.js";

import {
  clearForceRefreshUrlParam,
  formatBytesForProgress,
  isForceRefreshRequested,
} from "./utils.js";

const JSON_DOCUMENT_MEMORY_CACHE = new Map();
const SNAPSHOT_URL = new URL("../data/emsr884-manifest.json", import.meta.url);
let fallback = null;

let apiUiHandlers = {
  showStatusProgress: () => {},
};

export function setApiUiHandlers(handlers = {}) {
  apiUiHandlers = {
    ...apiUiHandlers,
    ...handlers,
  };
}

export function isJsonDocumentMemoryCached(url) {
  return JSON_DOCUMENT_MEMORY_CACHE.has(String(url || "").trim());
}

export function isPotentiallyLargeCopernicusLayer(kind, url) {
  const text = `${kind || ""} ${url || ""}`.toLowerCase();

  return (
    kind === "groundMovementA" ||
    text.includes("groundmovement") ||
    text.includes("ground_movement") ||
    text.includes("ground-movement") ||
    text.includes("grm_product")
  );
}

// Never let an empty response or a partial activation replace the original AOIs.
export function isUsableManifest(manifest) {
  const activation = manifest?.results?.[0];
  const aois = activation?.aois;
  if (activation?.code !== "EMSR884" || manifest.results.length !== 1 || !Array.isArray(aois)) {
    return false;
  }

  const numbers = new Set();
  for (const aoi of aois) {
    if (!Number.isInteger(aoi?.number) || numbers.has(aoi.number) ||
        !aoi.name || !aoi.extent || !Array.isArray(aoi.products) || !aoi.products.length) {
      return false;
    }
    if (aoi.products.some((product) =>
      !product?.version?.statusCode ||
      !Array.isArray(product.layers) || product.layers.some(layer => !layer?.name) ||
      !Array.isArray(product.images) || product.images.some(image => !image)
    )) return false;
    numbers.add(aoi.number);
  }
  for (let number = 0; number <= 12; number++) {
    if (!numbers.has(number)) return false;
  }
  return true;
}

async function getFallbackManifest(cached) {
  // Prefer the closed activation to a browser cache from the response phase.
  let snapshot;
  try {
    snapshot = await fetchJsonDocument(SNAPSHOT_URL, "EMSR884 snapshot", {
      fetchCache: "default",
    });
    if (!isUsableManifest(snapshot) || !Number.isFinite(Date.parse(snapshot.snapshotDate))) {
      throw new Error("Invalid EMSR884 snapshot.");
    }
  } catch (error) {
    if (!cached) throw error;
    console.warn("Could not load the EMSR884 snapshot:", error);
    snapshot = null;
  }

  if (cached && (!snapshot || Date.parse(cached.checkedAt) > Date.parse(snapshot.snapshotDate))) {
    return {
      manifest: cached.manifest,
      checkedAt: cached.checkedAt,
      fromCache: true,
      stale: true,
      cacheAgeMs: Date.now() - Date.parse(cached.checkedAt),
    };
  }

  return { manifest: snapshot, snapshotDate: snapshot.snapshotDate };
}

export async function getCachedCopernicusManifest() {
  const now = Date.now();
  const cached = readCachedManifest();
  const forceRefresh = isForceRefreshRequested();

  if (!forceRefresh && cached && cached.expiresAt > now) {
    return {
      manifest: cached.manifest,
      checkedAt: cached.checkedAt,
      fromCache: true,
      stale: false,
      cacheAgeMs: now - new Date(cached.checkedAt).getTime(),
    };
  }

  // Don't repeat a blocked cross-origin request on every city change.
  if (!forceRefresh && fallback?.expiresAt > now) return fallback.info;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const manifest = await fetchJsonDocument(COPERNICUS_API_URL, "Copernicus manifest", {
      signal: controller.signal,
    });
    if (!isUsableManifest(manifest)) throw new Error("Incomplete EMSR884 manifest.");
    fallback = null;
    const checkedAt = new Date().toISOString();

    writeCachedManifest({
      manifest,
      checkedAt,
      expiresAt: now + COPERNICUS_CACHE_TTL_MS,
    });

    return {
      manifest,
      checkedAt,
      fromCache: false,
      stale: false,
      cacheAgeMs: 0,
    };
  } catch (error) {
    console.warn("Live EMSR884 manifest unavailable, using saved metadata:", error);
    const info = await getFallbackManifest(cached);
    fallback = { info, expiresAt: now + COPERNICUS_CACHE_TTL_MS };
    return info;
  } finally {
    clearTimeout(timeout);
    clearForceRefreshUrlParam();
  }
}

export function readCachedManifest() {
  try {
    const raw = window.localStorage.getItem(COPERNICUS_MANIFEST_CACHE_KEY);

    if (!raw) {
      return null;
    }

    const parsed = JSON.parse(raw);

    if (!isUsableManifest(parsed?.manifest) || !Number.isFinite(Date.parse(parsed.checkedAt)) ||
        !Number.isFinite(parsed.expiresAt)) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

export function writeCachedManifest(payload) {
  try {
    window.localStorage.setItem(COPERNICUS_MANIFEST_CACHE_KEY, JSON.stringify(payload));
  } catch (error) {
    console.warn("Could not write Copernicus manifest cache:", error);
  }
}

export function forceRefreshCopernicusData() {
  try {
    window.localStorage.removeItem(COPERNICUS_MANIFEST_CACHE_KEY);
  } catch {
    // Ignore localStorage errors.
  }

  window.location.reload();
}

function shouldReportDownloadProgress(requestUrl, label, options = {}) {
  if (options.reportProgress === false) {
    return false;
  }

  if (options.reportProgress === true) {
    return true;
  }

  const text = `${label || ""} ${requestUrl || ""}`.toLowerCase();

  return (
    text.includes("groundmovement") ||
    text.includes("ground_movement") ||
    text.includes("ground-movement") ||
    text.includes("grm_product")
  );
}

async function readResponseTextWithProgress(response) {
  const totalHeader = response.headers.get("content-length");
  const totalBytes = Number(totalHeader);
  const hasTotal = Number.isFinite(totalBytes) && totalBytes > 0;

  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();

    if (hasTotal) {
      apiUiHandlers.showStatusProgress(
        100,
        `100% · ${formatBytesForProgress(totalBytes)} / ${formatBytesForProgress(totalBytes)}`
      );
    }

    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let receivedBytes = 0;
  let lastUiUpdate = 0;

  if (hasTotal) {
    apiUiHandlers.showStatusProgress(
      0,
      `0% · 0 B / ${formatBytesForProgress(totalBytes)}`
    );
  } else {
    apiUiHandlers.showStatusProgress(null, "0 B");
  }

  while (true) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    if (value) {
      chunks.push(value);
      receivedBytes += value.byteLength || value.length || 0;
    }

    const now = performance.now();

    if (now - lastUiUpdate >= 120) {
      lastUiUpdate = now;

      if (hasTotal) {
        const percent = Math.max(0, Math.min(100, (receivedBytes / totalBytes) * 100));
        apiUiHandlers.showStatusProgress(
          percent,
          `${Math.round(percent)}% · ${formatBytesForProgress(receivedBytes)} / ${formatBytesForProgress(totalBytes)}`
        );
      } else {
        apiUiHandlers.showStatusProgress(null, `${formatBytesForProgress(receivedBytes)}`);
      }
    }
  }

  if (hasTotal) {
    apiUiHandlers.showStatusProgress(
      100,
      `100% · ${formatBytesForProgress(receivedBytes)} / ${formatBytesForProgress(totalBytes)}`
    );
  } else {
    apiUiHandlers.showStatusProgress(null, `${formatBytesForProgress(receivedBytes)}`);
  }

  return await new Blob(chunks, {
    type: response.headers.get("content-type") || "application/json",
  }).text();
}

export async function fetchJsonDocument(url, label, options = {}) {
  const requestUrl = String(url || "").trim();

  if (!requestUrl) {
    throw new Error(`${label} URL is empty.`);
  }

  const cacheDocument = Boolean(options.cacheDocument);
  const cacheKey = requestUrl;

  if (cacheDocument && JSON_DOCUMENT_MEMORY_CACHE.has(cacheKey)) {
    console.info(`${label}: using in-memory cached JSON document.`);
    return JSON_DOCUMENT_MEMORY_CACHE.get(cacheKey);
  }

  const task = (async () => {
    const response = await fetch(requestUrl, {
      method: "GET",
      mode: "cors",
      signal: options.signal,
      cache: options.fetchCache || (cacheDocument ? "force-cache" : "no-store"),
      headers: {
        Accept: "application/json, application/geo+json, application/tilejson, */*",
      },
    });

    if (!response.ok) {
      throw new Error(`${label} HTTP ${response.status}: ${requestUrl}`);
    }

    const reportProgress = shouldReportDownloadProgress(requestUrl, label, options);

    const text = reportProgress
      ? await readResponseTextWithProgress(response)
      : await response.text();

    try {
      return JSON.parse(text);
    } catch {
      console.error(`${label} was not valid JSON. First 300 chars:`, text.slice(0, 300));
      throw new Error(`${label} is not valid JSON: ${requestUrl}`);
    }
  })();

  if (cacheDocument) {
    JSON_DOCUMENT_MEMORY_CACHE.set(cacheKey, task);

    try {
      return await task;
    } catch (error) {
      if (JSON_DOCUMENT_MEMORY_CACHE.get(cacheKey) === task) {
        JSON_DOCUMENT_MEMORY_CACHE.delete(cacheKey);
      }

      throw error;
    }
  }

  return task;
}
