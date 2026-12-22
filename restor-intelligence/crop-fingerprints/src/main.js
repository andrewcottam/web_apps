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
import { Fill, RegularShape, Stroke, Style } from 'ol/style';
import Point from 'ol/geom/Point';
import { initLayersPanel } from './layers.js';
import proj4 from 'proj4';
import * as zarr from 'zarrita';
import { host, bindPanel, bindWindow, chartConfig, ndviToColor, escapeHtml, renderNdviChart, selectObservation, setYearHovered, selection, analysis } from './yield_panel.js';

useGeographic();

const BUCKET = 'https://storage.googleapis.com/restor-datacube';
// Any area built by the build-aoi-datacubes skill: ?site=slug
const SITE = new URLSearchParams(location.search).get('site') || 'star-of-the-west';
const NDVI_URL = `${BUCKET}/sentinel2_ndvi/${SITE}_timeseries.zarr`;
const CROP_URL = `${BUCKET}/crops/${SITE}_timeseries.zarr`;
const DAY = 86400000;

// The Cropland Data Layer is in CONUS Albers; the NDVI cube is in a UTM zone.
proj4.defs('EPSG:5070', '+proj=aea +lat_0=23 +lon_0=-96 +lat_1=29.5 +lat_2=45.5 +x_0=0 +y_0=0 +datum=NAD83 +units=m +no_defs');
function registerCrs(crs) {
    const utm = crs.match(/^EPSG:32([67])(\d\d)$/);
    if (utm) proj4.defs(crs, `+proj=utm +zone=${Number(utm[2])}${utm[1] === '7' ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`);
    registerProj4(proj4);
}
registerCrs('EPSG:5070');

// ---- State ------------------------------------------------------------------------
let ndvi = null;   // { data, nt, ny, nx, x, y, crs, dates, sceneCloud }
let crop = null;   // { data, nt, ny, nx, x, y, crs, years, classes }
let rgbPromise = null;
const shown = { ndvi: false, crop: true }; // the Layers panel tick boxes
let top = 'crop';                          // whichever of the two was switched on last is drawn on top
// Crop names unticked in the Layers panel; these start off.
const hiddenClasses = new globalThis.Set(['Developed', 'Woody Wetlands', 'Forest', 'Open Water']);
let dateIndex = 0; // index into ndvi.dates
let yearIndex = 0; // index into crop.years
let pixel = null;  // { lon, lat, ni, nj, ci, cj }
let maxCloud = 12; // percent; set in the chart settings
let infoYear = null; // year highlighted on the chart or map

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
    const [nt] = values.shape;
    const [ny, nx] = values.shape.slice(-2);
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
    renderClasses();
    renderLayer();
    renderHistory();
    renderInfo();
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
    cube.sceneCloud = Array.from(valid, (v) => Math.max(0, 1 - v / best));
    registerCrs(cube.crs);
    ndvi = cube;
    dateIndex = clearDates().at(-1) ?? 0;
    status.textContent = `NDVI cube: ${cube.nt} scenes ✓`;
    setTimeout(() => { document.getElementById('loading').hidden = true; }, 2500);
    updateCloudCount();
    if (pixel) selectPixel(pixel.lon, pixel.lat);
    renderLayer();
}

const clearDates = () => (ndvi ? ndvi.dates.map((_, t) => t).filter((t) => ndvi.sceneCloud[t] * 100 <= maxCloud) : []);

function updateCloudCount() {
    if (ndvi) document.getElementById('ndvi-settings-cloud-count').textContent = `${ndvi.nt - clearDates().length} of ${ndvi.nt} scenes excluded`;
}

// True-colour imagery, only fetched if "Visible" is picked in the chart settings.
function loadRgbData() {
    rgbPromise ||= openCube(`${BUCKET}/sentinel2_rgb/${SITE}_timeseries.zarr`, 'rgb', () => {}).then((cube) => {
        const m = cube.timeUnits.match(/^days\s+since\s+(.+)$/i);
        const origin = Date.parse(m[1].trim().replace(' ', 'T') + 'Z');
        cube.dates = Array.from(cube.time, (v) => new Date(origin + Number(v) * DAY));
        registerCrs(cube.crs);
        return cube;
    });
    rgbPromise.catch(() => { rgbPromise = null; });
    return rgbPromise;
}

// ---- Map --------------------------------------------------------------------------
const outline = new VectorSource();
const marker = new VectorSource();
const rasterLayer = (zIndex, opacity) => Object.assign(new ImageLayer({ zIndex, opacity, visible: false }), { sources: {} });
const ndviLayer = rasterLayer(11, 1);
const cropLayer = rasterLayer(12, 0.9);
const outlineLayer = new VectorLayer({
    source: outline, zIndex: 13,
    style: new Style({ stroke: new Stroke({ color: '#1565c0', width: 2, lineDash: [8, 6] }), fill: new Fill({ color: 'rgba(21, 101, 192, 0.04)' }) }),
});
const map = new Map({
    target: 'map',
    layers: [
        ndviLayer,
        cropLayer,
        outlineLayer,
        new VectorLayer({
            source: marker, zIndex: 14,
            // a cross, white with a dark edge
            style: [['#000', 4], ['#fff', 2]].map(([color, width]) => new Style({ image: new RegularShape({ points: 4, radius: 9, radius2: 0, stroke: new Stroke({ color, width }) }) })),
        }),
    ],
    view: new View({ center: [-83.6467, 43.337], zoom: 12.4 }),
});
const fitPadding = [20, 60, 20, window.innerWidth > 1000 ? 490 : 20];
initLayersPanel(map, () => { if (!outline.isEmpty()) map.getView().fit(outline.getExtent(), { padding: fitPadding, duration: 600 }); });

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

function sourceFor(layer, crs) {
    layer.sources[crs] ||= new ImageCanvas({
        projection: crs,
        ratio: 1,
        interpolate: false, // show the pixels as they are
        canvasFunction: (extent, resolution, pixelRatio, size) => {
            const canvas = document.createElement('canvas');
            [canvas.width, canvas.height] = size;
            if (!layer.raster) return canvas;
            const [x0, y0, x1, y1] = layer.raster.extent;
            const sx = size[0] / (extent[2] - extent[0]), sy = size[1] / (extent[3] - extent[1]);
            const ctx = canvas.getContext('2d');
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(layer.raster.canvas, (x0 - extent[0]) * sx, (extent[3] - y1) * sy, (x1 - x0) * sx, (y1 - y0) * sy);
            return canvas;
        },
    });
    return layer.sources[crs];
}

// Paints slice t of a cube. Both cubes are stored north-up (y descending, x ascending).
function paint(layer, cube, t, colour) {
    cube.canvas ||= Object.assign(document.createElement('canvas'), { width: cube.nx, height: cube.ny });
    const ctx = cube.canvas.getContext('2d');
    const image = ctx.createImageData(cube.nx, cube.ny);
    const pixels = new Uint32Array(image.data.buffer);
    const base = t * cube.nx * cube.ny * (cube.bands || 1);
    for (let i = 0; i < pixels.length; i++) pixels[i] = colour(cube.data[base + i], base + i);
    ctx.putImageData(image, 0, 0);
    const hx = Math.abs(cube.x[1] - cube.x[0]) / 2, hy = Math.abs(cube.y[1] - cube.y[0]) / 2;
    layer.raster = { canvas: cube.canvas, extent: [cube.x[0] - hx, cube.y.at(-1) - hy, cube.x.at(-1) + hx, cube.y[0] + hy] };
    const source = sourceFor(layer, cube.crs);
    if (layer.getSource() !== source) layer.setSource(source);
    source.changed();
}

// NDVI colours: ColorBrewer RdYlGn from -0.2 to 1, as in the yield tool.
const RAMP = ['#a50026', '#d73027', '#f46d43', '#fdae61', '#fee08b', '#ffffbf', '#d9ef8b', '#a6d96a', '#66bd63', '#1a9850', '#006837'];
const abgr = (hex) => (0xff000000 | (parseInt(hex.slice(5, 7), 16) << 16) | (parseInt(hex.slice(3, 5), 16) << 8) | parseInt(hex.slice(1, 3), 16)) >>> 0;
const LUT = Uint32Array.from({ length: 1024 }, (_, k) => {
    const [r, g, b] = ndviToColor(-0.2 + (k / 1023) * 1.2);
    return (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
});
const ndviColour = (v) => (v !== v ? 0 : LUT[Math.max(0, Math.min(1023, ((v + 0.2) / 1.2 * 1023) | 0))]);

// The visible image nearest the chosen date (the two cubes have their own dates).
function paintRgb() {
    const wanted = dateIndex;
    loadRgbData().then((rgb) => {
        if (!shown.ndvi || chartConfig.layerMode !== 'rgb' || wanted !== dateIndex) return;
        const t = findNearestDateIndex(rgb.dates, ndvi.dates[dateIndex]);
        rgb.bands = 3;
        const band = rgb.nx * rgb.ny;
        paint(ndviLayer, rgb, t, (r, i) => {
            const g = rgb.data[i + band], b = rgb.data[i + 2 * band];
            return r === 0 && g === 0 && b === 0 ? 0 : (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
        });
        document.getElementById('ndvi-name').textContent = `Visible imagery, ${fmtDate(rgb.dates[t])}`;
    }).catch((e) => { console.error(e); document.getElementById('ndvi-name').textContent = 'No true-colour imagery here'; });
}
const findNearestDateIndex = (dates, target) => dates.reduce((best, d, i) => (Math.abs(d - target) < Math.abs(dates[best] - target) ? i : best), 0);

const cropInfo = (code) => {
    const c = crop.classes[code];
    return c ? { name: c[0], colour: c[1] } : { name: 'No data', colour: '#cccccc' };
};
const fmtDate = (d) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

// Which layer the arrow keys step through: the one on top.
const activeLayer = () => (shown[top] ? top : shown.crop ? 'crop' : shown.ndvi ? 'ndvi' : null);

const gradient = `linear-gradient(90deg,${RAMP.join(',')})`;
const rampKey = `<div style="width:160px;height:10px;background:${gradient}"></div><div style="display:flex;justify-content:space-between;width:160px"><span>-0.2</span><span>NDVI</span><span>1.0</span></div>`;
const swatchRow = (name, colour, extra = '') => `<div><span class="sw" style="background:${colour}"></span>${name} ${extra}</div>`;
document.getElementById('lb-ndvi').innerHTML = rampKey;

// One tick box per crop name found in this area, biggest first.
function renderClasses() {
    const counts = new globalThis.Map();
    for (const code of crop.data) if (code) counts.set(code, (counts.get(code) || 0) + 1);
    const names = new globalThis.Map();
    for (const [code] of [...counts].sort((a, b) => b[1] - a[1])) if (!names.has(cropInfo(code).name)) names.set(cropInfo(code).name, cropInfo(code).colour);
    document.getElementById('lb-classes').innerHTML = `<label class="lb-row"><input type="checkbox" id="classes-all" checked> All classes</label>`
        + [...names].map(([name, colour]) => `<label class="lb-row lb-class"><input type="checkbox" class="crop-class" value="${escapeHtml(name)}"${hiddenClasses.has(name) ? '' : ' checked'}><span class="lb-sw" style="background:${colour}"></span>${escapeHtml(name)}</label>`).join('');
    syncAllClasses();
}
function syncAllClasses() {
    const boxes = [...document.querySelectorAll('.crop-class')];
    const off = boxes.filter((b) => !b.checked).length;
    const all = document.getElementById('classes-all');
    all.checked = !off;
    all.indeterminate = off > 0 && off < boxes.length;
}
document.getElementById('lb-classes').addEventListener('change', (e) => {
    const boxes = [...document.querySelectorAll('.crop-class')];
    if (e.target.id === 'classes-all') boxes.forEach((b) => { b.checked = e.target.checked; });
    hiddenClasses.clear();
    for (const b of boxes) if (!b.checked) hiddenClasses.add(b.value);
    syncAllClasses();
    redraw();
});

function renderLayer() {
    const active = activeLayer();
    const legend = document.getElementById('legend');
    ndviLayer.setVisible(shown.ndvi && Boolean(ndvi));
    cropLayer.setVisible(shown.crop && Boolean(crop));
    ndviLayer.setZIndex(top === 'ndvi' ? 12 : 11);
    cropLayer.setZIndex(top === 'crop' ? 12 : 11);
    document.getElementById('ndvi-toggle').checked = shown.ndvi;
    document.getElementById('crop-toggle').checked = shown.crop;
    legend.hidden = true;

    const rgb = chartConfig.layerMode === 'rgb';
    document.getElementById('lb-ndvi').hidden = rgb;
    document.getElementById('ndvi-name').textContent = !shown.ndvi ? (rgb ? 'Visible imagery' : 'NDVI')
        : ndvi ? `${rgb ? 'Visible imagery' : 'NDVI'}, ${fmtDate(ndvi.dates[dateIndex])}` : 'NDVI (loading…)';
    if (shown.ndvi && ndvi) { if (rgb) paintRgb(); else paint(ndviLayer, ndvi, dateIndex, ndviColour); }

    const year = crop?.years[yearIndex];
    document.getElementById('crop-name').textContent = crop ? `Crop type, ${year}` : 'Crop type (loading…)';
    if (shown.crop && crop) {
        const colours = [];
        paint(cropLayer, crop, yearIndex, (code) => (code ? (colours[code] ??= hiddenClasses.has(cropInfo(code).name) ? 0 : abgr(cropInfo(code).colour)) : 0));
    }

    // Bottom-left legend, for the layer on top.
    if (active === 'ndvi' && ndvi && !rgb) {
        legend.hidden = false;
        legend.innerHTML = `<b>NDVI, ${fmtDate(ndvi.dates[dateIndex])}</b>${rampKey}`;
    } else if (active === 'crop' && crop) {
        const n = crop.nx * crop.ny;
        const counts = new globalThis.Map();
        for (let i = yearIndex * n, end = i + n; i < end; i++) {
            const { name } = cropInfo(crop.data[i]);
            if (!hiddenClasses.has(name)) counts.set(crop.data[i], (counts.get(crop.data[i]) || 0) + 1);
        }
        legend.hidden = false;
        legend.innerHTML = `<b>Crops ${year}</b>` + [...counts].sort((a, b) => b[1] - a[1]).slice(0, 10)
            .map(([code, c]) => swatchRow(cropInfo(code).name, cropInfo(code).colour, `<span class="hint">${Math.round(100 * c / n)}%</span>`)).join('');
    }
}

// Frame the outline once, as soon as either cube says where it is.
let framed = false;
function frame(cube) {
    const extent = cube === ndvi || !ndvi ? drawOutline(cube) : outline.getExtent();
    if (!framed) map.getView().fit(extent, { padding: fitPadding });
    framed = true;
}

// Draw at most once per animation frame, so holding an arrow key stays smooth.
let queued = false;
function redraw() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; renderLayer(); markHistory(); });
}

function showLayer(name) {
    shown[name] = true;
    top = name;
    redraw();
}
function showYear(year) {
    const i = crop.years.indexOf(year);
    if (i < 0) return;
    yearIndex = i;
    showLayer('crop');
    if (analysis() && chartConfig.viewMode === 'stacked') setYearHovered(year); else renderInfo(year);
}

// ---- Pixel ------------------------------------------------------------------------
function indexIn(cube, lon, lat) {
    const [X, Y] = proj4('EPSG:4326', cube.crs, [lon, lat]);
    const i = Math.round((X - cube.x[0]) / (cube.x[1] - cube.x[0]));
    const j = Math.round((Y - cube.y[0]) / (cube.y[1] - cube.y[0]));
    return i >= 0 && j >= 0 && i < cube.nx && j < cube.ny ? { i, j } : null;
}

const panel = document.getElementById('ndvi-panel');
const panelBody = document.getElementById('ndvi-panel-body');

function selectPixel(lon, lat) {
    const at = ndvi ? indexIn(ndvi, lon, lat) : null;
    const atCrop = crop ? indexIn(crop, lon, lat) : null;
    if (ndvi && !at) return;
    pixel = { lon, lat, ni: at?.i, nj: at?.j, ci: atCrop?.i, cj: atCrop?.j };
    marker.clear();
    if (at) {
        const x = ndvi.x[at.i], y = ndvi.y[at.j];
        marker.addFeature(new Feature(new Point(proj4(ndvi.crs, 'EPSG:4326', [x, y]))));
    }
    history.replaceState(null, '', `?site=${encodeURIComponent(SITE)}&lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`); // reload returns to this pixel
    infoYear = null;
    renderChart();
    renderHistory();
}
map.on('singleclick', (e) => selectPixel(e.coordinate[0], e.coordinate[1]));

// The pixel's clear observations, oldest first, in the shape the yield tool's chart expects.
function series() {
    if (!ndvi || pixel?.ni === undefined) return [];
    const out = [];
    for (const t of clearDates()) {
        const v = ndvi.data[t * ndvi.ny * ndvi.nx + pixel.nj * ndvi.nx + pixel.ni];
        if (v === v) out.push({ date: ndvi.dates[t], ndvi: v, tIndex: t, coverage: 1 });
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

// ---- The yield assessment panel ---------------------------------------------------
function renderChart() {
    if (!pixel) return;
    panel.classList.add('visible');
    document.getElementById('ndvi-panel-title').innerHTML = `Pixel<span class="panel-title-id">${pixel.lat.toFixed(5)}, ${pixel.lon.toFixed(5)}</span><span class="panel-title-ha"><b>10</b> m</span>`;
    const points = series();
    if (points.length) renderNdviChart(points, ndvi);
    else panelBody.innerHTML = `<div id="ndvi-status">${ndvi ? 'No clear observations for this pixel at this cloud threshold.' : '<span class="ndvi-spinner"></span>Loading NDVI data…'}</div>`;
    renderInfo();
}

const statsFor = (year) => seasonStats(series().filter((p) => p.date.getUTCFullYear() === year).map((p) => ({ date: p.date, v: p.ndvi })));
const shortDate = (d) => (d ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : '–');

// The strip under the title bar, for the highlighted year (or the latest year with a published crop).
function renderInfo(year) {
    if (year !== undefined) infoYear = year;
    const el = document.getElementById('ndvi-site-info');
    if (!pixel) return;
    const y = infoYear ?? crop?.years.at(-1);
    if (!y) return;
    const c = cropAt(y), s = statsFor(y);
    const item = (label, value) => `<div class="info-item"><span class="info-label">${label}</span><span class="info-value">${value}</span></div>`;
    const chip = (colour) => `<span class="ndvi-chip" style="background:${colour}"></span>`;
    el.innerHTML = item(`Crop ${y}`, c ? `${chip(c.colour)}<b>${escapeHtml(c.name)}</b>` : '<span class="info-year">Not yet published</span>')
        + item('Peak NDVI', s ? `${chip(`rgb(${ndviToColor(s.peak).join(',')})`)}<b>${s.peak.toFixed(2)}</b>` : '–')
        + item('Peak date', s ? shortDate(s.peakDate) : '–')
        + item('Harvest (est.)', shortDate(s?.harvest));
    document.querySelectorAll('#crop-view [data-year]').forEach((e) => e.classList.toggle('on', Number(e.dataset.year) === infoYear));
}

// ---- Crop views: Seasons, Rotation, By crop, and crop names on the chart ------------
let view = 'chart';
const cropView = document.getElementById('crop-view');
const info = document.getElementById('ndvi-site-info');
const swatch = (colour) => `<span class="sw" style="background:${colour}"></span>`;

// The crop blocks over a year timeline.
const strip = (years) => `<div class="rotation">${years.map((y) => {
    const c = cropAt(y);
    return `<button type="button" data-year="${y}" style="background:${c.colour}55" title="${y}: ${c.name}"><span>${c.name}</span></button>`;
}).join('')}</div><div class="years">${years.map((y) => `<span data-year="${y}">${y % 5 ? '' : y}</span>`).join('')}</div>`;

// One year's curve on a Jan–Dec, NDVI 0–1 box of width 100, smoothed like the season estimates.
function curve(points, height, colour, year) {
    if (points.length < 2) return '';
    const xy = points.map((p, i) => {
        const v = [points[i - 1]?.ndvi ?? p.ndvi, p.ndvi, points[i + 1]?.ndvi ?? p.ndvi].sort((a, b) => a - b)[1];
        const day = (p.date - Date.UTC(p.date.getUTCFullYear(), 0, 1)) / DAY;
        return `${(day / 3.66).toFixed(1)},${(height - 1 - Math.max(0, Math.min(1, v)) * (height - 2)).toFixed(1)}`;
    });
    return `<path data-year="${year}" d="M${xy.join('L')}" style="stroke:color-mix(in srgb, ${colour} 75%, #222)"/>`;
}
const spark = (height, paths) => `<svg class="spark" viewBox="0 0 100 ${height}" preserveAspectRatio="none">${[25, 50, 75].map((x) => `<line x1="${x}" x2="${x}" y1="0" y2="${height}"/>`).join('')}${paths}</svg>`;

// One bar per year from green-up to harvest, on a January to December line.
function seasons(observed) {
    const across = (date) => (date - Date.UTC(date.getUTCFullYear(), 0, 1)) / DAY / 3.66;
    return `<div class="season-row season-head"><span>Year</span><span>Crop</span><span class="months">${[...'JFMAMJJASOND'].map((l) => `<span>${l}</span>`).join('')}</span><span>Peak</span></div>`
        + [...crop.years].reverse().filter((y) => observed.has(y)).map((y) => {
            const c = cropAt(y), s = statsFor(y);
            let bar = '';
            if (s?.greenUp) {
                const from = across(s.greenUp), to = across(s.harvest ?? observed.get(y).at(-1).date);
                bar = `<i class="${s.harvest ? '' : 'open'}" style="left:${from}%;width:${Math.max(2, to - from)}%;background:${c.colour}"></i>`;
            }
            const title = s ? `Green-up ${shortDate(s.greenUp)} · peak ${shortDate(s.peakDate)} · harvest ${shortDate(s.harvest)}` : '';
            return `<div class="season-row" data-year="${y}" title="${title}"><span>${y}</span><span>${swatch(c.colour)}${escapeHtml(c.name)}</span><span class="track">${bar}</span><span>${s ? s.peak.toFixed(2) : '–'}</span></div>`;
        }).join('')
        + `<p class="hint">Bars run from green-up to harvest*; a faded bar has no harvest date yet. Hover a year for its dates.</p>`;
}

// How regular the sequence is: the cycle length (1–6 years) at which most years have the same crop as that many years
// before, set against the share that would match by chance with the same mix of crops.
function repeatScore(names, counts) {
    const chance = counts.reduce((sum, [, n]) => sum + (n / names.length) ** 2, 0);
    let best = { length: 1, match: 0 };
    for (let length = 1; length <= 6 && length < names.length; length++) {
        const match = names.slice(length).filter((name, i) => name === names[i]).length / (names.length - length);
        if (match > best.match) best = { length, match };
    }
    return { ...best, chance };
}

// The usual crop at each step of the cycle (not just the last few years, which may include a one-off), ordered to
// finish on the latest year's step.
function typicalCycle(list, length) {
    return Array.from({ length }, (_, step) => {
        const same = list.filter((c, i) => (list.length - 1 - i) % length === length - 1 - step);
        const times = (c) => same.filter((d) => d.name === c.name).length;
        return same.reduce((a, b) => (times(b) > times(a) ? b : a));
    });
}

// A row per crop and a column per year, with the pixel's summary underneath.
function rotation() {
    const list = crop.years.map((y) => ({ y, ...cropAt(y) }));
    const groups = new globalThis.Map();
    for (const c of list) groups.set(c.name, { colour: c.colour, n: (groups.get(c.name)?.n ?? 0) + 1 });
    const counts = [...groups].map(([name, g]) => [name, g.n, g.colour]).sort((a, b) => b[1] - a[1]);
    const rows = counts.map(([name, n, colour]) => `<div class="grid-row"><span>${escapeHtml(name)}</span><span class="cells">${list.map((c) =>
        `<button type="button" data-year="${c.y}" title="${c.y}: ${escapeHtml(c.name)}"${c.name === name ? ` style="background:${colour}"` : ''}></button>`).join('')}</span><b>${n}</b></div>`).join('');
    const axis = `<div class="grid-row"><span></span><div class="years">${crop.years.map((y) => `<span data-year="${y}">${y % 5 ? '' : y}</span>`).join('')}</div><b></b></div>`;

    const { length, match, chance } = repeatScore(list.map((c) => c.name), counts);
    const [top, topN] = counts[0];
    const percent = (v) => `${Math.round(v * 100)}%`;
    const regular = match - chance >= 0.25;
    const headline = topN / list.length >= 0.8 ? `${escapeHtml(top)} in ${topN} of ${list.length} years`
        : !regular ? 'No regular rotation'
        : length === 1 ? 'Usually the same crop as the year before' : `${length}-year cycle`;
    const cycle = regular && length > 1 && topN / list.length < 0.8
        ? `<div class="cycle">${typicalCycle(list, length).map((c) => `<span style="background:${c.colour}40">${escapeHtml(c.name)}</span>`).join('')}</div>` : '';
    const summary = `<div class="summary"><h3>Pixel summary, ${crop.years[0]}–${crop.years.at(-1)}</h3>
        <div>${counts.map(([name, n, colour]) => `<span class="count">${swatch(colour)}${escapeHtml(name)} <b>${n}</b></span>`).join('')}</div>
        <div class="share">${counts.map(([, n, colour]) => `<i style="flex:${n};background:${colour}"></i>`).join('')}</div>
        <h3>Rotation: ${headline}</h3>${cycle}
        <div class="score"><i style="width:${percent(match)}"></i><i class="chance" style="left:${percent(chance)}"></i></div>
        <p class="hint">${percent(match)} of years have the same crop as ${length === 1 ? 'the year before' : `${length} years earlier`}; ${percent(chance)} would by chance (the mark on the bar).</p></div>`;
    return rows + axis + summary;
}

function byCrop(observed) {
    const groups = new globalThis.Map();
    for (const y of crop.years) {
        if (!observed.has(y)) continue;
        const { name, colour } = cropAt(y);
        if (!groups.has(name)) groups.set(name, { name, colour, years: [] });
        groups.get(name).years.push(y);
    }
    return `<div class="crop-cards">${[...groups.values()].sort((a, b) => b.years.length - a.years.length).map((g) => `<div class="crop-card"><h3>${swatch(g.colour)}${escapeHtml(g.name)}</h3>
            ${spark(62, g.years.map((y) => curve(observed.get(y), 62, g.colour, y)).join(''))}
            <div class="months"><span>Jan</span><span>Apr</span><span>Jul</span><span>Oct</span><span>Dec</span></div>
            <div class="yrs">${g.years.map((y) => `<button type="button" data-year="${y}">${y}</button>`).join('')}</div></div>`).join('')}</div>${strip(crop.years)}`;
}

function renderHistory() {
    const ready = pixel && crop && pixel.ci !== undefined;
    document.getElementById('view-seg').hidden = !ready;
    const shownView = ready ? view : 'chart';
    panelBody.style.display = shownView === 'chart' ? '' : 'none';
    cropView.hidden = shownView === 'chart';
    info.hidden = shownView !== 'chart';
    if (!ready) return;
    const observed = new globalThis.Map();
    for (const p of series()) {
        const y = p.date.getUTCFullYear();
        if (!observed.has(y)) observed.set(y, []);
        observed.get(y).push(p);
    }
    if (shownView === 'chart') {
        panelBody.querySelectorAll('.crop-tag').forEach((e) => e.remove());
        tagYears();
        if (filterCell !== `${pixel.ci},${pixel.cj}`) { filterCell = `${pixel.ci},${pixel.cj}`; cropFilter = null; }
        applyCropFilter();
    } else {
        const content = shownView === 'seasons' ? seasons(observed) : shownView === 'rotation' ? rotation() : byCrop(observed);
        cropView.innerHTML = content + `<p class="hint">${shownView === 'seasons' ? '*Estimates: where the curve crosses half way between the year\'s low and its peak. ' : ''}Crop type is mapped at 30 m, NDVI at 10 m.</p>`;
    }
    markHistory();
}

// Writes the crop beside each year in the chart's year list. The chart redraws itself, so watch for that.
function tagYears() {
    for (const label of panelBody.querySelectorAll('.ndvi-year-toggle[data-year]')) {
        const c = cropAt(Number(label.dataset.year));
        if (c && !label.querySelector('.crop-tag')) label.insertAdjacentHTML('beforeend', `<span class="crop-tag">${swatch(c.colour)}${escapeHtml(c.name)}</span>`);
    }
}
// Clicking a crop name on the chart shows only that crop's years; clicking it again shows them all.
let cropFilter = null, filterCell = null;
function applyCropFilter(reset) {
    for (const box of panelBody.querySelectorAll('.ndvi-year-checkbox')) {
        const wanted = !cropFilter || cropAt(Number(box.dataset.year))?.name === cropFilter;
        if (box.checked !== wanted && (cropFilter || reset)) {
            box.checked = wanted;
            box.dispatchEvent(new Event('change', { bubbles: true })); // the panel hides or shows the year
        }
    }
    markFilter();
}
const markFilter = () => panelBody.querySelectorAll('.crop-tag').forEach((tag) => tag.classList.toggle('on', tag.textContent === cropFilter));
panelBody.addEventListener('click', (e) => {
    const tag = e.target.closest('.crop-tag');
    if (!tag) return;
    e.preventDefault(); // the name sits inside the year's label, which would otherwise toggle that year
    e.stopPropagation();
    cropFilter = cropFilter === tag.textContent ? null : tag.textContent;
    applyCropFilter(true);
}, true);
// Ticking years by hand drops the crop filter.
panelBody.addEventListener('change', (e) => { if (e.isTrusted) { cropFilter = null; markFilter(); } });

new MutationObserver(() => { tagYears(); markFilter(); }).observe(panelBody, { childList: true, subtree: true });

const markHistory = () => renderInfo();

document.getElementById('view-seg').addEventListener('click', (e) => {
    if (!e.target.dataset.view) return;
    view = e.target.dataset.view;
    document.querySelectorAll('#view-seg button').forEach((b) => b.classList.toggle('on', b === e.target));
    renderHistory();
});
cropView.addEventListener('click', (e) => {
    const row = e.target.closest('[data-year]');
    if (row) showYear(Number(row.dataset.year));
});
// The bottom edge and corner also make the By year and By crop views taller (the panel handles the chart itself).
for (const id of ['np-resize', 'np-resize-y']) {
    const handle = document.getElementById(id);
    let start = null;
    handle.addEventListener('pointerdown', (e) => { if (view !== 'chart') start = { y: e.clientY, h: cropView.offsetHeight }; });
    handle.addEventListener('pointermove', (e) => {
        if (!start) return;
        cropView.style.maxHeight = 'none';
        cropView.style.height = `${Math.max(150, Math.min(window.innerHeight - cropView.getBoundingClientRect().top - 40, start.h + e.clientY - start.y))}px`;
    });
    handle.addEventListener('pointerup', () => { start = null; });
    handle.addEventListener('pointercancel', () => { start = null; });
}

// ---- Wiring the panel to this app -------------------------------------------------
function mapDate(t) {
    dateIndex = t;
    infoYear = ndvi.dates[t].getUTCFullYear();
    showLayer('ndvi');
}
Object.assign(host, {
    // Chart line colour for a year under "Crop type": the crop's colour, darkened if too pale to see on white.
    cropColour: (year) => {
        const c = cropAt(year);
        if (!c) return '#555555'; // no crop map for this year yet
        const rgb = [1, 3, 5].map((i) => parseInt(c.colour.slice(i, i + 2), 16));
        const light = 0.3 * rgb[0] + 0.6 * rgb[1] + 0.1 * rgb[2];
        return `rgb(${rgb.map((v) => Math.round(v * Math.min(1, 180 / light))).join(',')})`;
    },
    renderNdviRaster: (data, t) => mapDate(t),
    renderRgbRaster: (rgb, i) => { // the panel has already found the nearest visible image
        const point = analysis()?.observations[selection()];
        if (point) mapDate(point.tIndex);
    },
    loadRgbData,
    ensureProjectionRegistered: (crs) => { registerCrs(crs); return true; },
    findNearestDateIndex,
    hideNdviLegend: () => { shown.ndvi = false; redraw(); },
    onHighlight: (year) => { if (year !== null) renderInfo(year); else { infoYear = null; renderInfo(); } },
});


const cloud = document.getElementById('ndvi-settings-cloud');
cloud.addEventListener('input', () => {
    maxCloud = Number(cloud.value);
    document.getElementById('ndvi-settings-cloud-value').textContent = cloud.value;
    updateCloudCount();
});
cloud.addEventListener('change', () => {
    const dates = clearDates();
    if (dates.length && !dates.includes(dateIndex)) dateIndex = dates.reduce((a, b) => (Math.abs(b - dateIndex) < Math.abs(a - dateIndex) ? b : a));
    renderChart();
    renderHistory();
    redraw();
});

// ---- Layers panel -----------------------------------------------------------------
for (const name of ['ndvi', 'crop']) {
    const layer = name === 'ndvi' ? ndviLayer : cropLayer;
    document.getElementById(`${name}-toggle`).addEventListener('change', (e) => {
        if (e.target.checked) showLayer(name); else { shown[name] = false; redraw(); }
    });
    document.getElementById(`${name}-opacity`).addEventListener('input', (e) => {
        layer.setOpacity(e.target.value / 100);
        document.getElementById(`${name}-opacity-value`).textContent = e.target.value;
    });
}
document.getElementById('cube-extent-toggle').addEventListener('change', (e) => outlineLayer.setVisible(e.target.checked));
document.getElementById('cube-opacity').addEventListener('input', (e) => {
    outlineLayer.setOpacity(e.target.value / 100);
    document.getElementById('cube-opacity-value').textContent = e.target.value;
});

// Keeps the chart's selection ring with the map when a date is chosen from the map controls.
function stepToDate(t) {
    const k = analysis()?.observations.findIndex((o) => o.tIndex === t) ?? -1;
    if (k >= 0) selectObservation(k); else mapDate(t);
}

// Arrows the panel does not handle itself: crop years, and dates before a point has been picked.
window.addEventListener('keydown', (e) => {
    const across = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!across || /^(INPUT|SELECT)$/.test(e.target.tagName) && e.target.type === 'number') return;
    if (activeLayer() === 'crop' && crop) {
        e.preventDefault();
        e.stopPropagation();
        const year = crop.years[yearIndex + across];
        if (year !== undefined) showYear(year);
    } else if (activeLayer() === 'ndvi' && ndvi && selection() === null) {
        e.preventDefault();
        const dates = clearDates();
        const next = across > 0 ? dates.find((t) => t > dateIndex) : dates.findLast((t) => t < dateIndex);
        if (next !== undefined) stepToDate(next);
    } else if (e.target.type === 'range') {
        e.preventDefault(); // the panel moves the selection; stop a focused slider moving too
    }
}, { capture: true });

bindPanel();
bindWindow();
// Picking NDVI or true colour in the chart settings changes the map even before a date has been clicked.
document.querySelectorAll('input[name="ndvi-layer-mode"]').forEach((r) => r.addEventListener('change', redraw));

// ---- Start ------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
if (params.has('lat') && params.has('lon')) pixel = { lat: Number(params.get('lat')), lon: Number(params.get('lon')) };
loadCrop().then(() => { frame(crop); if (pixel) selectPixel(pixel.lon, pixel.lat); }).catch((e) => loadError('load-crop', 'Crop types', e));
loadNdvi().then(() => frame(ndvi)).catch((e) => loadError('load-ndvi', 'NDVI cube', e));
