// Run using Node inside the application container with only internal Docker networks.
import assert from "node:assert/strict";
const base = "http://127.0.0.1:8080";
async function get(path) {
  const response = await fetch(base + path);
  assert.equal(response.status, 200, path);
  return response;
}
const html = await (await get("/")).text();
assert.match(html, /connect-src 'self'/);
const js = html.match(/src="(\/assets\/[^"]+\.js)"/)[1];
assert.match((await get(js)).headers.get("content-type"), /javascript/);
assert.match((await get("/cesium/Assets/approximateTerrainHeights.json")).headers.get("content-type"), /json/);
assert.equal((await (await get("/api/v1/health")).json()).status, "ok");
const areas = await (await get("/api/v1/simulation-areas")).json();
const area = areas.find(a => a.is_active && a.is_fixed);
assert.equal(area.dataset_id, "copernicus-s2-israel");
const dataset = "/api/v1/datasets/" + area.dataset_id;
const tile = "/10/1223/332";
const heights = new Float32Array(await (await get(dataset + "/terrain" + tile)).arrayBuffer());
assert.equal(heights.length, 65 * 65);
assert.ok(heights.some(h => Number.isFinite(h) && h > 1));
const image = await get(dataset + "/imagery" + tile + ".png");
assert.match(image.headers.get("content-type"), /^image\//);
assert.ok((await image.arrayBuffer()).byteLength > 1024);
console.log("Offline UI, Cesium assets, MongoDB, fixed area, elevation and imagery passed.");
