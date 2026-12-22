// Crop Fingerprints: a debugging tool for comparing Sentinel-2 NDVI time series with USDA crop types, pixel by pixel.
import { Map, View } from 'ol';
import { useGeographic } from 'ol/proj';
import { register as registerProj4 } from 'ol/proj/proj4';
import { boundingExtent } from 'ol/extent';
import ImageLayer from 'ol/layer/Image';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';
import ImageCanvas from 'ol/source/ImageCanvas';
import Feature from 'ol/Feature';
import Polygon from 'ol/geom/Polygon';
import { Stroke, Style } from 'ol/style';
import { apply } from 'ol-mapbox-style';
import proj4 from 'proj4';
import * as zarr from 'zarrita';

useGeographic();

const BUCKET = 'https://storage.googleapis.com/restor-datacube';
// Any area built by the build-aoi-datacubes skill: ?site=slug
const SITE = new URLSearchParams(location.search).get('site') || 'star-of-the-west';
const NDVI_URL = `${BUCKET}/sentinel2_ndvi/${SITE}_timeseries.zarr`;
const CROP_URL = `${BUCKET}/crops/${SITE}_timeseries.zarr`;
const BASEMAP = 'https://api.maptiler.com/maps/satellite/style.json?key=67VOA297U9cciigsJVvm';
const DAY = 86400000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const YEAR_COLOURS = ['#6b9b5e', '#4a7fb5', '#c9852f', '#8a4ab5', '#c94f63', '#2fa89c', '#7a6a4f', '#d4b200', '#3b3b98', '#e0559a', '#1b7f4d', '#d1495b'];

// The Cropland Data Layer is in CONUS Albers; the NDVI cube is in a UTM zone.
proj4.defs('EPSG:5070', '+proj=aea +lat_0=23 +lon_0=-96 +lat_1=29.5 +lat_2=45.5 +x_0=0 +y_0=0 +datum=NAD83 +units=m +no_defs');
function registerCrs(crs) {
    const utm = crs.match(/^EPSG:32([67])(\d\d)$/);
    if (utm) proj4.defs(crs, `+proj=utm +zone=${Number(utm[2])}${utm[1] === '7' ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`);
    registerProj4(proj4);
}
registerCrs('EPSG:5070');

// ---- State ------------------------------------------------------------------------
let ndvi = null;   // { data, nt, ny, nx, x, y, crs, dates, cloud }
let crop = null;   // { data, nt, ny, nx, x, y, crs, years, classes }
let layerMode = 'crop';
let dateIndex = 0; // index into ndvi.dates
let yearIndex = 0; // index into crop.years
let pixel = null;  // { lon, lat, ni, nj, ci, cj }
let view = 'years'; // chart: 'years' (overlaid) or 'timeline'
let hotYear = null; // year highlighted on the chart
const hiddenYears = new Set();
let maxCloud = 12;

// ---- Loading ----------------------------------------------------------------------
// Chunks are kept in IndexedDB (the same database as the yield tool, so an already downloaded cube is reused). The store's
// .zmetadata is always fetched; when its Last-Modified changes, that store's cached chunks are dropped.
const dbPromise = new Promise((resolve) => {
    const req = indexedDB.open('datacube-chunk-cache-v1', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('chunks');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
});
const idb = (db, mode, run) => new Promise((resolve) => {
    const tx = db.transaction('chunks', mode);
    const req = run(tx.objectStore('chunks'));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = tx.onabort = () => resolve(undefined);
});
function cachingFetch(storeUrl, onRequest) {
    return async (request) => {
        const db = await dbPromise;
        const isMeta = request.url.endsWith('.zmetadata');
        const key = `chunk::${storeUrl}::${request.url}::${request.headers.get('Range') || ''}`;
        if (db && !isMeta) {
            const hit = await idb(db, 'readonly', (s) => s.get(key));
            if (hit) { onRequest(); return new Response(hit, { status: 200 }); }
        }
        const response = await fetch(request);
        onRequest();
        if (!response.ok) return response;
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (db && isMeta) {
            const modified = response.headers.get('Last-Modified');
            const stampKey = `last-modified::${storeUrl}`;
            if (modified && (await idb(db, 'readonly', (s) => s.get(stampKey))) !== modified) {
                await idb(db, 'readwrite', (s) => s.delete(IDBKeyRange.bound(`chunk::${storeUrl}::`, `chunk::${storeUrl}::\uffff`)));
                await idb(db, 'readwrite', (s) => s.put(modified, stampKey));
            }
        } else if (db) {
            idb(db, 'readwrite', (s) => s.put(bytes, key));
        }
        return new Response(bytes, { status: response.status });
    };
}

async function openCube(url, variable, onProgress) {
    let total = 0, done = 0;
    const raw = new zarr.FetchStore(url, { fetch: cachingFetch(url, () => { done++; if (total) onProgress(Math.min(100, Math.round(100 * done / total))); }) });
    const root = await zarr.open(await zarr.withMaybeConsolidatedMetadata(raw), { kind: 'group' });
    const nodes = await Promise.all([variable, 'x', 'y', 'time'].map((n) => zarr.open(root.resolve(n), { kind: 'array' })));
    total = done + nodes.reduce((sum, a) => sum + a.shape.reduce((n, d, i) => n * Math.ceil(d / a.chunks[i]), 1), 0);
    const [values, x, y, time] = await Promise.all(nodes.map((a) => zarr.get(a)));
    const [nt, ny, nx] = values.shape;
    return { data: values.data, nt, ny, nx, x: x.data, y: y.data, crs: nodes[0].attrs.crs, attrs: nodes[0].attrs, time: time.data, timeUnits: nodes[3].attrs.units };
}

function loadError(id, name, e) {
    console.error(e);
    document.getElementById(id).textContent = `${name} failed to load: ${e.message}. Reload to try again.`;
}

async function loadCrop() {
    const cube = await openCube(CROP_URL, 'crop', () => {});
    cube.years = Array.from(cube.time, Number);
    cube.classes = cube.attrs.classes;
    registerCrs(cube.crs);
    crop = cube;
    yearIndex = cube.years.length - 1;
    document.getElementById('load-crop').textContent = `Crop types: ${cube.years[0]}–${cube.years.at(-1)} ✓`;
    renderLayer();
    renderPanel();
}

async function loadNdvi() {
    const status = document.getElementById('load-ndvi');
    const cube = await openCube(NDVI_URL, 'ndvi', (pct) => { status.textContent = `NDVI cube: loading… ${pct}%`; });
    const m = cube.timeUnits.match(/^(days|hours|minutes|seconds)\s+since\s+(.+)$/i);
    const unit = { days: DAY, hours: 3600000, minutes: 60000, seconds: 1000 }[m[1].toLowerCase()];
    const origin = Date.parse(m[2].trim().replace(' ', 'T') + 'Z');
    cube.dates = Array.from(cube.time, (v) => new Date(origin + Number(v) * unit));
    // Cloud score per scene: share of masked pixels relative to the clearest scene.
    const n = cube.ny * cube.nx;
    const valid = new Float64Array(cube.nt);
    for (let t = 0; t < cube.nt; t++) {
        let c = 0;
        for (let i = t * n, end = i + n; i < end; i++) if (cube.data[i] === cube.data[i]) c++;
        valid[t] = c;
    }
    const best = valid.reduce((a, b) => Math.max(a, b), 0);
    cube.cloud = Array.from(valid, (v) => 100 * (1 - v / best));
    registerCrs(cube.crs);
    ndvi = cube;
    dateIndex = clearDates().at(-1) ?? 0;
    status.textContent = `NDVI cube: ${cube.nt} scenes ✓`;
    setTimeout(() => { document.getElementById('loading').hidden = true; }, 2500);
    if (pixel) selectPixel(pixel.lon, pixel.lat);
    renderLayer();
}

const clearDates = () => (ndvi ? ndvi.dates.map((_, t) => t).filter((t) => ndvi.cloud[t] <= maxCloud) : []);

// ---- Map --------------------------------------------------------------------------
const outline = new VectorSource();
const marker = new VectorSource();
let raster = null; // { canvas, extent } in the source CRS
const rasterSources = {};
const rasterLayer = new ImageLayer({ zIndex: 10, opacity: 0.8 });
const map = new Map({
    target: 'map',
    layers: [
        rasterLayer,
        new VectorLayer({ source: outline, zIndex: 11, style: new Style({ stroke: new Stroke({ color: '#fff', width: 2 }) }) }),
        new VectorLayer({
            source: marker, zIndex: 12,
            style: [new Style({ stroke: new Stroke({ color: '#000', width: 4 }) }), new Style({ stroke: new Stroke({ color: '#fff', width: 2 }) })],
        }),
    ],
    view: new View({ center: [-83.6467, 43.337], zoom: 12.4 }),
});
apply(map, BASEMAP).catch((e) => console.error('Basemap failed to load:', e));

// A square of side `size` metres centred on (X, Y) in `crs`, as a lon/lat ring.
function ring(crs, x0, y0, x1, y1) {
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]].map((p) => proj4(crs, 'EPSG:4326', p));
}

// The outline of the area the NDVI cube covers (drawn from the slightly larger crop clip until the NDVI cube is in).
function drawOutline(cube) {
    const hx = Math.abs(cube.x[1] - cube.x[0]) / 2, hy = Math.abs(cube.y[1] - cube.y[0]) / 2;
    const r = ring(cube.crs, Math.min(cube.x[0], cube.x.at(-1)) - hx, Math.min(cube.y[0], cube.y.at(-1)) - hy,
        Math.max(cube.x[0], cube.x.at(-1)) + hx, Math.max(cube.y[0], cube.y.at(-1)) + hy);
    outline.clear();
    outline.addFeature(new Feature(new Polygon([r])));
    return boundingExtent(r);
}

function sourceFor(crs) {
    rasterSources[crs] ||= new ImageCanvas({
        projection: crs,
        ratio: 1,
        interpolate: false, // show the pixels as they are
        canvasFunction: (extent, resolution, pixelRatio, size) => {
            const canvas = document.createElement('canvas');
            [canvas.width, canvas.height] = size;
            if (!raster) return canvas;
            const [x0, y0, x1, y1] = raster.extent;
            const sx = size[0] / (extent[2] - extent[0]), sy = size[1] / (extent[3] - extent[1]);
            const ctx = canvas.getContext('2d');
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(raster.canvas, (x0 - extent[0]) * sx, (extent[3] - y1) * sy, (x1 - x0) * sx, (y1 - y0) * sy);
            return canvas;
        },
    });
    return rasterSources[crs];
}

// Paints slice t of a cube. Both cubes are stored north-up (y descending, x ascending).
function paint(cube, t, colour) {
    cube.canvas ||= Object.assign(document.createElement('canvas'), { width: cube.nx, height: cube.ny });
    const ctx = cube.canvas.getContext('2d');
    const image = ctx.createImageData(cube.nx, cube.ny);
    const pixels = new Uint32Array(image.data.buffer);
    const base = t * cube.nx * cube.ny;
    for (let i = 0; i < pixels.length; i++) pixels[i] = colour(cube.data[base + i]);
    ctx.putImageData(image, 0, 0);
    const hx = Math.abs(cube.x[1] - cube.x[0]) / 2, hy = Math.abs(cube.y[1] - cube.y[0]) / 2;
    raster = { canvas: cube.canvas, extent: [cube.x[0] - hx, cube.y.at(-1) - hy, cube.x.at(-1) + hx, cube.y[0] + hy] };
    const source = sourceFor(cube.crs);
    if (rasterLayer.getSource() !== source) rasterLayer.setSource(source);
    source.changed();
}

// NDVI colours: ColorBrewer RdYlGn from -0.2 to 1, as in the yield tool.
const RAMP = ['#a50026', '#d73027', '#f46d43', '#fdae61', '#fee08b', '#ffffbf', '#d9ef8b', '#a6d96a', '#66bd63', '#1a9850', '#006837'];
const abgr = (hex) => (0xff000000 | (parseInt(hex.slice(5, 7), 16) << 16) | (parseInt(hex.slice(3, 5), 16) << 8) | parseInt(hex.slice(1, 3), 16)) >>> 0;
const LUT = Uint32Array.from({ length: 1024 }, (_, k) => {
    const s = (k / 1023) * (RAMP.length - 1), i = Math.min(Math.floor(s), RAMP.length - 2), f = s - i;
    const mix = (o) => Math.round(parseInt(RAMP[i].slice(o, o + 2), 16) * (1 - f) + parseInt(RAMP[i + 1].slice(o, o + 2), 16) * f);
    return (0xff000000 | (mix(5) << 16) | (mix(3) << 8) | mix(1)) >>> 0;
});
const ndviColour = (v) => (v !== v ? 0 : LUT[Math.max(0, Math.min(1023, ((v + 0.2) / 1.2 * 1023) | 0))]);

const cropInfo = (code) => {
    const c = crop.classes[code];
    return c ? { name: c[0], colour: c[1] } : { name: 'No data', colour: '#cccccc' };
};
const fmtDate = (d) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function renderLayer() {
    const label = document.getElementById('layer-label');
    const step = document.getElementById('step');
    const legend = document.getElementById('legend');
    legend.hidden = true;
    rasterLayer.setVisible(layerMode !== 'none');
    step.disabled = layerMode === 'none';
    if (layerMode === 'none') { label.textContent = ''; return; }
    if (layerMode === 'ndvi') {
        if (!ndvi) { rasterLayer.setVisible(false); label.textContent = 'NDVI still loading…'; return; }
        const dates = clearDates();
        step.max = dates.length - 1;
        step.value = Math.max(0, dates.indexOf(dateIndex));
        label.textContent = fmtDate(ndvi.dates[dateIndex]);
        paint(ndvi, dateIndex, ndviColour);
        legend.hidden = false;
        legend.innerHTML = `<div style="width:160px;height:10px;background:linear-gradient(90deg,${RAMP.join(',')})"></div><div style="justify-content:space-between"><span>-0.2</span><span>NDVI</span><span>1.0</span></div>`;
        return;
    }
    if (!crop) { rasterLayer.setVisible(false); label.textContent = 'Crop types still loading…'; return; }
    step.max = crop.nt - 1;
    step.value = yearIndex;
    label.textContent = `Crops ${crop.years[yearIndex]}`;
    const colours = [];
    paint(crop, yearIndex, (code) => (code ? (colours[code] ??= abgr(cropInfo(code).colour)) : 0));
    // Legend: the classes that cover most of this year.
    const counts = new globalThis.Map();
    for (let i = yearIndex * crop.nx * crop.ny, end = i + crop.nx * crop.ny; i < end; i++) counts.set(crop.data[i], (counts.get(crop.data[i]) || 0) + 1);
    legend.hidden = false;
    legend.innerHTML = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([code, n]) =>
        `<div><span class="sw" style="background:${cropInfo(code).colour}"></span>${cropInfo(code).name} <span class="hint">${Math.round(100 * n / (crop.nx * crop.ny))}%</span></div>`).join('');
}

// Frame the outline once, as soon as either cube says where it is.
let framed = false;
function frame(cube) {
    const extent = cube === ndvi || !ndvi ? drawOutline(cube) : outline.getExtent();
    if (!framed) map.getView().fit(extent, { padding: [20, 20, 20, 20] });
    framed = true;
}

// Draw at most once per animation frame, so holding an arrow key stays smooth.
let queued = false;
function redraw() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; renderLayer(); markSelection(); });
}

function setLayer(mode) {
    layerMode = mode;
    document.querySelectorAll('#layer-seg button').forEach((b) => b.classList.toggle('on', b.dataset.layer === mode));
    redraw();
}
function showDate(t) {
    dateIndex = t;
    hotYear = ndvi.dates[t].getUTCFullYear();
    setLayer('ndvi');
}
function showYear(year) {
    const i = crop.years.indexOf(year);
    hotYear = year;
    if (i >= 0) { yearIndex = i; setLayer('crop'); } else redraw();
}

// ---- Pixel ------------------------------------------------------------------------
function indexIn(cube, lon, lat) {
    const [X, Y] = proj4('EPSG:4326', cube.crs, [lon, lat]);
    const i = Math.round((X - cube.x[0]) / (cube.x[1] - cube.x[0]));
    const j = Math.round((Y - cube.y[0]) / (cube.y[1] - cube.y[0]));
    return i >= 0 && j >= 0 && i < cube.nx && j < cube.ny ? { i, j } : null;
}

function selectPixel(lon, lat) {
    const at = ndvi ? indexIn(ndvi, lon, lat) : null;
    const atCrop = crop ? indexIn(crop, lon, lat) : null;
    if (ndvi && !at) return;
    pixel = { lon, lat, ni: at?.i, nj: at?.j, ci: atCrop?.i, cj: atCrop?.j };
    marker.clear();
    if (at) {
        const x = ndvi.x[at.i], y = ndvi.y[at.j];
        marker.addFeature(new Feature(new Polygon([ring(ndvi.crs, x - 5, y - 5, x + 5, y + 5)])));
    }
    history.replaceState(null, '', `?site=${encodeURIComponent(SITE)}&lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`); // reload returns to this pixel
    renderPanel();
}
map.on('singleclick', (e) => selectPixel(e.coordinate[0], e.coordinate[1]));

// The pixel's clear observations, oldest first.
function series() {
    if (!ndvi || pixel?.ni === undefined) return [];
    const out = [];
    for (const t of clearDates()) {
        const v = ndvi.data[t * ndvi.ny * ndvi.nx + pixel.nj * ndvi.nx + pixel.ni];
        if (v === v) out.push({ t, date: ndvi.dates[t], v });
    }
    return out;
}

const cropAt = (year) => {
    const t = crop ? crop.years.indexOf(year) : -1;
    return t < 0 || pixel?.ci === undefined ? null : cropInfo(crop.data[t * crop.ny * crop.nx + pixel.cj * crop.nx + pixel.ci]);
};

// Peak, and the dates the curve crosses half way between the year's low and its peak, going up (green-up) and coming down
// (harvest or senescence). A rule of thumb for comparing curves, not a measurement. A 3-point median takes out single
// cloud dips first. The peak is looked for from March to November.
function seasonStats(points) {
    if (points.length < 5) return null;
    const smooth = points.map((p, i) => ({ ...p, v: [points[i - 1]?.v ?? p.v, p.v, points[i + 1]?.v ?? p.v].sort((a, b) => a - b)[1] }));
    const growing = smooth.filter((p) => p.date.getUTCMonth() >= 2 && p.date.getUTCMonth() <= 10);
    if (!growing.length) return null;
    const peak = growing.reduce((a, b) => (b.v > a.v ? b : a));
    const sorted = smooth.map((p) => p.v).sort((a, b) => a - b);
    const low = sorted[Math.floor(sorted.length * 0.1)];
    const out = { peak: peak.v, peakDate: peak.date, greenUp: null, harvest: null };
    if (peak.v - low < 0.2) return out; // too flat to have a season
    const half = (low + peak.v) / 2;
    const cross = (a, b) => new Date(a.date.getTime() + ((half - a.v) / (b.v - a.v)) * (b.date - a.date));
    const k = smooth.indexOf(peak);
    for (let i = k; i > 0; i--) if (smooth[i - 1].v < half) { out.greenUp = cross(smooth[i - 1], smooth[i]); break; }
    for (let i = k; i < smooth.length - 1; i++) if (smooth[i + 1].v < half) { out.harvest = cross(smooth[i], smooth[i + 1]); break; }
    return out;
}

// ---- Panel ------------------------------------------------------------------------
const W = 730, H = 300, L = 30, R = 8, T = 10, B = 20;
const yPx = (v) => T + (H - T - B) * (1 - (Math.max(-0.2, Math.min(1, v)) + 0.2) / 1.2);

function chartSvg(points, years, colourOf) {
    let out = '';
    for (const v of [-0.2, 0, 0.2, 0.4, 0.6, 0.8, 1]) out += `<line class="grid" x1="${L}" x2="${W - R}" y1="${yPx(v)}" y2="${yPx(v)}"/><text x="${L - 4}" y="${yPx(v) + 3}" text-anchor="end">${v}</text>`;
    const first = Date.UTC(years[0], 0, 1), span = Date.UTC(years.at(-1) + 1, 0, 1) - first;
    const xOf = view === 'timeline'
        ? (d) => L + (W - L - R) * (d - first) / span
        : (d) => L + (W - L - R) * (d - Date.UTC(d.getUTCFullYear(), 0, 1)) / (366 * DAY);
    if (view === 'timeline') {
        // Each year's background is its crop, so rotation reads along the axis.
        for (const year of years) {
            const x0 = xOf(Date.UTC(year, 0, 1)), x1 = xOf(Date.UTC(year + 1, 0, 1)), c = cropAt(year);
            if (c) out += `<rect x="${x0}" y="${T}" width="${x1 - x0}" height="${H - T - B}" fill="${c.colour}" opacity="${year === hotYear ? 0.4 : 0.18}"><title>${year}: ${c.name}</title></rect>`;
            out += `<line class="grid" x1="${x0}" x2="${x0}" y1="${T}" y2="${H - B}"/><text x="${(x0 + x1) / 2}" y="${H - 6}" text-anchor="middle">${year}</text>`;
        }
    } else {
        MONTHS.forEach((m, i) => {
            const x = xOf(new Date(Date.UTC(2024, i, 1)));
            out += `<line class="grid" x1="${x}" x2="${x}" y1="${T}" y2="${H - B}"/><text x="${x + 30}" y="${H - 6}" text-anchor="middle">${m}</text>`;
        });
    }
    const groups = view === 'timeline' ? [points] : years.filter((y) => !hiddenYears.has(y)).map((y) => points.filter((p) => p.date.getUTCFullYear() === y));
    // The highlighted year is drawn last, on top.
    groups.sort((a, b) => (a[0]?.date.getUTCFullYear() === hotYear) - (b[0]?.date.getUTCFullYear() === hotYear));
    for (const g of groups) {
        if (!g.length) continue;
        const year = g[0].date.getUTCFullYear();
        const colour = view === 'timeline' ? '#333' : colourOf(year);
        const cls = view === 'timeline' || hotYear === null ? '' : year === hotYear ? 'hot' : 'dim';
        out += `<g class="${cls}"><polyline fill="none" stroke="${colour}" stroke-width="1.3" points="${g.map((p) => `${xOf(p.date).toFixed(1)},${yPx(p.v).toFixed(1)}`).join(' ')}"/>`;
        out += g.map((p) => `<circle class="pt" data-t="${p.t}" cx="${xOf(p.date).toFixed(1)}" cy="${yPx(p.v).toFixed(1)}" r="2.6" fill="${colour}"><title>${fmtDate(p.date)}: ${p.v.toFixed(2)}</title></circle>`).join('');
        out += '</g>';
    }
    return `<svg id="chart" viewBox="0 0 ${W} ${H}">${out}<circle id="ring" r="5" fill="none" stroke="#000" stroke-width="2" visibility="hidden"/></svg>`;
}

function renderPanel() {
    if (!pixel) return;
    const body = document.getElementById('panel-body');
    document.getElementById('panel-title').textContent = `Pixel ${pixel.lat.toFixed(5)}, ${pixel.lon.toFixed(5)}`;
    body.className = '';
    const points = series();
    const years = points.length ? [...new Set(points.map((p) => p.date.getUTCFullYear()))] : [];
    const colourOf = (year) => YEAR_COLOURS[((year - 2015) % YEAR_COLOURS.length + YEAR_COLOURS.length) % YEAR_COLOURS.length];
    const chart = !ndvi ? '<p class="hint">The NDVI cube is still loading. The chart appears when it is in.</p>'
        : !points.length ? '<p class="hint">No clear observations for this pixel at this cloud threshold.</p>'
            : `<div class="toolbar"><div class="seg" id="view-seg"><button data-view="years" class="${view === 'years' ? 'on' : ''}">By year</button><button data-view="timeline" class="${view === 'timeline' ? 'on' : ''}">Timeline</button></div>
               <span class="hint">Click a point to map that date. ↑ ↓ highlight a year.</span></div>${chartSvg(points, years, colourOf)}`;
    let rotation = '', table = '';
    if (crop && pixel.ci !== undefined) {
        rotation =`<div class="rotation">${crop.years.map((y) => {
            const c = cropAt(y);
            return `<button data-year="${y}" style="background:${c.colour}55" title="${y}: ${c.name}">'${String(y).slice(2)}<span>${c.name.slice(0, 5)}</span></button>`;
        }).join('')}</div>`;
    }
    if (years.length) {
        const short = (d) => (d ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : '–');
        table = `<table><thead><tr><th>Year</th><th>Crop</th><th>Green-up*</th><th>Peak</th><th>Peak date</th><th>Harvest*</th></tr></thead><tbody>${[...years].reverse().map((y) => {
            const s = seasonStats(points.filter((p) => p.date.getUTCFullYear() === y));
            const c = cropAt(y);
            return `<tr data-year="${y}"><td><input type="checkbox" data-year="${y}" ${hiddenYears.has(y) ? '' : 'checked'} aria-label="Show ${y}"><span class="key" style="background:${colourOf(y)}"></span>${y}</td>
                <td>${c ? `<span class="crop"><span class="sw" style="background:${c.colour}"></span>${c.name}</span>` : '<span class="hint">not yet published</span>'}</td>
                <td>${short(s?.greenUp)}</td><td>${s ? s.peak.toFixed(2) : '–'}</td><td>${short(s?.peakDate)}</td><td>${short(s?.harvest)}</td></tr>`;
        }).join('')}</tbody></table>
        <p class="hint">*Estimates: where the curve crosses half way between the year's low and its peak. Dates fall between satellite passes, so cloudy spells widen the error. Crop type is mapped at 30 m, NDVI at 10 m.</p>`;
    }
    body.innerHTML = chart + (rotation ? `<h2>Crop rotation</h2>${rotation}` : '') + table;
    markSelection();
}

// Reflects the date or year on the map in the chart, rotation strip and table.
let drawnHot = null;
function markSelection() {
    if (!pixel) return;
    if (drawnHot !== hotYear) { drawnHot = hotYear; renderPanel(); return; }
    document.querySelectorAll('.rotation button, tbody tr').forEach((el) => el.classList.toggle('on', Number(el.dataset.year) === hotYear));
    const ringEl = document.getElementById('ring');
    const point = layerMode === 'ndvi' && document.querySelector(`#chart .pt[data-t="${dateIndex}"]`);
    ringEl?.setAttribute('visibility', point ? 'visible' : 'hidden');
    if (point) { ringEl.setAttribute('cx', point.getAttribute('cx')); ringEl.setAttribute('cy', point.getAttribute('cy')); }
}

// ---- Events -----------------------------------------------------------------------
document.getElementById('panel-body').addEventListener('click', (e) => {
    const point = e.target.closest('.pt');
    if (point) { showDate(Number(point.dataset.t)); return; }
    const viewButton = e.target.closest('[data-view]');
    if (viewButton) { view = viewButton.dataset.view; renderPanel(); return; }
    if (e.target.type === 'checkbox') {
        const year = Number(e.target.dataset.year);
        if (e.target.checked) hiddenYears.delete(year); else hiddenYears.add(year);
        renderPanel();
        return;
    }
    const row = e.target.closest('[data-year]');
    if (row && crop) showYear(Number(row.dataset.year));
});
document.getElementById('layer-seg').addEventListener('click', (e) => { if (e.target.dataset.layer) setLayer(e.target.dataset.layer); });
document.getElementById('step').addEventListener('input', (e) => {
    const i = Number(e.target.value);
    if (layerMode === 'ndvi' && ndvi) showDate(clearDates()[i]);
    else if (layerMode === 'crop' && crop) showYear(crop.years[i]);
});
document.getElementById('opacity').addEventListener('input', (e) => rasterLayer.setOpacity(e.target.value / 100));
document.getElementById('cloud').addEventListener('input', (e) => {
    maxCloud = Number(e.target.value);
    document.getElementById('cloud-value').textContent = `${maxCloud}%`;
    const dates = clearDates();
    if (dates.length && !dates.includes(dateIndex)) dateIndex = dates.reduce((a, b) => (Math.abs(b - dateIndex) < Math.abs(a - dateIndex) ? b : a));
    renderPanel();
    redraw();
});
// Capture phase, so a focused slider or the map does not also act on the arrows.
window.addEventListener('keydown', (e) => {
    const across = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    const updown = { ArrowUp: 1, ArrowDown: -1 }[e.key];
    if (!across && !updown) return;
    e.preventDefault();
    e.stopPropagation();
    if (across && layerMode === 'ndvi' && ndvi) {
        const dates = clearDates().filter((t) => !hiddenYears.has(ndvi.dates[t].getUTCFullYear()));
        const next = across > 0 ? dates.find((t) => t > dateIndex) : dates.findLast((t) => t < dateIndex);
        if (next !== undefined) showDate(next);
    } else if (across && layerMode === 'crop' && crop) {
        const year = crop.years[yearIndex + across];
        if (year !== undefined) showYear(year);
    } else if (updown) {
        const years = [...new Set(series().map((p) => p.date.getUTCFullYear()))].filter((y) => !hiddenYears.has(y));
        if (!years.length) return;
        const k = years.indexOf(hotYear);
        hotYear = k < 0 ? years.at(updown > 0 ? 0 : -1) : years[k + updown] ?? null;
        markSelection();
    }
}, { capture: true });

// ---- Start ------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
if (params.has('lat') && params.has('lon')) pixel = { lat: Number(params.get('lat')), lon: Number(params.get('lon')) };
loadCrop().then(() => { frame(crop); if (pixel) selectPixel(pixel.lon, pixel.lat); }).catch((e) => loadError('load-crop', 'Crop types', e));
loadNdvi().then(() => frame(ndvi)).catch((e) => loadError('load-ndvi', 'NDVI cube', e));
