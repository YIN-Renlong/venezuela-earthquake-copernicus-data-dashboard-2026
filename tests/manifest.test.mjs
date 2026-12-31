import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { isUsableManifest } from "../js/api.js";
import { COPERNICUS_API_URL } from "../js/config.js";
import {
  chooseAoiProduct, extractCogLayersFromProduct, extractLayerUrlsFromProduct,
  getAllAois, getSelectedProductsForAoi,
} from "../js/copernicus.js";
import { state } from "../js/state.js";
import { renderAoiList } from "../js/ui.js";

const path = new URL("../data/emsr884-manifest.json", import.meta.url);
const snapshot = JSON.parse(await readFile(path, "utf8"));
const live = { results: snapshot.results };

test("the archive retains all original areas, assessments and source images", () => {
  assert.equal(snapshot.source, COPERNICUS_API_URL);
  assert.ok(isUsableManifest(snapshot));
  const aois = getAllAois(snapshot);
  assert.deepEqual(aois.map(a => a.name), [
    "Central Coastal Venezuela", "Petare", "Caracas", "Antimano", "Maracay",
    "Santa Cruz", "Moron", "Puerto Cabello", "San Felipe", "Valencia",
    "Guacara", "Villa de Cura", "Caraballeda",
  ]);
  const products = aois.flatMap(a => a.products);
  assert.equal(products.length, 21);
  for (const product of products) {
    if (product.version.statusCode === "F") {
      assert.ok(Object.keys(extractLayerUrlsFromProduct(product)).length);
    } else {
      assert.equal(product.version.statusCode, "N");
      assert.ok(extractCogLayersFromProduct(product, snapshot).length);
    }
  }

  state.els.aoiList = {};
  for (const lang of ["es", "en", "it", "zh"]) {
    state.currentLang = lang;
    renderAoiList(aois);
    const cards = state.els.aoiList.innerHTML;
    assert.equal(cards.match(/data-aoi-number=/g).length, 13);
    assert.equal(cards.match(/aria-disabled="false"/g).length, 13);
    for (const aoi of aois) assert.ok(cards.includes(aoi.name));
  }
});

test("Caraballeda opens on Monitoring 1 and still allows other products", t => {
  const aois = getAllAois(snapshot);
  const caraballeda = aois.find(aoi => aoi.number === 12);
  const previous = { ...state };
  t.after(() => Object.assign(state, previous));
  state.els = { aoiList: {} };
  state.selectedAoiNumber = 12;
  state.selectedProductKey = "";
  const selectedIds = () => getSelectedProductsForAoi(caraballeda).map(p => p.id);

  assert.equal(chooseAoiProduct(caraballeda).id, 2618);
  assert.deepEqual(selectedIds(), [2618]);
  renderAoiList(aois);
  const cards = state.els.aoiList.innerHTML;
  assert.match(cards, /12 Caraballeda<\/strong>\s*<small>Grading Monitoring 1/);
  assert.match(cards, /data-product-key="2618"\s+checked/);
  assert.doesNotMatch(cards, /data-product-key="2625"\s+checked/);

  state.selectedProductKey = "2625";
  assert.deepEqual(selectedIds(), [2625]);
  state.selectedProductKey = "2618,2625";
  assert.deepEqual(selectedIds().sort(), [2618, 2625]);
  state.selectedProductKey = "unknown";
  assert.deepEqual(selectedIds(), [2618]);

  const withoutFirst = caraballeda.products.filter(p => p.id !== 2618);
  assert.equal(chooseAoiProduct({ ...caraballeda, products: withoutFirst }).id, 2625);
  assert.equal(chooseAoiProduct({ ...caraballeda, number: 13 }).id, 2625);
});

test("missing, duplicate or malformed entries cannot overwrite the directory", () => {
  for (const mutate of [
    a => a.shift(),
    a => { a[2].number = 1; },
    a => { a[6].products[0].layers = {}; },
    a => { a[1].products = []; },
  ]) {
    const candidate = structuredClone(live);
    mutate(candidate.results[0].aois);
    assert.equal(isUsableManifest(candidate), false);
  }
});

// Give each case a fresh page cache. No network or browser storage is required.
async function setup(t, liveResponse, stored = null) {
  const calls = [];
  const storage = {
    getItem: () => JSON.stringify(stored),
    setItem: (_, value) => { stored = JSON.parse(value); },
  };
  globalThis.window = { location: { search: "" }, localStorage: storage };
  t.after(() => { delete globalThis.window; });
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(url);
    if (url === COPERNICUS_API_URL) return liveResponse(options);
    assert.equal(url, path.href);
    return Response.json(snapshot);
  });
  const api = await import(`../js/api.js?case=${encodeURIComponent(t.name)}`);
  return { calls, load: api.getCachedCopernicusManifest, storage };
}

test("a valid live response is preferred and cached", async t => {
  const { load, calls } = await setup(t, () => Response.json(live));
  assert.equal((await load()).fromCache, false);
  assert.equal((await load()).fromCache, true);
  assert.deepEqual(calls, [COPERNICUS_API_URL]);
});

test("a blocked cross-origin fetch needs no previous visit or repeated requests", async t => {
  const { load, calls, storage } = await setup(t, () => { throw new TypeError("Failed to fetch"); });
  const first = await load();
  assert.equal(first.snapshotDate, snapshot.snapshotDate);
  assert.equal(first.checkedAt, undefined);
  assert.equal(getAllAois(first.manifest).length, 13);
  assert.equal((await load()).snapshotDate, snapshot.snapshotDate);
  assert.equal(storage.getItem(), "null");
  assert.deepEqual(calls, [COPERNICUS_API_URL, path.href]);
});

test("an empty API result and a partial cache both fall back to the archive", async t => {
  const partial = { manifest: { results: [] }, checkedAt: new Date().toISOString(), expiresAt: Date.now() + 60000 };
  const { load } = await setup(t, () => Response.json({ results: [] }), partial);
  assert.equal((await load()).snapshotDate, snapshot.snapshotDate);
});

test("a stalled request times out and the directory remains available", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { load } = await setup(t, ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const result = load();
  t.mock.timers.tick(5000);
  assert.equal((await result).snapshotDate, snapshot.snapshotDate);
});
