import { Map, View } from 'ol';
import { useGeographic, transformExtent } from 'ol/proj';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';
import ImageLayer from 'ol/layer/Image';
import TileLayer from 'ol/layer/Tile';
import TileWMS from 'ol/source/TileWMS';
import ImageCanvas from 'ol/source/ImageCanvas';
import { Fill, Stroke, Style, Text } from 'ol/style';
import Feature from 'ol/Feature';
import LineString from 'ol/geom/LineString';
import Polygon from 'ol/geom/Polygon';
import Point from 'ol/geom/Point';
import { apply } from 'ol-mapbox-style';
import proj4 from 'proj4';
import { register as registerProj4 } from 'ol/proj/proj4';

// Zarr
import * as zarr from 'zarrita';

// Firebase
import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'firebase/auth';

// FlatGeobuf
import { deserialize as fgbDeserialize } from 'flatgeobuf/lib/mjs/geojson';
import GeoJSON from 'ol/format/GeoJSON';
import { bbox as bboxStrategy } from 'ol/loadingstrategy';

useGeographic();

// Firebase config (same restor-poc-apps project used by the other openlayers apps
// in this repo — public client config, not a secret).
const firebaseConfig = {
    apiKey: "AIzaSyAzrhJkckakoJLnRThTDvNRwyE29k7DDGQ",
    authDomain: "restor-poc-apps-b3414.firebaseapp.com",
    projectId: "restor-poc-apps-b3414",
    storageBucket: "restor-poc-apps-b3414.appspot.com",
    messagingSenderId: "1043831538397",
    appId: "1:1043831538397:web:50d6c71e135234ef4b9134"
};

const firebase_app = initializeApp(firebaseConfig);
const auth = getAuth(firebase_app);
const provider = new GoogleAuthProvider();

// Fixed zarr stores this app samples — two independently-generated per-site
// datacubes: a derived NDVI timeseries, and a true-color RGB composite (see
// loadRgbData). Switchable in the UI via the legend's NDVI/Visible toggle.
const BUCKET_URL = 'https://storage.googleapis.com/restor-datacube';

// The sample area this app covers. `slug` names the per-site stores under
// sentinel2_ndvi/ and sentinel2_rgb/. `extent` is [minLon, minLat, maxLon, maxLat].
const SITES = {
    'star-of-the-west': {
        label: 'Star of the West',
        slug: 'star-of-the-west',
        extent: [-83.72781279677886, 43.29762812849104, -83.56556464151794, 43.37688517880135],
    },
};
const currentSiteKey = 'star-of-the-west';

function ndviStoreUrl() { return `${BUCKET_URL}/sentinel2_ndvi/${SITES[currentSiteKey].slug}_timeseries.zarr`; }
function rgbStoreUrl() { return `${BUCKET_URL}/sentinel2_rgb/${SITES[currentSiteKey].slug}_timeseries.zarr`; }

const DEFAULT_LAT = 43.337257;
const DEFAULT_LON = -83.646689;
const DEFAULT_ZOOM = 15;

function getUrlParameters() {
    const urlParams = new URLSearchParams(window.location.search);
    const lat = parseFloat(urlParams.get('lat'));
    const lon = parseFloat(urlParams.get('lon') ?? urlParams.get('lng'));
    return {
        lat: isNaN(lat) ? DEFAULT_LAT : lat,
        lon: isNaN(lon) ? DEFAULT_LON : lon,
        // Always open at the default zoom, whatever a stale ?zoom= in the URL says.
        zoom: DEFAULT_ZOOM,
    };
}

const urlParams = getUrlParameters();

// Both overlay layers get an explicit zIndex above the basemap's (default 0) —
// ol-mapbox-style's apply() manages its own basemap layers' insertion order in the
// map's layer collection in a way that isn't a reliable "always below layers added
// before it" guarantee (confirmed empirically: with no zIndex set, the basemap
// ended up painted on top of both layers below, hiding them entirely). zIndex
// bypasses collection order and pins the paint order directly.
const OVERLAY_Z_INDEX = 10;

// Layer the selected field is highlighted on.
const drawSource = new VectorSource();
// Selected-field highlight. With no NDVI date on the map it is an outline with a faint
// fill. While an NDVI date is showing it is outline-only (so the values inside stay
// visible) and the NDVI OUTSIDE the field is made more transparent (see outsideDim), which
// is what tells you which field the NDVI belongs to.
const SELECTED_OUTLINE = [new Style({ stroke: new Stroke({ color: '#ffffff', width: 2 }) })];
const SELECTED_OUTLINE_THIN = [new Style({ stroke: new Stroke({ color: '#ffffff', width: 1 }) })]; // while NDVI shows
const SELECTED_FILL = new Style({ fill: new Fill({ color: 'rgba(255, 255, 255, 0.15)' }) });
// How much more transparent the NDVI image is outside the selected field (0-1); set by the
// "Dim outside field" slider. Applied inside the NDVI layer only, never to the basemap.
let outsideDim = 0.1;
// Selected field's rings in the cube's CRS, for cutting the dim out of the NDVI canvas.
function fieldRingsInCrs(feature, crs) {
    if (!feature) return null;
    const geom = feature.getGeometry().clone();
    geom.transform(Math.abs(geom.getExtent()[0]) > 360 ? 'EPSG:3857' : 'EPSG:4326', crs);
    const polys = geom.getType() === 'MultiPolygon' ? geom.getCoordinates() : [geom.getCoordinates()];
    return polys.map((p) => p[0]);
}
const drawLayer = new VectorLayer({
    source: drawSource,
    zIndex: OVERLAY_Z_INDEX + 1,
    style: () => (currentRaster ? SELECTED_OUTLINE_THIN : [SELECTED_FILL, ...SELECTED_OUTLINE]),
});

// NDVI raster overlay for whichever date is clicked in the chart — no source yet,
// swapped in by renderNdviRaster(). zIndex kept below drawLayer's so the drawn
// polygon's outline stays visible on top of the raster.
// The source is created once and never swapped: a new date just redraws an offscreen
// canvas (see renderRasterLayer) and calls source.changed(), so no PNG encode/decode
// happens per slice — that was the bottleneck on large sites.
let currentRaster = null; // { canvas, extent: [minX, minY, maxX, maxY] and rings (selected field) in the cube's own CRS }
// The raster is drawn axis-aligned in the cube's own projection (UTM) and OpenLayers
// reprojects it to the view's Web Mercator, so the grid convergence is handled by
// OL/proj4 and there is no manual warping here. The source is created once the cube's
// CRS is known (see setRasterSourceCrs).
let ndviRasterSource = null;
let ndviRasterSourceCrs = null;
const ndviRasterLayer = new ImageLayer({ opacity: 0.85, zIndex: OVERLAY_Z_INDEX });
function setRasterSourceCrs(crs) {
    if (ndviRasterSourceCrs === crs) return;
    ndviRasterSourceCrs = crs;
    ndviRasterSource = new ImageCanvas({
        projection: crs,
        ratio: 1,
        canvasFunction: (extent, resolution, pixelRatio, size) => {
            const canvas = document.createElement('canvas');
            canvas.width = size[0];
            canvas.height = size[1];
            if (!currentRaster) return canvas;
            const [minX, minY, maxX, maxY] = currentRaster.extent;
            const sx = size[0] / (extent[2] - extent[0]);
            const sy = size[1] / (extent[3] - extent[1]);
            const ctx = canvas.getContext('2d');
            ctx.drawImage(currentRaster.canvas,
                (minX - extent[0]) * sx, (extent[3] - maxY) * sy,
                (maxX - minX) * sx, (maxY - minY) * sy);
            if (currentRaster.rings && outsideDim > 0) {
                // Knock back the NDVI everywhere except inside the selected field.
                ctx.globalCompositeOperation = 'destination-out';
                ctx.fillStyle = `rgba(0, 0, 0, ${outsideDim})`;
                ctx.beginPath();
                ctx.rect(0, 0, size[0], size[1]);
                for (const ring of currentRaster.rings) {
                    ring.forEach(([X, Y], i) => {
                        const px = (X - extent[0]) * sx, py = (extent[3] - Y) * sy;
                        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
                    });
                    ctx.closePath();
                }
                ctx.fill('evenodd');
                ctx.globalCompositeOperation = 'source-over';
            }
            return canvas;
        },
    });
    ndviRasterLayer.setSource(ndviRasterSource);
}

const map = new Map({
    target: 'map',
    layers: [ndviRasterLayer, drawLayer],
    view: new View({ center: [urlParams.lon, urlParams.lat], zoom: urlParams.zoom }),
});



// ---- Annual NLCD land cover (USGS/MRLC, public domain) ----------------------
// Served by MRLC's GeoServer as WMS (no XYZ/WMTS endpoint), tiled client-side
// with TileWMS. Collection 1.1 land cover for 2024 (the product released in 2025);
// CONUS only. The "-wmstest" suffix is MRLC's own layer name.
const nlcdLayer = new TileLayer({
    visible: false,
    opacity: 0.75,
    zIndex: OVERLAY_Z_INDEX + 1,
    source: new TileWMS({
        url: 'https://www.mrlc.gov/geoserver/mrlc_display/wms',
        params: { LAYERS: 'Annual_NLCD_LndCov_2024_CU_C1V1-wmstest', TILED: true, FORMAT: 'image/png', TRANSPARENT: true },
        crossOrigin: 'anonymous',
        attributions: 'Land cover: Annual NLCD, USGS (public domain)',
    }),
});
map.addLayer(nlcdLayer);

// "Forest classes only": the MRLC server ignores client styling (SLD), so tiles are
// recoloured in the browser instead. The WMS returns the official NLCD palette, so
// any pixel that isn't one of the three forest colours — 41 deciduous, 42 evergreen,
// 43 mixed — is made transparent. The server sends CORS headers, so pixels are readable.
const NLCD_FOREST_RGB = [[104, 170, 99], [28, 99, 48], [181, 201, 142]];
function forestOnlyTileLoader(imageTile, src) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const px = data.data;
        for (let i = 0; i < px.length; i += 4) {
            let keep = false;
            for (const [r, g, b] of NLCD_FOREST_RGB) {
                if (Math.abs(px[i] - r) < 3 && Math.abs(px[i + 1] - g) < 3 && Math.abs(px[i + 2] - b) < 3) { keep = true; break; }
            }
            if (!keep) px[i + 3] = 0;
        }
        ctx.putImageData(data, 0, 0);
        imageTile.getImage().src = canvas.toDataURL('image/png');
    };
    img.onerror = () => imageTile.setState(3); // ol/TileState.ERROR
    img.src = src;
}
const nlcdDefaultTileLoader = nlcdLayer.getSource().getTileLoadFunction();
document.getElementById('nlcd-forest-only').addEventListener('change', (event) => {
    const source = nlcdLayer.getSource();
    source.setTileLoadFunction(event.target.checked ? forestOnlyTileLoader : nlcdDefaultTileLoader);
    source.refresh();
});
document.getElementById('nlcd-opacity').addEventListener('input', (event) => {
    nlcdLayer.setOpacity(event.target.value / 100);
    document.getElementById('nlcd-opacity-value').textContent = event.target.value;
});
document.getElementById('nlcd-toggle').addEventListener('change', (event) => {
    nlcdLayer.setVisible(event.target.checked);
});


// ---- Farm boundaries (FlatGeobuf, behind login) ------------------------------
// gs://restor-flatgeobuf/Star of the West/fields.fgb is a private bucket, so it is
// read through the fgb_proxy cloud function (Firebase ID token + HTTP range
// requests), same as openlayers/vector_tiles. Only the features in the current
// map extent are fetched (FlatGeobuf's spatial index).
const FGB_PROXY_URL = 'https://europe-west6-restor-gis.cloudfunctions.net/fgb_proxy';
const FARMS_FGB_SOURCE = 'star_of_the_west_fields';
const farmGeoJson = new GeoJSON();
const farmSource = new VectorSource({ strategy: bboxStrategy });
farmSource.setLoader(async function (extent, _resolution, projection, success, failure) {
    if (!current_user) {
        farmSource.removeLoadedExtent(extent);
        return;
    }
    try {
        const [minX, minY, maxX, maxY] = transformExtent(extent, projection, 'EPSG:4326');
        const headers = { Authorization: `Bearer ${await current_user.getIdToken()}` };
        const features = [];
        for await (const f of fgbDeserialize(`${FGB_PROXY_URL}?source=${FARMS_FGB_SOURCE}`, { minX, minY, maxX, maxY }, undefined, false, headers)) {
            features.push(farmGeoJson.readFeature(f, { featureProjection: projection, dataProjection: 'EPSG:4326' }));
        }
        farmSource.addFeatures(features);
        success?.(features);
    } catch (e) {
        console.error('Farm boundaries load error:', e);
        failure?.();
        farmSource.removeLoadedExtent(extent);
    }
});
const farmLayer = new VectorLayer({
    source: farmSource,
    visible: false,
    zIndex: OVERLAY_Z_INDEX + 3,
    style: farmFieldStyle,
});
map.addLayer(farmLayer);

// ---- Yield proxy (per farm field) -------------------------------------------------
// Metric: PEAK NDVI. Every 10 m pixel inside the field boundary is averaged, date by
// date (cloud-masked pixels skipped), and the field's value is the highest of those
// per-date values across the whole time series, i.e. the highest point on the chart,
// with the year it occurs in. Computed on click (which loads the cube); once the cube
// is loaded, all other loaded fields are computed in the background.
const YIELD_RAMP = ['#d73027', '#fc8d59', '#fee08b', '#d9ef8b', '#91cf60', '#1a9850'];
// Colour stretch: from the lowest peak NDVI among the loaded fields to just above the
// highest, recomputed as fields are computed (see updateYieldDomain).
const YIELD_DOMAIN = [0.6, 0.95];
const yieldState = { on: false, cubeReady: false, tonnes: false };
// Indicative conversion of the proxy to tonnes per hectare: a straight line from the 1-5 t/ha
// scale on the project's yield slide. NOT calibrated against measured yields.
const TONNES_NDVI_RANGE = [0.6, 0.95]; // peak NDVI that maps to 1 and to 5 t/ha
function yieldToTonnes(v) {
    const f = (v - TONNES_NDVI_RANGE[0]) / (TONNES_NDVI_RANGE[1] - TONNES_NDVI_RANGE[0]);
    return 1 + 4 * Math.max(0, Math.min(1, f));
}

const farmBaseStyle = new Style({
    stroke: new Stroke({ color: '#ff9800', width: 2 }),
    fill: new Fill({ color: 'rgba(255, 152, 0, 0.08)' }),
});
const farmSelectedNoFill = new Style({ stroke: new Stroke({ color: '#ffffff', width: 2 }) });
const farmSelectedThin = new Style({ stroke: new Stroke({ color: '#ffffff', width: 1 }) });
const yieldStyleCache = {};
function updateYieldDomain() {
    let lo = Infinity, hi = -Infinity;
    for (const f of farmSource.getFeatures()) {
        const v = f.get('yieldValue');
        if (typeof v !== 'number') continue;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
    }
    if (!(hi > lo)) return;
    YIELD_DOMAIN[0] = lo;
    YIELD_DOMAIN[1] = hi + 0.03 * (hi - lo); // a little headroom so the top field isn't off the scale
}
function yieldColorIndex(v) {
    // In t/ha mode the colours use the fixed 1-5 t/ha scale so they match the legend.
    const [d0, d1] = yieldState.tonnes ? TONNES_NDVI_RANGE : YIELD_DOMAIN;
    const f = (v - d0) / (d1 - d0);
    return Math.max(0, Math.min(YIELD_RAMP.length - 1, Math.floor(f * YIELD_RAMP.length)));
}
function farmFieldStyle(feature) {
    if (feature === selectedFarmFeature) return currentRaster ? farmSelectedThin : farmSelectedNoFill; // plain white outline, no orange or fill (keeps NDVI visible)
    if (!yieldState.on) return farmBaseStyle;
    const v = feature.get('yieldValue');
    if (v === undefined || v === null) return farmBaseStyle; // not computed yet / no usable data
    const idx = yieldColorIndex(v);
    return yieldStyleCache[idx] ??= new Style({
        stroke: new Stroke({ color: '#ff9800', width: 2 }),
        fill: new Fill({ color: YIELD_RAMP[idx] + 'b3' }),
    });
}

// Site area comes from the FlatGeobuf ACRES attribute (see fieldAreaHa); this returns the
// peak NDVI (and its year) for one field polygon (lon/lat).
function computeFieldYield(ndviData, geometry) {
    if (!ensureProjectionRegistered(ndviData.crs)) return null;
    const polygon = geometry.clone();
    if (ndviData.crs !== 'EPSG:4326') polygon.transform('EPSG:4326', ndviData.crs);
    const observations = computeObservations(ndviData, polygon);
    if (observations.length === 0) return { value: null, year: null, outside: true }; // no cube pixels under the field
    let value = null, year = null;
    for (const o of observations) {
        if (Number.isFinite(o.ndvi) && (value === null || o.ndvi > value)) { value = o.ndvi; year = o.date.getUTCFullYear(); }
    }
    return { value, year };
}

const HA_PER_ACRE = 0.40468564224;
// Field area in hectares from the file's ACRES attribute (no geometry maths needed).
function fieldAreaHa(feature) {
    const acres = Number(feature.get('ACRES'));
    return Number.isFinite(acres) && acres > 0 ? acres * HA_PER_ACRE : null;
}

function storeFieldYield(feature, result) {
    feature.set('yieldValue', result ? result.value : null);
    feature.set('yieldYear', result ? result.year : null);
    feature.set('yieldOutside', !!(result && result.outside));
}

// Site details (farm name as the panel title, then crop, area and yield proxy) live at
// the top of the NDVI timeseries panel.
function updateYieldReadout(feature) {
    const titleEl = document.getElementById('ndvi-panel-title');
    const infoEl = document.getElementById('ndvi-site-info');
    if (!feature) { titleEl.textContent = 'NDVI timeseries'; infoEl.innerHTML = ''; return; }
    const fieldId = feature.get('FIELD_ID');
    titleEl.innerHTML = escapeHtml(String(feature.get('FARM_NAME') || feature.get('FIELD_NAME') || 'Field'))
        + (fieldId ? `<span class="panel-title-id" title="Field ID">${escapeHtml(String(fieldId))}</span>` : '');
    const items = [];
    const item = (label, valueHtml, { tip, cls = '' } = {}) =>
        `<div class="info-item"${tip ? ` title="${tip}"` : ''}><span class="info-label">${label}</span><span class="info-value ${cls}">${valueHtml}</span></div>`;
    const crop = feature.get('CROP');
    items.push(item('Crop', crop ? `<b>${escapeHtml(String(crop))}</b>` : '\u2013', { cls: 'crop', tip: crop ? escapeHtml(String(crop)) : '' }));
    const areaHa = fieldAreaHa(feature);
    items.push(item('Site area', areaHa !== null ? `<b>${areaHa.toFixed(1)}</b> <span class="info-unit">ha</span>` : '\u2013'));
    const v = feature.get('yieldValue');
    if (v === undefined) {
        items.push(item('Yield proxy', 'Computing\u2026'));
    } else if (v === null) {
        items.push(item('Yield proxy', feature.get('yieldOutside') ? 'Outside data cube' : 'No clear scenes'));
    } else {
        const chip = `<span class="ndvi-chip" style="background:${YIELD_RAMP[yieldColorIndex(v)]}"></span>`;
        if (yieldState.tonnes) {
            const t = yieldToTonnes(v);
            items.push(item('Yield',
                `${chip}<b>${t.toFixed(1)}</b> <span class="info-unit">t/ha</span><span class="info-year">${feature.get('yieldYear')}</span>`,
                { tip: 'Indicative, not calibrated: peak NDVI 0.60 is shown as 1 t/ha and 0.95 as 5 t/ha' }));
            if (areaHa !== null) items.push(item('Total', `<b>${(t * areaHa).toFixed(1)}</b> <span class="info-unit">t</span>`, { tip: 'Yield (t/ha) x site area (ha)' }));
        } else {
            items.push(item('Yield proxy', `${chip}<b>${v.toFixed(3)}</b><span class="info-year">${feature.get('yieldYear')}</span>`,
                { tip: 'Highest NDVI on the chart, and the year it occurs' }));
        }
    }
    infoEl.innerHTML = items.join('');
}

let yieldQueueRunning = false;
function setYieldNote(text) {
    const el = document.getElementById('yield-note');
    el.textContent = text || '';
    el.hidden = !text;
}

async function computeYieldForLoadedFields(selectedFeature) {
    if (!yieldState.cubeReady && yieldState.on) setYieldNote('Loading NDVI data\u2026');
    const ndviData = await loadNdviData();
    yieldState.cubeReady = true;
    if (selectedFeature && selectedFeature.get('yieldValue') === undefined) {
        storeFieldYield(selectedFeature, computeFieldYield(ndviData, selectedFeature.getGeometry()));
    }
    updateYieldDomain();
    updateYieldReadout(selectedFeature);
    farmLayer.changed();
    if (yieldQueueRunning) return;
    yieldQueueRunning = true;
    try {
        for (;;) {
            const todo = farmSource.getFeatures().filter((f) => f.get('yieldValue') === undefined);
            if (todo.length === 0) break;
            for (const f of todo.slice(0, 4)) {
                storeFieldYield(f, computeFieldYield(ndviData, f.getGeometry()));
            }
            updateYieldDomain();
            farmLayer.changed();
            if (yieldState.on) setYieldNote(`Calculating\u2026 ${farmSource.getFeatures().filter((f) => f.get('yieldValue') !== undefined).length} of ${farmSource.getFeatures().length} fields`);
            await new Promise((r) => setTimeout(r, 0)); // let the UI breathe between batches
        }
    } finally {
        yieldQueueRunning = false;
        setYieldNote('');
        if (selectedFarmFeature) updateYieldReadout(selectedFarmFeature); // chip colour follows the final stretch
    }
}
// Fields that load after the cube is ready (panning to new areas) get computed too.
farmSource.on('addfeature', () => { if (yieldState.cubeReady || yieldState.on) computeYieldForLoadedFields(null).catch((e) => console.error('Yield computation failed:', e)); });

function syncYieldControls() {
    const farmsOn = document.getElementById('farms-toggle').checked;
    document.getElementById('yield-toggle').disabled = !farmsOn;
    document.getElementById('yield-options').style.opacity = farmsOn ? '' : '0.5';
    if (!farmsOn && yieldState.on) {
        document.getElementById('yield-toggle').checked = false;
        yieldState.on = false;
        setYieldNote('');
    }
    const unitsBtn = document.getElementById('yield-units-button');
    unitsBtn.disabled = !yieldState.on;
    document.getElementById('yield-chart-button').disabled = !yieldState.on;
    if (!yieldState.on && yieldState.tonnes) setYieldTonnes(false);
    farmLayer.changed();
}
function setYieldTonnes(on) {
    yieldState.tonnes = on;
    const btn = document.getElementById('yield-units-button');
    btn.classList.toggle('active', on);
    btn.textContent = on ? 'Show as NDVI' : 'Show as t/ha';
    if (typeof ycDialog !== 'undefined' && !ycDialog.hidden) drawYieldChart();
    document.getElementById('yield-legend').hidden = !on;
    farmLayer.changed();
    if (selectedFarmFeature) updateYieldReadout(selectedFarmFeature);
}
document.getElementById('yield-units-button').addEventListener('click', () => setYieldTonnes(!yieldState.tonnes));
// "About the yield proxy" dialog: the (i) button opens it; the x, a click on the
// dimmed backdrop, or Escape closes it. The button sits inside the checkbox's label,
// so its click must not also toggle the layer.
const yieldInfo = document.getElementById('yield-info');
document.getElementById('yield-info-button').addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    yieldInfo.hidden = false;
});
document.getElementById('yield-info-close').addEventListener('click', () => { yieldInfo.hidden = true; });
yieldInfo.addEventListener('click', (event) => { if (event.target === yieldInfo) yieldInfo.hidden = true; });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') yieldInfo.hidden = true; });
document.getElementById('yield-toggle').addEventListener('change', (event) => {
    yieldState.on = event.target.checked;
    syncYieldControls();
    // Turning the layer on starts the calculation itself (loading the data cube if needed);
    // it no longer waits for a field to be clicked first.
    if (yieldState.on) computeYieldForLoadedFields(selectedFarmFeature).catch((e) => { console.error('Yield computation failed:', e); setYieldNote('Could not load the NDVI data'); });
    else setYieldNote('');
});

document.getElementById('farms-toggle').addEventListener('change', (event) => {
    farmLayer.setVisible(event.target.checked);
    // Hiding the farm boundaries also drops the selected field (its red highlight and
    // the NDVI chart/overlay), since there is nothing left to select it from.
    if (!event.target.checked) clearSelection();
    syncYieldControls();
    if (event.target.checked && !current_user) {
        document.getElementById('farms-note').hidden = false;
    }
});

// ---- Distance grid ---------------------------------------------------------
// A line-only grid (no fill) of 0.5 mile / 1 km / 2 km squares for the visible
// extent. OpenLayers' Graticule only does degrees, so the grid is built in a
// site-centred metric projection (true metres) and each line is densified and
// transformed back to lon/lat. Rebuilt on every moveend.
const MAX_GRID_LINES = 150;
const gridSource = new VectorSource();
const gridLayer = new VectorLayer({
    source: gridSource,
    zIndex: OVERLAY_Z_INDEX + 2,
    style: new Style({ stroke: new Stroke({ color: 'rgba(255, 255, 255, 0.9)', width: 1 }) }),
});
map.addLayer(gridLayer);
let gridSizeMeters = 0;
// Transverse Mercator centred on this site's own meridian: true metres, but with
// grid north = true north across the site, so the lines run straight up/down and
// left/right on the map. (The standard UTM zone's central meridian is ~2.6 degrees
// away here, which tilts a UTM grid visibly against the map.)
const siteExtent = Object.values(SITES)[0].extent;
const GRID_PROJ_DEF = `+proj=tmerc +lat_0=0 +lon_0=${(siteExtent[0] + siteExtent[2]) / 2} +k=1 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs`;

const SECTION_M = 1609.344; // one mile: nominal size of a survey section (label sizing and the regular-grid fallback)
function updateGrid() {
    gridSource.clear();
    forestCellSource.clear();
    forestRequestId++;
    const note = document.getElementById('grid-note');
    note.hidden = true;
    note.textContent = 'Zoom in to see this grid';
    if (!gridSizeMeters) { setForestNote(forestCellLayer.getVisible() || reforestLayer.getVisible() ? 'Choose a grid size above' : ''); return; }
    const [w, s, e, n] = map.getView().calculateExtent(map.getSize());
    // The BLM option follows the real US Public Land Survey section lines; if that
    // data is missing here or the service fails, it falls back to a regular one-mile grid.
    if (gridSizeMeters === SECTION_M) { updateSurveyGrid(w, s, e, n, forestRequestId); return; }
    drawRegularGrid(w, s, e, n);
}

function drawRegularGrid(w, s, e, n) {
    const note = document.getElementById('grid-note');
    const toUtm = proj4('EPSG:4326', GRID_PROJ_DEF);
    // UTM bbox of the visible extent (sample the edges: lat/lon boxes are curved in UTM).
    let minE = Infinity, minN = Infinity, maxE = -Infinity, maxN = -Infinity;
    for (let i = 0; i <= 10; i++) {
        const lon = w + (e - w) * i / 10, lat = s + (n - s) * i / 10;
        for (const [x, y] of [[lon, s], [lon, n], [w, lat], [e, lat]]) {
            const [ux, uy] = toUtm.forward([x, y]);
            minE = Math.min(minE, ux); maxE = Math.max(maxE, ux);
            minN = Math.min(minN, uy); maxN = Math.max(maxN, uy);
        }
    }
    const size = gridSizeMeters;
    const e0 = Math.floor(minE / size) * size, e1 = Math.ceil(maxE / size) * size;
    const n0 = Math.floor(minN / size) * size, n1 = Math.ceil(maxN / size) * size;
    if ((e1 - e0) / size > MAX_GRID_LINES || (n1 - n0) / size > MAX_GRID_LINES) {
        note.hidden = false;
        setForestNote('Zoom in to estimate forest cover');
        return;
    }
    scheduleForestCover({ e0, e1, n0, n1, size, toUtm });
    const STEPS = 20;
    const features = [];
    const line = (pts) => features.push(new Feature(new LineString(pts.map((p) => toUtm.inverse(p)))));
    for (let x = e0; x <= e1; x += size) {
        line(Array.from({ length: STEPS + 1 }, (_, i) => [x, n0 + (n1 - n0) * i / STEPS]));
    }
    for (let y = n0; y <= n1; y += size) {
        line(Array.from({ length: STEPS + 1 }, (_, i) => [e0 + (e1 - e0) * i / STEPS, y]));
    }
    gridSource.addFeatures(features);
}

// ---- Forest cover per grid cell -------------------------------------------------
// Estimate: one NLCD GetMap image (about 30 m pixels, capped at 1024 px a side so
// large views are coarser) covers the visible grid; every valid pixel is assigned to
// its grid cell, and a cell's value is forest pixels (NLCD 41/42/43, recognised by
// palette colour) / pixels with data. Cells are drawn as polygons, darker green =
// more forest. Only recomputed after the map stops moving.
const forestCellSource = new VectorSource();
const FOREST_RAMP = ['#edf8e9', '#c7e9c0', '#a1d99b', '#74c476', '#41ab5d', '#238b45', '#006d2c', '#00441b'];
const forestStyleCache = {};
// Both colourings label each cell at its top-left (north-west) corner.
function cellCornerPoint(feature) {
    let p = feature.get('nwPoint');
    if (!p) {
        // The polygon's own top-left vertex (survey sections are slightly skewed, so the
        // bounding-box corner can lie outside the cell).
        const g = feature.getGeometry();
        const [minX, minY, maxX, maxY] = g.getExtent();
        const w = maxX - minX || 1, h = maxY - minY || 1;
        let best = null, bestScore = Infinity;
        for (const [x, y] of g.getCoordinates()[0]) {
            const score = (x - minX) / w + (maxY - y) / h;
            if (score < bestScore) { bestScore = score; best = [x, y]; }
        }
        p = new Point(best);
        feature.set('nwPoint', p, true);
    }
    return p;
}
function cellLabel(text, color) {
    return new Text({
        text,
        overflow: true,
        textAlign: 'left',
        textBaseline: 'top',
        offsetX: 8,
        offsetY: 8,
        font: '600 11px -apple-system, BlinkMacSystemFont, sans-serif',
        fill: new Fill({ color }),
    });
}
// Fill on the polygon, plus the label drawn on the corner point.
function cellStyles(fillColor, text) {
    const styles = [new Style({ fill: new Fill({ color: fillColor }) })];
    if (text) styles.push(new Style({ geometry: cellCornerPoint, text }));
    return styles;
}
function cellIsBigOnScreen(resolution) {
    // `resolution` is Web Mercator metres per pixel, which overstates ground metres by 1/cos(lat).
    const lat = map.getView().getCenter()[1];
    return gridSizeMeters / Math.cos(lat * Math.PI / 180) / resolution > 40;
}
function forestCellStyle(feature, resolution) {
    const f = feature.get('forest');
    const idx = Math.min(FOREST_RAMP.length - 1, Math.floor(f * FOREST_RAMP.length));
    const pct = Math.round(f * 100);
    const label = cellIsBigOnScreen(resolution);
    const key = `${idx}|${label ? pct : ''}`;
    return forestStyleCache[key] ??= cellStyles(FOREST_RAMP[idx] + 'cc', label ? cellLabel(`${pct}%`, idx >= 5 ? '#fff' : '#222') : null);
}
const forestCellLayer = new VectorLayer({
    source: forestCellSource,
    visible: false,
    zIndex: OVERLAY_Z_INDEX + 1.5,
    style: forestCellStyle,
});
map.addLayer(forestCellLayer);

let forestRequestId = 0;
let forestTimer = null;
let lastForestParams = null;
function setForestNote(text) {
    const el = document.getElementById('forest-cells-note');
    el.textContent = text;
    el.hidden = !text || !(forestCellLayer.getVisible() || reforestLayer.getVisible());
}

function scheduleForestCover(params) {
    lastForestParams = params;
    clearTimeout(forestTimer);
    if (!forestCellLayer.getVisible() && !reforestLayer.getVisible()) return;
    setForestNote('Estimating forest cover…');
    const requestId = ++forestRequestId;
    forestTimer = setTimeout(() => {
        const run = params.cells ? computeForestCoverCells(params.cells, requestId) : computeForestCover(params, requestId);
        Promise.resolve(run).catch((e) => {
            console.error('Forest cover estimate failed:', e);
            if (requestId === forestRequestId) setForestNote('Could not estimate forest cover');
        });
    }, 500);
}

async function computeForestCover({ e0, e1, n0, n1, size, toUtm }, requestId) {
    try {
        // Lon/lat bbox of the cell block (sample its edges — it is slightly curved).
        let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
        for (let i = 0; i <= 10; i++) {
            const x = e0 + (e1 - e0) * i / 10, y = n0 + (n1 - n0) * i / 10;
            for (const p of [[x, n0], [x, n1], [e0, y], [e1, y]]) {
                const [lon, lat] = toUtm.inverse(p);
                minLon = Math.min(minLon, lon); maxLon = Math.max(maxLon, lon);
                minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
            }
        }
        const midLat = (minLat + maxLat) / 2;
        const degLat = 30 / 111320, degLon = degLat / Math.cos(midLat * Math.PI / 180);
        const W = Math.min(1024, Math.ceil((maxLon - minLon) / degLon));
        const H = Math.min(1024, Math.ceil((maxLat - minLat) / degLat));
        const url = 'https://www.mrlc.gov/geoserver/mrlc_display/wms?' + new URLSearchParams({
            service: 'WMS', version: '1.1.1', request: 'GetMap',
            layers: 'Annual_NLCD_LndCov_2024_CU_C1V1-wmstest', styles: '', srs: 'EPSG:4326',
            bbox: [minLon, minLat, maxLon, maxLat].join(','), width: W, height: H,
            format: 'image/png', transparent: 'true',
        });
        const img = new Image();
        img.crossOrigin = 'anonymous';
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error('NLCD image failed to load')); img.src = url; });
        if (requestId !== forestRequestId) return;
        const canvas = document.createElement('canvas');
        canvas.width = W; canvas.height = H;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const px = ctx.getImageData(0, 0, W, H).data;

        const nCols = Math.round((e1 - e0) / size), nRows = Math.round((n1 - n0) / size);
        const total = new Uint32Array(nCols * nRows), forest = new Uint32Array(nCols * nRows);
        const dLon = (maxLon - minLon) / W, dLat = (maxLat - minLat) / H;
        for (let j = 0; j < H; j++) {
            const lat = maxLat - (j + 0.5) * dLat;
            for (let i = 0; i < W; i++) {
                const k = (j * W + i) * 4;
                if (px[k + 3] === 0) continue; // no data
                const [x, y] = toUtm.forward([minLon + (i + 0.5) * dLon, lat]);
                const c = Math.floor((x - e0) / size), r = Math.floor((y - n0) / size);
                if (c < 0 || r < 0 || c >= nCols || r >= nRows) continue;
                const cell = r * nCols + c;
                total[cell]++;
                for (const [fr, fg, fb] of NLCD_FOREST_RGB) {
                    if (Math.abs(px[k] - fr) < 3 && Math.abs(px[k + 1] - fg) < 3 && Math.abs(px[k + 2] - fb) < 3) { forest[cell]++; break; }
                }
            }
        }
        if (requestId !== forestRequestId) return;
        const features = [];
        for (let r = 0; r < nRows; r++) {
            for (let c = 0; c < nCols; c++) {
                const cell = r * nCols + c;
                if (!total[cell]) continue;
                const x = e0 + c * size, y = n0 + r * size;
                const ring = [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]].map((p) => toUtm.inverse(p));
                const feat = new Feature(new Polygon([ring]));
                feat.set('forest', forest[cell] / total[cell]);
                features.push(feat);
            }
        }
        forestCellSource.clear();
        forestCellSource.addFeatures(features);
        setForestNote('');
    } catch (e) {
        console.error('Forest cover estimate failed:', e);
        if (requestId === forestRequestId) setForestNote('Could not estimate forest cover');
    }
}
// ---- BLM survey grid (US Public Land Survey System) ------------------------------
// Farm fields in the US Midwest follow the PLSS: 1-mile sections. The BLM publishes the
// section polygons; they are downloaded for the view and drawn exactly as published, so
// the grid follows the real survey lines (which drift and jog) instead of a rigid lattice.
const PLSS_SECTION_URL = 'https://gis.blm.gov/arcgis/rest/services/Cadastral/BLM_Natl_PLSS_CadNSDI/MapServer/2/query';
const PLSS_MAX_VIEW_DEG = 0.35; // widest view (degrees of longitude) the survey grid is drawn for
let plssCache = null; // { bbox: [w, s, e, n], quarters: [lon/lat section rings] }

async function loadSurveySections(w, s, e, n) {
    if (plssCache) {
        const [cw, cs, ce, cn] = plssCache.bbox;
        if (w >= cw && s >= cs && e <= ce && n <= cn) return plssCache.quarters;
    }
    const padX = (e - w) * 0.5, padY = (n - s) * 0.5;
    const bbox = [w - padX, s - padY, e + padX, n + padY];
    const quarters = await fetchSurveySections(bbox);
    plssCache = { bbox, quarters };
    return quarters;
}

async function fetchSurveySections(bbox) {
    const params = new URLSearchParams({
        geometry: bbox.join(','), geometryType: 'esriGeometryEnvelope', inSR: '4326', outSR: '4326',
        spatialRel: 'esriSpatialRelIntersects', outFields: 'FRSTDIVID', returnGeometry: 'true', f: 'geojson',
    });
    const response = await fetch(`${PLSS_SECTION_URL}?${params}`);
    if (!response.ok) throw new Error(`PLSS request failed: ${response.status}`);
    const json = await response.json();
    if (json.error) throw new Error(`PLSS error: ${json.error.message}`);
    const quarters = [];
    for (const f of json.features || []) {
        const g = f.geometry;
        if (!g) continue;
        const polys = g.type === 'MultiPolygon' ? g.coordinates : [g.coordinates];
        for (const p of polys) quarters.push(p[0]); // outer ring of each section, as published
    }
    return quarters;
}

async function updateSurveyGrid(w, s, e, n, requestId) {
    const note = document.getElementById('grid-note');
    if (e - w > PLSS_MAX_VIEW_DEG) {
        note.hidden = false;
        setForestNote('Zoom in to estimate forest cover');
        return;
    }
    let quarters = [];
    try {
        quarters = await loadSurveySections(w, s, e, n);
    } catch (err) {
        console.error('Survey grid unavailable:', err);
    }
    if (requestId !== forestRequestId) return; // the view or grid size changed meanwhile
    const inView = quarters.filter((ring) => {
        const xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1]);
        return Math.max(...xs) >= w && Math.min(...xs) <= e && Math.max(...ys) >= s && Math.min(...ys) <= n;
    });
    if (inView.length === 0) {
        // No survey data here (or the service is down): fall back to the regular grid.
        drawRegularGrid(w, s, e, n);
        note.textContent = 'No survey lines here: showing a regular grid';
        note.hidden = false;
        return;
    }
    gridSource.addFeatures(inView.map((ring) => new Feature(new LineString(ring))));
    scheduleForestCover({ cells: inView });
}

// Forest share for arbitrary cell polygons (the survey quarters): sample the same NLCD
// image and count the forest pixels whose centre lies inside each cell.
async function forestFractionsForCells(cells, stillWanted = () => true) {
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    for (const ring of cells) for (const [lon, lat] of ring) {
        minLon = Math.min(minLon, lon); maxLon = Math.max(maxLon, lon);
        minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
    }
    const midLat = (minLat + maxLat) / 2;
    const degLat = 30 / 111320, degLon = degLat / Math.cos(midLat * Math.PI / 180);
    const W = Math.min(1024, Math.ceil((maxLon - minLon) / degLon));
    const H = Math.min(1024, Math.ceil((maxLat - minLat) / degLat));
    const url = 'https://www.mrlc.gov/geoserver/mrlc_display/wms?' + new URLSearchParams({
        service: 'WMS', version: '1.1.1', request: 'GetMap',
        layers: 'Annual_NLCD_LndCov_2024_CU_C1V1-wmstest', styles: '', srs: 'EPSG:4326',
        bbox: [minLon, minLat, maxLon, maxLat].join(','), width: W, height: H,
        format: 'image/png', transparent: 'true',
    });
    const img = new Image();
    img.crossOrigin = 'anonymous';
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error('NLCD image failed to load')); img.src = url; });
    if (!stillWanted()) return null;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(0, 0, W, H).data;
    const sx = W / (maxLon - minLon), sy = H / (maxLat - minLat);
    return cells.map((ring) => {
        const pr = ring.map(([lon, lat]) => [(lon - minLon) * sx, (maxLat - lat) * sy]);
        const path = new Path2D();
        pr.forEach(([x, y], i) => (i === 0 ? path.moveTo(x, y) : path.lineTo(x, y)));
        path.closePath();
        const x0 = Math.max(0, Math.floor(Math.min(...pr.map((p) => p[0])))), x1 = Math.min(W - 1, Math.ceil(Math.max(...pr.map((p) => p[0]))));
        const y0 = Math.max(0, Math.floor(Math.min(...pr.map((p) => p[1])))), y1 = Math.min(H - 1, Math.ceil(Math.max(...pr.map((p) => p[1]))));
        let total = 0, forest = 0;
        for (let j = y0; j <= y1; j++) {
            for (let i = x0; i <= x1; i++) {
                if (!ctx.isPointInPath(path, i + 0.5, j + 0.5)) continue;
                const k = (j * W + i) * 4;
                if (px[k + 3] === 0) continue; // no data
                total++;
                for (const [fr, fg, fb] of NLCD_FOREST_RGB) {
                    if (Math.abs(px[k] - fr) < 3 && Math.abs(px[k + 1] - fg) < 3 && Math.abs(px[k + 2] - fb) < 3) { forest++; break; }
                }
            }
        }
        return total ? forest / total : null;
    });
}

async function computeForestCoverCells(cells, requestId) {
    const fractions = await forestFractionsForCells(cells, () => requestId === forestRequestId);
    if (!fractions || requestId !== forestRequestId) return;
    const features = [];
    cells.forEach((ring, i) => {
        if (fractions[i] === null) return;
        const feat = new Feature(new Polygon([ring]));
        feat.set('forest', fractions[i]);
        features.push(feat);
    });
    forestCellSource.clear();
    forestCellSource.addFeatures(features);
    setForestNote('');
}

// ---- Reforestation target ----------------------------------------------------
// Same per-cell forest share as above, shown as target minus current cover (in
// percentage points): positive = forest to add (greens), negative = forest to
// remove (oranges). Labels are drawn when cells are big enough on screen.
const REFOREST_ADD_RAMP = ['#e5f5e0', '#c7e9c0', '#a1d99b', '#74c476', '#41ab5d', '#238b45', '#00441b'];
const REFOREST_CUT_RAMP = ['#fee6ce', '#fdd0a2', '#fdae6b', '#fd8d3c', '#e6550d', '#a63603'];
const reforestStyleCache = {};
function reforestTarget() {
    const v = parseFloat(document.getElementById('reforest-target').value);
    return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 60;
}
function reforestStyle(feature, resolution) {
    const delta = Math.round(reforestTarget() - feature.get('forest') * 100);
    const label = cellIsBigOnScreen(resolution) ? (delta > 0 ? `+${delta}%` : delta < 0 ? `\u2212${-delta}%` : '0%') : '';
    const key = `${delta}|${label}`;
    if (!reforestStyleCache[key]) {
        const bin = Math.min(Math.floor(Math.abs(delta) / 10), (delta >= 0 ? REFOREST_ADD_RAMP : REFOREST_CUT_RAMP).length - 1);
        const color = delta === 0 ? '#ffffff55' : (delta > 0 ? REFOREST_ADD_RAMP : REFOREST_CUT_RAMP)[bin] + 'cc';
        const dark = delta > 0 ? bin >= 4 : delta < 0 ? bin >= 4 : false;
        reforestStyleCache[key] = cellStyles(color, label ? cellLabel(label, dark ? '#fff' : '#222') : null);
    }
    return reforestStyleCache[key];
}
const reforestLayer = new VectorLayer({
    source: forestCellSource,
    visible: false,
    zIndex: OVERLAY_Z_INDEX + 1.6,
    style: reforestStyle,
});
map.addLayer(reforestLayer);

function onForestLayerToggled() {
    document.getElementById('reforest-legend').hidden = !reforestLayer.getVisible();
    if (!forestCellLayer.getVisible() && !reforestLayer.getVisible()) {
        forestCellSource.clear();
        setForestNote('');
        return;
    }
    updateGrid();
}
// The cell colouring needs a grid: disable its controls while the grid is None, and
// fall back to Off if a grid is switched off while a colouring is selected.
function syncCellLayerControls() {
    const hasGrid = gridSizeMeters > 0;
    document.querySelectorAll('input[name="cell-layer"], #reforest-target').forEach((el) => { el.disabled = !hasGrid; });
    document.getElementById('cell-layer-options').style.opacity = hasGrid ? '' : '0.5';
    if (!hasGrid) {
        document.getElementById('cell-layer-none').checked = true;
        forestCellLayer.setVisible(false);
        reforestLayer.setVisible(false);
        onForestLayerToggled();
    }
}
syncCellLayerControls();
document.querySelectorAll('input[name="cell-layer"]').forEach((radio) => {
    radio.addEventListener('change', () => {
        if (!radio.checked) return;
        forestCellLayer.setVisible(radio.value === 'forest');
        reforestLayer.setVisible(radio.value === 'reforest');
        onForestLayerToggled();
    });
});
document.getElementById('reforest-target').addEventListener('input', () => reforestLayer.changed());

map.on('moveend', updateGrid);
const GRID_SIZES = [0, 1000, 2000, SECTION_M]; // None, 1 km, 2 km, BLM (survey sections, ~1 mile)
const gridSlider = document.getElementById('grid-size-slider');
function applyGridSlider() {
    const i = Number(gridSlider.value);
    gridSizeMeters = GRID_SIZES[i];
    document.querySelectorAll('#grid-slider .gs-labels button').forEach((b) => b.classList.toggle('active', Number(b.dataset.i) === i));
    syncCellLayerControls();
    updateGrid();
}
gridSlider.addEventListener('input', applyGridSlider); // step=1, so the thumb snaps to a marker
document.querySelectorAll('#grid-slider .gs-labels button').forEach((b) => {
    b.addEventListener('click', () => { gridSlider.value = b.dataset.i; applyGridSlider(); });
});
document.querySelector('#grid-slider .gs-labels button[data-i="0"]').classList.add('active');

// Basemap — MapTiler's satellite imagery style, same API key already used by the
// other openlayers apps in this repo.
const styleJson = 'https://api.maptiler.com/maps/satellite/style.json?key=67VOA297U9cciigsJVvm';
apply(map, styleJson);

// Keep the URL's lat/lon/zoom in sync with the current view, mirroring vector_tiles.
let urlSyncTimeout = null;
function scheduleUrlSync() {
    if (urlSyncTimeout) clearTimeout(urlSyncTimeout);
    urlSyncTimeout = setTimeout(() => {
        urlSyncTimeout = null;
        const view = map.getView();
        const center = view.getCenter();
        const params = new URLSearchParams();
        params.set('lon', center[0].toFixed(6));
        params.set('lat', center[1].toFixed(6));
        params.set('zoom', view.getZoom().toFixed(2));
        window.history.replaceState(null, '', `?${params.toString()}`);
    }, 400);
}
map.on('moveend', scheduleUrlSync);

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

let current_user = null;

const DEFAULT_LOGIN_ICON = `
    <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
        <circle cx="12" cy="7" r="4"></circle>
    </svg>
`;

// Farm boundaries need a signed-in user: reload them whenever auth changes.
function onAuthChangedRefreshFarms() {
    document.getElementById('farms-note').hidden = !!current_user || !farmLayer.getVisible();
    farmSource.clear();
}

// Until a user is signed in the whole app is covered by #login-gate (a grey screen
// with the app title); signing in hides it, signing out brings it back. The gate's
// button stays disabled until Firebase has reported the initial auth state, so a
// returning user's restored session doesn't flash a clickable sign-in prompt.
let authResolved = false;

// The sign-in gate is skipped when served from this machine so development doesn't
// need a login. Only the gate is skipped, not auth itself: the farm boundaries still
// need a real Firebase sign-in (the top-right button), because fgb_proxy verifies the
// ID token. Any other host — including the public GitHub Pages site — always gets
// the gate.
const IS_LOCAL_DEV = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);

function updateLoginButton() {
    onAuthChangedRefreshFarms();
    document.getElementById('login-gate').hidden = !!current_user || IS_LOCAL_DEV;
    document.getElementById('gate-login-button').disabled = !authResolved;
    const btn = document.getElementById('login-button');
    if (current_user) {
        btn.innerHTML = current_user.photoURL ? `<img src="${current_user.photoURL}" alt="" referrerpolicy="no-referrer">` : DEFAULT_LOGIN_ICON;
        btn.title = `Signed in as ${current_user.email || current_user.displayName || ''} — click to sign out`;
    } else {
        btn.innerHTML = DEFAULT_LOGIN_ICON;
        btn.title = 'Sign in with Google';
    }
}

// Restore an existing session on page load.
onAuthStateChanged(auth, (user) => {
    authResolved = true;
    current_user = user;
    updateLoginButton();
    if (user) preloadCubes();
});

// Once signed in (including a restored session at page load), start fetching both data
// cubes straight away instead of waiting for the first click / "Visible" switch.
function preloadCubes() {
    loadNdviData().catch((e) => console.error('NDVI cube preload failed:', e));
    loadRgbData().catch((e) => console.error('RGB cube preload failed:', e));
}

async function loginClicked() {
    if (current_user) {
        await signOut(auth);
        current_user = null;
        updateLoginButton();
        return;
    }
    try {
        const result = await signInWithPopup(auth, provider);
        current_user = result.user;
        preloadCubes();
    } catch (e) {
        console.error('Sign-in failed:', e);
    }
    updateLoginButton();
}

// ---------------------------------------------------------------------------
// Persistent chunk cache (IndexedDB)
// ---------------------------------------------------------------------------

// The per-site `_timeseries.zarr` stores are chunked `[time, ≤64, ≤64]` (see
// restor-servers' cloud_functions/datacube readme) — a few hundred chunk
// objects totalling 100+ MB per cube, all of which this app fetches in full
// on first use (see loadNdviData/loadRgbData below). GCS serves them with
// `Cache-Control: public, max-age=3600`, so the browser's own HTTP cache stops
// helping after an hour, and never helps at all on a different browser/device.
// This cache keeps chunk bytes in IndexedDB indefinitely instead, so a cold
// load only ever happens once per site per device.
//
// Freshness is tied to the store's `.zmetadata` object, which the datacube
// pipeline rewrites every time it regenerates or incrementally updates a site
// (see restor-servers' sentinel2_datacube.py) — so its Last-Modified changing
// is exactly the signal that means "this site's cube changed, don't trust
// what's cached for it." `.zmetadata` itself is always re-fetched over the
// network (never served from this cache) so that check is never stale.
// Last-Modified (not ETag) because it's a CORS-safelisted response header —
// readable via fetch() cross-origin without the bucket needing to explicitly
// expose it (see cors.json), unlike ETag.
const CHUNK_CACHE_DB = 'datacube-chunk-cache-v1';
const CHUNK_CACHE_STORE = 'chunks';

function openChunkCacheDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(CHUNK_CACHE_DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(CHUNK_CACHE_STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

// Memoized and allowed to fail soft — private browsing / disabled storage /
// blocked IndexedDB should degrade to network-only, not break the app.
let chunkCacheDbPromise = null;
function getChunkCacheDb() {
    if (!chunkCacheDbPromise) {
        chunkCacheDbPromise = openChunkCacheDb().catch((e) => {
            console.warn('IndexedDB chunk cache unavailable, falling back to network only:', e);
            return null;
        });
    }
    return chunkCacheDbPromise;
}

function idbGet(db, key) {
    return new Promise((resolve) => {
        const req = db.transaction(CHUNK_CACHE_STORE, 'readonly').objectStore(CHUNK_CACHE_STORE).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(undefined);
    });
}

function idbPut(db, key, value) {
    return new Promise((resolve) => {
        const tx = db.transaction(CHUNK_CACHE_STORE, 'readwrite');
        tx.objectStore(CHUNK_CACHE_STORE).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
    });
}

function idbDeletePrefix(db, prefix) {
    return new Promise((resolve) => {
        const store = db.transaction(CHUNK_CACHE_STORE, 'readwrite').objectStore(CHUNK_CACHE_STORE);
        const req = store.openCursor();
        req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) { resolve(); return; }
            if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix)) cursor.delete();
            cursor.continue();
        };
        req.onerror = () => resolve();
    });
}

// Wraps the `fetch` a zarr.FetchStore uses for every request (whole-object
// `get`s and ranged `getRange`s alike — both funnel through this) with the
// IndexedDB cache above. `.zmetadata` is the one path always sent over the
// network and used to detect a stale cache (see comment above); everything
// else is served from IndexedDB when present. `onEachRequest()` fires after
// every request (cache hit or network) so callers can surface progress.
function makeCachingFetch(storeUrl, onEachRequest) {
    return async (request) => {
        const url = request.url;
        const db = await getChunkCacheDb();

        if (url.endsWith('.zmetadata')) {
            const response = await fetch(request);
            if (db && response.ok) {
                const lastModified = response.headers.get('Last-Modified');
                const lastModifiedKey = `last-modified::${storeUrl}`;
                const bytes = new Uint8Array(await response.arrayBuffer());
                const previousLastModified = await idbGet(db, lastModifiedKey);
                if (lastModified && previousLastModified !== lastModified) {
                    await idbDeletePrefix(db, `chunk::${storeUrl}::`);
                    await idbPut(db, lastModifiedKey, lastModified);
                }
                onEachRequest();
                return new Response(bytes, { status: response.status });
            }
            onEachRequest();
            return response;
        }

        const cacheKey = `chunk::${storeUrl}::${url}::${request.headers.get('Range') || ''}`;
        if (db) {
            const cached = await idbGet(db, cacheKey);
            if (cached) {
                onEachRequest();
                return new Response(cached, { status: 200 });
            }
        }

        const response = await fetch(request);
        if (!response.ok) {
            onEachRequest();
            return response;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (db) idbPut(db, cacheKey, bytes); // fire-and-forget
        onEachRequest();
        return new Response(bytes, { status: response.status });
    };
}

// Total chunk requests a full read of `node` will make — used to turn the
// raw "requests completed so far" counter into a percentage.
function chunkCount(node) {
    return node.shape.reduce((total, dim, i) => total * Math.ceil(dim / node.chunks[i]), 1);
}

// ---------------------------------------------------------------------------
// Zarr NDVI loading
// ---------------------------------------------------------------------------

// The whole per-site datacube (a few hundred chunks, 100+ MB — see the cache
// comment above) is fetched and cached in full on first use rather than
// windowed to the drawn polygon's bounding box, because this app also needs
// the full spatial grid for the "show this date across the whole view" raster
// feature and for scrubbing quickly through dates — not just the AOI.
let ndviDataPromise = null;
const ndviPromisesBySite = {};

let ndviLoadedSites = {}; // site keys whose cube is fully in memory
function loadNdviData() {
    ndviDataPromise = ndviPromisesBySite[currentSiteKey];
    if (!ndviDataPromise) {
        const siteKey = currentSiteKey;
        const ZARR_STORE_URL = ndviStoreUrl();
        ndviDataPromise = ndviPromisesBySite[siteKey] = (async () => {
            let total = 0, loaded = 0;
            const onEachRequest = () => {
                loaded++;
                setNdviStatus(`Loading NDVI data…${total ? ` ${Math.min(100, Math.round((loaded / total) * 100))}%` : ''}`);
            };
            const rawStore = new zarr.FetchStore(ZARR_STORE_URL, { fetch: makeCachingFetch(ZARR_STORE_URL, onEachRequest) });
            const store = await zarr.withMaybeConsolidatedMetadata(rawStore);
            const root = await zarr.open(store, { kind: 'group' });

            const ndviNode = await zarr.open(root.resolve('ndvi'), { kind: 'array' });
            const xNode = await zarr.open(root.resolve('x'), { kind: 'array' });
            const yNode = await zarr.open(root.resolve('y'), { kind: 'array' });
            const timeNode = await zarr.open(root.resolve('time'), { kind: 'array' });

            total = chunkCount(ndviNode) + chunkCount(xNode) + chunkCount(yNode) + chunkCount(timeNode);

            const [ndvi, x, y, time] = await Promise.all([
                zarr.get(ndviNode), zarr.get(xNode), zarr.get(yNode), zarr.get(timeNode),
            ]);

            const dims = ndviNode.attrs['_ARRAY_DIMENSIONS'] || ['time', 'y', 'x'];
            if (dims.join(',') !== 'time,y,x') {
                throw new Error(`Unsupported ndvi array dimension order: ${dims.join(',')}`);
            }

            const crs = ndviNode.attrs['crs'];
            if (!crs) throw new Error('ndvi array has no "crs" attribute');

            const dates = decodeTimeCoordinate(time, timeNode.attrs);

            ndviLoadedSites[siteKey] = true;
            const sceneCloud = computeSceneCloud(ndvi);
            const cube = { ndvi, x, y, dates, crs, sceneCloud };
            lastNdviData = cube;
            updateCloudCount();
            return cube;
        })();
        // Don't cache a failed load: let the next click retry.
        ndviDataPromise.catch(() => { delete ndviPromisesBySite[siteKey]; });
    }
    return ndviDataPromise;
}

// A second, independently-generated datacube for the same site — a true-color
// RGB composite rather than a derived index. Preloaded in the background as soon as
// the user is signed in (see preloadCubes), alongside the NDVI cube. Its own
// time axis is a different length (103 dates vs. NDVI's, at last count, 138)
// and doesn't line up 1:1 with the NDVI series' dates — a separate acquisition/
// cloud-masking run — so selecting an NDVI observation looks up the *nearest*
// RGB date rather than assuming a matching index (see findNearestDateIndex).
let rgbDataPromise = null;
const rgbPromisesBySite = {};

function loadRgbData() {
    rgbDataPromise = rgbPromisesBySite[currentSiteKey];
    if (!rgbDataPromise) {
        const RGB_STORE_URL = rgbStoreUrl();
        rgbDataPromise = rgbPromisesBySite[currentSiteKey] = (async () => {
            let total = 0, loaded = 0;
            const onEachRequest = () => {
                loaded++;
                const label = document.getElementById('ndvi-layer-loading-text');
                if (label) {
                    label.textContent =
                        `Loading visible imagery…${total ? ` ${Math.min(100, Math.round((loaded / total) * 100))}%` : ''}`;
                }
            };
            const rawStore = new zarr.FetchStore(RGB_STORE_URL, { fetch: makeCachingFetch(RGB_STORE_URL, onEachRequest) });
            const store = await zarr.withMaybeConsolidatedMetadata(rawStore);
            const root = await zarr.open(store, { kind: 'group' });

            const rgbNode = await zarr.open(root.resolve('rgb'), { kind: 'array' });
            const xNode = await zarr.open(root.resolve('x'), { kind: 'array' });
            const yNode = await zarr.open(root.resolve('y'), { kind: 'array' });
            const timeNode = await zarr.open(root.resolve('time'), { kind: 'array' });

            total = chunkCount(rgbNode) + chunkCount(xNode) + chunkCount(yNode) + chunkCount(timeNode);

            const [rgb, x, y, time] = await Promise.all([
                zarr.get(rgbNode), zarr.get(xNode), zarr.get(yNode), zarr.get(timeNode),
            ]);

            const dims = rgbNode.attrs['_ARRAY_DIMENSIONS'] || ['time', 'band', 'y', 'x'];
            if (dims.join(',') !== 'time,band,y,x') {
                throw new Error(`Unsupported rgb array dimension order: ${dims.join(',')}`);
            }

            const crs = rgbNode.attrs['crs'];
            if (!crs) throw new Error('rgb array has no "crs" attribute');

            const dates = decodeTimeCoordinate(time, timeNode.attrs);

            return { rgb, x, y, dates, crs };
        })();
    }
    return rgbDataPromise;
}

// Index of whichever entry in `dates` is closest in time to `targetDate` —
// used to map an NDVI observation's date onto the RGB cube's own, differently-
// dated time axis (see loadRgbData's comment).
function findNearestDateIndex(dates, targetDate) {
    let bestIndex = 0, bestDiffMs = Infinity;
    dates.forEach((d, i) => {
        const diffMs = Math.abs(d.getTime() - targetDate.getTime());
        if (diffMs < bestDiffMs) {
            bestDiffMs = diffMs;
            bestIndex = i;
        }
    });
    return bestIndex;
}

// Decodes a CF-style ("<n> <unit> since <origin>") integer time coordinate into
// JS Dates. zarrita reads int64 data as a BigInt64Array, hence the Number() cast.
function decodeTimeCoordinate(time, attrs) {
    const units = attrs['units'];
    const match = units && units.match(/^(days|hours|minutes|seconds)\s+since\s+(.+)$/i);
    if (!match) throw new Error(`Unsupported time units: ${units}`);
    const secondsPerUnit = { days: 86400, hours: 3600, minutes: 60, seconds: 1 }[match[1].toLowerCase()];
    const origin = new Date(match[2].trim().replace(' ', 'T') + 'Z').getTime();
    if (isNaN(origin)) throw new Error(`Unsupported time origin: ${match[2]}`);

    const values = time.data;
    const dates = new Array(values.length);
    for (let i = 0; i < values.length; i++) {
        dates[i] = new Date(origin + Number(values[i]) * secondsPerUnit * 1000);
    }
    return dates;
}

// Registers a UTM zone (the projection family these per-site datacubes are stored
// in) with proj4/OpenLayers from its EPSG code alone — e.g. "EPSG:32632" -> zone 32N.
// EPSG:4326 is passed through untransformed. Anything else is unsupported.
function ensureProjectionRegistered(epsgCode) {
    if (epsgCode === 'EPSG:4326') return true;
    const match = epsgCode.match(/^EPSG:(\d+)$/);
    const code = match && parseInt(match[1], 10);
    let def = null;
    if (code >= 32601 && code <= 32660) {
        def = `+proj=utm +zone=${code - 32600} +datum=WGS84 +units=m +no_defs +type=crs`;
    } else if (code >= 32701 && code <= 32760) {
        def = `+proj=utm +zone=${code - 32700} +south +datum=WGS84 +units=m +no_defs +type=crs`;
    }
    if (!def) return false;
    proj4.defs(epsgCode, def);
    registerProj4(proj4);
    return true;
}

// ---- Cloud screening --------------------------------------------------------------
// The cube is already cloud-masked (masked pixels are NaN), but scenes that were mostly
// cloudy still carry haze, thin cloud and shadow in the pixels that survived. Each scene
// gets a "cloud cover" score: the share of pixels that are masked, relative to the
// clearest scene in the cube (so permanent no-data, such as the swath edge, is not
// counted as cloud). Scenes above the threshold in the settings dialog are left out of
// the chart, the yield proxy and the date markers.
const cloudConfig = { maxCloudPct: 50 };
let lastNdviData = null;

function computeSceneCloud(ndvi) {
    const [nt, ny, nx] = ndvi.shape;
    const data = ndvi.data, n = ny * nx;
    const valid = new Float64Array(nt);
    let best = 0;
    for (let t = 0; t < nt; t++) {
        const base = t * n;
        let c = 0;
        for (let i = 0; i < n; i++) if (data[base + i] === data[base + i]) c++;
        valid[t] = c;
        if (c > best) best = c;
    }
    const cloud = new Float32Array(nt);
    for (let t = 0; t < nt; t++) cloud[t] = best > 0 ? Math.max(0, 1 - valid[t] / best) : 1;
    return cloud;
}

function sceneIsClear(ndviData, t) {
    return ndviData.sceneCloud[t] * 100 <= cloudConfig.maxCloudPct;
}

function updateCloudCount() {
    const el = document.getElementById('ndvi-settings-cloud-count');
    if (!el || !lastNdviData) return;
    const total = lastNdviData.sceneCloud.length;
    let kept = 0;
    for (let t = 0; t < total; t++) if (sceneIsClear(lastNdviData, t)) kept++;
    el.textContent = `${total - kept} of ${total} scenes excluded`;
}

// Averages ndvi (shape [time, y, x], row-major) over every grid-cell center that
// falls inside `polygon` (an ol/geom/Polygon already in the array's own CRS), for
// each timestep — skipping NaN (cloud-masked) pixels. Returns one point per
// timestep (not aggregated by year) so sites whose observations cluster within a
// single year — like this one, all 5 dates fall within Feb-Mar 2024 — still show
// every underlying data point rather than collapsing them into a single bar;
// renderNdviChart groups the x-axis by year visually instead.
function computeObservations(ndviData, polygon) {
    const { ndvi, x, y, dates } = ndviData;
    const [nt, ny, nx] = ndvi.shape;
    const data = ndvi.data;

    // Only test pixels inside the polygon's bounding box (the grids are ~1.2M pixels,
    // and this now runs for many fields at once for the yield layer).
    const [bx0, by0, bx1, by1] = polygon.getExtent();
    const iIdx = [], jIdx = [];
    for (let i = 0; i < nx; i++) if (x.data[i] >= bx0 && x.data[i] <= bx1) iIdx.push(i);
    for (let j = 0; j < ny; j++) if (y.data[j] >= by0 && y.data[j] <= by1) jIdx.push(j);
    const insideIdx = [];
    for (const j of jIdx) {
        for (const i of iIdx) {
            if (polygon.intersectsCoordinate([x.data[i], y.data[j]])) {
                insideIdx.push(j * nx + i);
            }
        }
    }
    if (insideIdx.length === 0) return [];

    const observations = [];
    for (let t = 0; t < nt; t++) {
        if (!sceneIsClear(ndviData, t)) continue; // too cloudy: see the cloud threshold in settings
        const base = t * ny * nx;
        let sum = 0, count = 0;
        for (const idx of insideIdx) {
            const v = data[base + idx];
            if (!isNaN(v)) {
                sum += v;
                count++;
            }
        }
        if (count === 0) continue; // every pixel cloud-masked at this timestep
        // tIndex (the original position along the ndvi array's time axis) is kept
        // alongside the aggregated mean so a later raster click can slice the full
        // grid for this exact timestep — see renderNdviRaster. coverage (the
        // fraction of the polygon's pixels that actually had data at this
        // timestep, as opposed to cloud-masked) drives the chart's optional
        // low-coverage interpolation — see chartConfig.interpolateLowCoverage.
        observations.push({ date: dates[t], ndvi: sum / count, tIndex: t, coverage: count / insideIdx.length });
    }

    return observations.sort((a, b) => a.date - b.date);
}

// ---------------------------------------------------------------------------
// NDVI raster overlay
// ---------------------------------------------------------------------------

// ColorBrewer "RdYlGn" diverging ramp — the standard convention for NDVI display
// (red/brown for bare soil or water, yellow for sparse vegetation, green for dense
// vegetation). Stops are evenly spaced across NDVI_DOMAIN below.
const NDVI_PALETTE = [
    [165, 0, 38], [215, 48, 39], [244, 109, 67], [253, 174, 97], [254, 224, 139],
    [255, 255, 191], [217, 239, 139], [166, 217, 106], [102, 189, 99], [26, 152, 80], [0, 104, 55],
];
// A typical display stretch for vegetated sites, not the full theoretical -1..1
// range — most cloud-free vegetated NDVI observations fall inside this band, so it
// gives better visual contrast than stretching all the way to -1.
const NDVI_DOMAIN = [-0.2, 1.0];

function ndviToColor(value) {
    const t = Math.min(1, Math.max(0, (value - NDVI_DOMAIN[0]) / (NDVI_DOMAIN[1] - NDVI_DOMAIN[0])));
    const scaled = t * (NDVI_PALETTE.length - 1);
    const i0 = Math.floor(scaled);
    const i1 = Math.min(i0 + 1, NDVI_PALETTE.length - 1);
    const f = scaled - i0;
    const c0 = NDVI_PALETTE[i0], c1 = NDVI_PALETTE[i1];
    return [
        Math.round(c0[0] + (c1[0] - c0[0]) * f),
        Math.round(c0[1] + (c1[1] - c0[1]) * f),
        Math.round(c0[2] + (c1[2] - c0[2]) * f),
    ];
}

function showNdviLegend() {
}

function hideNdviLegend() {
    document.getElementById('ndvi-legend-date').textContent = '';
    document.getElementById('ndvi-layer-loading').classList.remove('visible');
    currentRaster = null;
    drawLayer.changed();
    farmLayer.changed();
    if (ndviRasterSource) ndviRasterSource.changed();
}

// Shared by renderNdviRaster/renderRgbRaster. The slice is painted into a canvas with
// row 0 the northernmost row (index orders are sorted rather than assumed), placed at
// the cube's own extent in its own CRS, and OpenLayers reprojects it to the view.
// Per-cube geometry, computed once and reused for every slice: the north-first /
// west-first index orders, the EPSG:3857 extent, and the offscreen canvas +
// pixel buffer that each slice is painted into.
const rasterGeometryCache = new WeakMap(); // keyed by the cube's `y` array object

function getRasterGeometry(x, y, crs) {
    let g = rasterGeometryCache.get(y);
    if (g) return g;
    const nx = x.data.length, ny = y.data.length;
    const yOrder = Int32Array.from([...y.data.keys()].sort((a, b) => y.data[b] - y.data[a])); // north first
    const xOrder = Int32Array.from([...x.data.keys()].sort((a, b) => x.data[a] - x.data[b])); // west first

    // x/y are pixel-center coordinates — expand by a half pixel on every side.
    const dx = nx > 1 ? Math.abs(x.data[1] - x.data[0]) : 0;
    const dy = ny > 1 ? Math.abs(y.data[1] - y.data[0]) : 0;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < nx; i++) { const v = x.data[i]; if (v < minX) minX = v; if (v > maxX) maxX = v; }
    for (let j = 0; j < ny; j++) { const v = y.data[j]; if (v < minY) minY = v; if (v > maxY) maxY = v; }
    const canvas = document.createElement('canvas');
    canvas.width = nx;
    canvas.height = ny;
    const ctx = canvas.getContext('2d');
    const imageData = ctx.createImageData(nx, ny);
    g = {
        nx, ny, yOrder, xOrder, canvas, ctx, imageData,
        pixels: new Uint32Array(imageData.data.buffer), // one write per pixel (little-endian ABGR)
        extent: [minX - dx / 2, minY - dy / 2, maxX + dx / 2, maxY + dy / 2], // in the cube's CRS
    };
    rasterGeometryCache.set(y, g);
    return g;
}

// Palette lookup table: 1024 pre-packed ABGR colours across NDVI_DOMAIN, so painting a
// pixel is one table read instead of a function call plus an array allocation.
const NDVI_LUT_SIZE = 1024;
const NDVI_LUT = (() => {
    const lut = new Uint32Array(NDVI_LUT_SIZE);
    for (let k = 0; k < NDVI_LUT_SIZE; k++) {
        const v = NDVI_DOMAIN[0] + (k / (NDVI_LUT_SIZE - 1)) * (NDVI_DOMAIN[1] - NDVI_DOMAIN[0]);
        const [r, g, b] = ndviToColor(v);
        lut[k] = (255 << 24) | (b << 16) | (g << 8) | r;
    }
    return lut;
})();

// Paints geometry `g` using `fill(pixels, g)`, then publishes it as the overlay.
// The image extent is reprojected into EPSG:3857 up front (corner-only is visually
// exact for a site this small) and the source is declared as EPSG:3857, so OL never
// takes its reprojection path — see the long-standing note in the git history about
// ReprojImage rendering blank here.
function renderRasterLayer(x, y, crs, fill) {
    ensureProjectionRegistered(crs);
    setRasterSourceCrs(crs);
    const g = getRasterGeometry(x, y, crs);
    fill(g.pixels, g);
    g.ctx.putImageData(g.imageData, 0, 0);
    const hadRaster = !!currentRaster;
    currentRaster = { canvas: g.canvas, extent: g.extent, rings: fieldRingsInCrs(selectedFarmFeature, crs) };
    if (!hadRaster) { drawLayer.changed(); farmLayer.changed(); }
    ndviRasterSource.changed();
    showNdviLegend();
}

// Rasterizes the ndvi grid at `tIndex` (the full site grid, not just the drawn
// polygon), colored with the NDVI palette. NaN (cloud-masked) pixels are transparent.
function renderNdviRaster(ndviData, tIndex) {
    const { ndvi, x, y, crs } = ndviData;
    const [, ny, nx] = ndvi.shape;
    const data = ndvi.data;
    const base = tIndex * ny * nx;
    const lo = NDVI_DOMAIN[0], scale = (NDVI_LUT_SIZE - 1) / (NDVI_DOMAIN[1] - NDVI_DOMAIN[0]);
    renderRasterLayer(x, y, crs, (pixels, g) => {
        const { yOrder, xOrder } = g;
        let o = 0;
        for (let row = 0; row < ny; row++) {
            const rowBase = base + yOrder[row] * nx;
            for (let col = 0; col < nx; col++) {
                const v = data[rowBase + xOrder[col]];
                if (v !== v) { pixels[o++] = 0; continue; }
                let k = ((v - lo) * scale) | 0;
                pixels[o++] = NDVI_LUT[k < 0 ? 0 : k > NDVI_LUT_SIZE - 1 ? NDVI_LUT_SIZE - 1 : k];
            }
        }
    });
}

// Rasterizes the rgb grid (shape [time, band, y, x], band order red/green/blue) at
// `tIndex` — true-color. There's no explicit zarr fill_value for this uint8 array,
// so pure black (0,0,0) is treated as the cloud-masked/no-data marker.
function renderRgbRaster(rgbData, tIndex) {
    const { rgb, x, y, crs } = rgbData;
    const [, nb, ny, nx] = rgb.shape;
    const data = rgb.data;
    const bandStride = ny * nx;
    const base = tIndex * nb * bandStride;
    renderRasterLayer(x, y, crs, (pixels, g) => {
        const { yOrder, xOrder } = g;
        let o = 0;
        for (let row = 0; row < ny; row++) {
            const rowBase = base + yOrder[row] * nx;
            for (let col = 0; col < nx; col++) {
                const p = rowBase + xOrder[col];
                const r = data[p], gr = data[p + bandStride], b = data[p + 2 * bandStride];
                pixels[o++] = (r === 0 && gr === 0 && b === 0) ? 0 : ((255 << 24) | (b << 16) | (gr << 8) | r);
            }
        }
    });
}

// ---------------------------------------------------------------------------
// NDVI panel / chart
// ---------------------------------------------------------------------------

function showNdviPanel() {
    document.getElementById('ndvi-panel').classList.add('visible');
}

function hideNdviPanel() {
    document.getElementById('ndvi-panel').classList.remove('visible');
}

function setNdviStatus(message, isError) {
    const spinner = isError ? '' : '<span class="ndvi-spinner"></span>';
    document.getElementById('ndvi-panel-body').innerHTML =
        `<div id="ndvi-status"${isError ? ' class="error"' : ''}>${spinner}${escapeHtml(message)}</div>`;
}

function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Aggregation results from the most recent renderNdviChart call — read by the
// delegated marker-click/legend-toggle listeners (bound once, in the
// DOMContentLoaded handler below) rather than each render attaching its own
// listeners, which would otherwise stack duplicate handlers on #ndvi-panel-body
// across multiple draws.
let currentAnalysis = null;

// Color per year (all markers are plain circles), cycled if a site ever spans
// more years than this.
const YEAR_COLORS = ['#6b9b5e', '#4a7fb5', '#c9852f', '#8a4ab5', '#c94f63', '#2fa89c'];

function yearColor(index) {
    return YEAR_COLORS[index % YEAR_COLORS.length];
}

// Non-leap-year cumulative day-of-year at the start of each month — used only for
// x-axis month gridline placement, so a leap year's one-day shift is an acceptable
// approximation rather than something worth the extra complexity to correct for.
const MONTH_START_DAY = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function dayOfYear(date) {
    const start = Date.UTC(date.getUTCFullYear(), 0, 1);
    return Math.floor((date.getTime() - start) / 86400000) + 1;
}

// Years currently shown in the chart — reset to "all visible" each time a new
// chart is rendered, then toggled by the legend's per-year/"Toggle all" checkboxes.
// Visibility is applied via the year-hidden CSS class rather than re-rendering the
// SVG, so toggling is a cheap DOM class flip, not a redraw.
let visibleYears = new Set();

// Calendar months (0-11) currently shown, independent of visibleYears. A hidden
// month's observations are left out of buildSeriesMarkup's output entirely
// (redrawChartVisuals regenerates the chart whenever this changes), rather
// than being display:none'd, so the polyline actually skips the gap instead of
// visually passing through a hidden point. Reset to "all visible" per chart
// render, then toggled by clicking a month label or the month row's "All".
let visibleMonths = new Set();

// Fixed chart geometry — module-level (not local to renderNdviChart) so
// buildSeriesMarkup can recompute line/marker positions identically when a month
// toggle needs to regenerate just the series without a full chart re-render.
const CHART_WIDTH = 462, CHART_HEIGHT = 275; // 10% larger than the original 420x250
const CHART_MARGIN = { top: 14, right: 12, bottom: 34, left: 34 };
const CHART_PLOT_WIDTH = CHART_WIDTH - CHART_MARGIN.left - CHART_MARGIN.right;
const CHART_PLOT_HEIGHT = CHART_HEIGHT - CHART_MARGIN.top - CHART_MARGIN.bottom;
const CHART_MARKER_R = 2.4;

function chartXToPx(day) {
    return CHART_MARGIN.left + CHART_PLOT_WIDTH * ((day - 1) / 365);
}

// User-adjustable chart display options — a gear button on the panel opens a
// small settings popover wired to these (bound once in DOMContentLoaded).
// Changing any of them calls redrawChartVisuals rather than a full
// renderNdviChart, so year/month toggle state and the current selection survive.
let chartConfig = {
    fixedYAxis: false, // when true, use yAxisMin/yAxisMax instead of the auto-computed domain
    yAxisMin: 0,
    yAxisMax: 1,
    colorMode: 'year', // 'year' = flat per-year palette (default); 'ndvi' = colored by NDVI value
    valueMode: 'absolute', // 'absolute' = each point's own NDVI (default); 'cumulative' = running yearly total
    layerMode: 'ndvi', // 'ndvi' = NDVI colormap raster (default); 'rgb' = true-color composite, see loadRgbData
    interpolateLowCoverage: false, // see buildYearPlotPoints
    wrapYears: false, // see buildWrapExtensionSegment — extends each year's line to Jan 1/Dec 31
    viewMode: 'stacked', // 'stacked' = one line per year over Jan-Dec (default); 'timeline' = one continuous line across all years
};

function isTimeline() {
    return chartConfig.viewMode === 'timeline';
}

// 'cumulative' resets every Jan 1, so it has no meaning on a continuous
// timeline — that view always plots absolute values.
function effectiveValueMode() {
    return isTimeline() ? 'absolute' : chartConfig.valueMode;
}

// A point's polygon coverage (the fraction of the drawn polygon's pixels that
// actually had data — see computeObservations) below which it's considered
// unreliable enough to interpolate rather than plot as-is, when
// chartConfig.interpolateLowCoverage is on.
const LOW_COVERAGE_THRESHOLD = 0.5;

function isLowCoverage(d) {
    return chartConfig.interpolateLowCoverage && d.coverage < LOW_COVERAGE_THRESHOLD;
}

// Builds one year's chronologically-sorted, currently-visible-months-only
// `points` (see buildSeriesMarkup) into plottable entries: `{ d, i, value,
// isInterpolated, dottedBefore, dottedAfter }`.
//
// When chartConfig.interpolateLowCoverage is off (the default), this is a
// no-op wrapper — `value` is always the observation's own raw NDVI, nothing is
// ever interpolated, and no segment is ever dashed, i.e. identical to the
// chart's pre-existing behavior.
//
// When it's on, a point whose polygon coverage is below LOW_COVERAGE_THRESHOLD
// isn't plotted at its own (unreliable) value — instead `value` is linearly
// interpolated, by day-of-year, from its immediate chart-neighbors' own *raw*
// NDVI (not their own possibly-interpolated value, so uncertainty doesn't
// compound across a run of several low-coverage points in a row). A boundary
// point (first/last in the year's visible sequence) has no neighbor on one
// side and can't be interpolated, so it just keeps its raw value.
// `dottedBefore`/`dottedAfter` flag the adjacent segment for a dashed line
// when *both* of the points it connects are low-coverage — signaling that the
// whole stretch, not just one point, is running on thin data — see
// buildSeriesMarkup for how that's rendered.
function buildYearPlotPoints(points) {
    const plotted = points.map((p, k) => {
        let value = p.d.ndvi;
        let isInterpolated = false;
        if (isLowCoverage(p.d)) {
            const prev = points[k - 1], next = points[k + 1];
            if (prev && next) {
                const prevDay = prev.d.date.getTime(), nextDay = next.d.date.getTime(), day = p.d.date.getTime();
                const t = (day - prevDay) / (nextDay - prevDay);
                value = prev.d.ndvi + t * (next.d.ndvi - prev.d.ndvi);
                isInterpolated = true;
            }
        }
        return { d: p.d, i: p.i, value, isInterpolated };
    });
    plotted.forEach((p, k) => {
        p.dottedBefore = k > 0 && isLowCoverage(points[k - 1].d) && isLowCoverage(points[k].d);
        p.dottedAfter = k < points.length - 1 && isLowCoverage(points[k].d) && isLowCoverage(points[k + 1].d);
    });
    return plotted;
}

// Turns one year's plotted entries (see buildYearPlotPoints) into the values
// actually positioned on the y-axis — each entry's own `value` in 'absolute'
// mode, or a running trapezoidal integral (area under the NDVI-vs-day-of-year
// curve) in 'cumulative' mode. Integrating rather than summing points matters
// because observation dates are irregular and their count varies year to
// year: a plain running sum of point values grows with the *number* of
// observations, so a year with denser sampling racks up a bigger total even
// with an identical underlying curve — it ends up measuring sampling density,
// not vegetation. Trapezoidal area between consecutive points instead
// converges to the same total regardless of how finely that curve happens to
// be sampled, so the result is comparable across years. Uses the
// *interpolated* values where applicable, so a smoothed-over low-coverage
// point doesn't throw off the integral the way its own noisy raw value
// might. The integral only ever includes months currently in visibleMonths
// (points already reflects that filter), so toggling a month off doesn't
// just remove its own point but also correctly lowers every later point's
// cumulative total.
function plotValuesFromEffective(plotted) {
    if (effectiveValueMode() !== 'cumulative') {
        return plotted.map((p) => p.value);
    }
    let running = 0;
    let prevDay = null, prevValue = null;
    return plotted.map((p) => {
        const day = dayOfYear(p.d.date);
        if (prevDay !== null) running += 0.5 * (prevValue + p.value) * (day - prevDay);
        prevDay = day;
        prevValue = p.value;
        return running;
    });
}

// The y-axis' auto-computed domain depends on every observation regardless of
// which months are toggled on (in 'absolute' mode — see
// plotValuesFromEffective for why 'cumulative' mode's running totals *do*
// depend on it), so the axis doesn't jump around as points are added/removed
// from the plotted line — only computed from `observations`. Interpolated
// values are never more extreme than the real neighbors they're derived from,
// so 'absolute' mode's domain doesn't need to special-case them. Capped at 1
// in 'absolute' mode since that's NDVI's theoretical ceiling (a cumulative
// total has no such ceiling, so that cap is skipped there). Bypassed entirely
// when chartConfig.fixedYAxis is on, in favor of the user's own min/max.
function computeYDomain(observations, years) {
    if (chartConfig.fixedYAxis) {
        return { yMin: chartConfig.yAxisMin, yMax: chartConfig.yAxisMax };
    }
    let values;
    if (effectiveValueMode() === 'cumulative') {
        values = years.flatMap((year) => {
            const points = observations
                .map((d, i) => ({ d, i }))
                .filter(({ d }) => d.date.getUTCFullYear() === year && visibleMonths.has(d.date.getUTCMonth()))
                .sort((a, b) => a.d.date - b.d.date);
            return plotValuesFromEffective(buildYearPlotPoints(points));
        });
    } else {
        values = observations.map((d) => d.ndvi);
    }
    if (values.length === 0) values = [0]; // every year/month toggled off — fall back to a bare 0..0.05 axis rather than NaN
    let yMin = Math.min(0, ...values);
    let yMax = Math.max(...values);
    if (yMax - yMin < 0.05) yMax = yMin + 0.05; // avoid a degenerate/zero-height axis
    const yPad = (yMax - yMin) * 0.1;
    yMax += yPad;
    if (effectiveValueMode() !== 'cumulative') yMax = Math.min(1, yMax);
    if (yMin < 0) yMin -= yPad; // only pad below 0 when the data actually goes negative
    return { yMin, yMax };
}

function chartYToPx(v, yMin, yMax) {
    return CHART_MARGIN.top + CHART_PLOT_HEIGHT * (1 - (v - yMin) / (yMax - yMin));
}

// Converts a sequence of {x,y} chart-pixel points (sorted by ascending x,
// which every caller already guarantees since points are date-sorted) into
// cubic-Bezier segments that pass through every point via a monotone cubic
// Hermite spline (Fritsch-Carlson), so series lines render as a gentle curve
// rather than sharp polyline joins. A plain (Catmull-Rom-style) spline was
// tried first, but its control points are derived from neighboring points
// without regard for the curve's own slope, so near a sharp peak/trough it
// routinely overshoots past the data's actual range — a bump or dip between
// two points that isn't in the data. Fritsch-Carlson instead picks each
// point's tangent from the secant slopes on either side and then clamps it
// (per Fritsch & Carlson 1980 / the same algorithm behind d3's
// curveMonotoneX) so the curve never overshoots a local min/max.
function monotoneCubicSegments(pts) {
    const n = pts.length;
    const segs = [];
    if (n < 2) return segs;
    // Secant slope of each x-consecutive pair; dx is never 0 since points are
    // distinct dates within the same year.
    const d = [];
    for (let k = 0; k < n - 1; k++) d.push((pts[k + 1].y - pts[k].y) / (pts[k + 1].x - pts[k].x));
    const m = new Array(n);
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let k = 1; k < n - 1; k++) {
        m[k] = (d[k - 1] === 0 || d[k] === 0 || (d[k - 1] < 0) !== (d[k] < 0)) ? 0 : (d[k - 1] + d[k]) / 2;
    }
    for (let k = 0; k < n - 1; k++) {
        if (d[k] === 0) {
            m[k] = 0;
            m[k + 1] = 0;
            continue;
        }
        const a = m[k] / d[k], b = m[k + 1] / d[k];
        const s = a * a + b * b;
        if (s > 9) {
            const t = 3 / Math.sqrt(s);
            m[k] = t * a * d[k];
            m[k + 1] = t * b * d[k];
        }
    }
    for (let k = 0; k < n - 1; k++) {
        const p1 = pts[k], p2 = pts[k + 1];
        const dx = p2.x - p1.x;
        segs.push({
            x1: p1.x, y1: p1.y,
            cp1x: p1.x + dx / 3, cp1y: p1.y + m[k] * dx / 3,
            cp2x: p2.x - dx / 3, cp2y: p2.y - m[k + 1] * dx / 3,
            x2: p2.x, y2: p2.y,
        });
    }
    return segs;
}

function segmentToPathD(seg) {
    return `M${seg.x1.toFixed(1)},${seg.y1.toFixed(1)} C${seg.cp1x.toFixed(1)},${seg.cp1y.toFixed(1)} ${seg.cp2x.toFixed(1)},${seg.cp2y.toFixed(1)} ${seg.x2.toFixed(1)},${seg.y2.toFixed(1)}`;
}

function isLeapYear(year) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInYear(year) {
    return isLeapYear(year) ? 366 : 365;
}

// Linearly interpolates the value at `atDate` between two plotted entries
// (see buildYearPlotPoints) `pA`/`pB`, which must be chronologically ordered
// (pA.d.date < pB.d.date) but need not be in the same year — used by
// buildWrapExtension to interpolate a year-boundary value from the real
// observations straddling it, which are usually in different years.
function lerpValueAtDate(pA, pB, atDate) {
    const t = (atDate.getTime() - pA.d.date.getTime()) / (pB.d.date.getTime() - pA.d.date.getTime());
    return pA.value + t * (pB.value - pA.value);
}

// rgb(...) string for one of ndviToColor's [r,g,b] arrays — used when
// chartConfig.colorMode is 'ndvi' to color chart markers/segments the same way
// the raster overlay is colored.
function ndviToRgbString(value) {
    const [r, g, b] = ndviToColor(value);
    return `rgb(${r},${g},${b})`;
}

// Builds the y-axis' gridlines, value labels, and (only if the current domain
// actually spans 0) its zero line. Separated from renderNdviChart so
// redrawChartVisuals can regenerate just this (via #ndvi-yaxis-group) when the
// y-axis config changes, without touching the series or disturbing anything else
// on the chart.
function buildYAxisMarkup(yMin, yMax) {
    const gridlineCount = 4;
    let markup = '';
    for (let i = 0; i <= gridlineCount; i++) {
        const v = yMin + ((yMax - yMin) * i) / gridlineCount;
        const py = chartYToPx(v, yMin, yMax);
        markup += `<line class="ndvi-gridline" x1="${CHART_MARGIN.left}" x2="${CHART_WIDTH - CHART_MARGIN.right}" y1="${py.toFixed(1)}" y2="${py.toFixed(1)}"/>`;
        markup += `<text x="${CHART_MARGIN.left - 6}" y="${(py + 3).toFixed(1)}" text-anchor="end">${v.toFixed(2)}</text>`;
    }
    if (yMin <= 0 && yMax >= 0) {
        const zeroPx = chartYToPx(0, yMin, yMax);
        markup += `<line class="ndvi-axis" x1="${CHART_MARGIN.left}" x2="${CHART_WIDTH - CHART_MARGIN.right}" y1="${zeroPx.toFixed(1)}" y2="${zeroPx.toFixed(1)}"/>`;
    }
    return markup;
}

// One year's chronologically-sorted, currently-visible-months-only
// observations — the raw material buildSeriesMarkup turns into a line, and
// also what buildWrapExtension looks up on the *adjacent* year to find the
// real observation a year-boundary extension should interpolate toward.
function pointsForYear(observations, year) {
    return observations
        .map((d, i) => ({ d, i }))
        .filter(({ d }) => d.date.getUTCFullYear() === year && visibleMonths.has(d.date.getUTCMonth()))
        .sort((a, b) => a.d.date - b.d.date);
}

// When chartConfig.wrapYears is on, extends a year's line past its own
// first/last real point to that year's Jan 1/Dec 31 boundary — a dashed
// straight segment, not a real plotted point. The boundary's value is
// linearly interpolated using the two real observations that actually
// straddle it: `edge` (this year's own first/last point) and `neighborEdge`
// (the adjacent year's nearest point, which is usually what's on the other
// side of that boundary — e.g. a Nov 2025 observation extended to Dec 31
// 2025 using the slope toward the next real point, in Feb 2026). Returns
// null if the adjacent year has no visible points to interpolate toward,
// rather than guessing.
// `boundaryDate` is the Jan 1 (this year)/Jan 1 (next year, i.e. this year's
// Dec 31 instant) to interpolate at; `virtualDay` is that instant's
// x-position in this year's own day-of-year coordinate space — 1 for the
// start, or daysInYear(year)+1 (one day past this year's own last day) for
// the end.
function buildWrapExtension(edge, neighborEdge, boundaryDate, virtualDay, yMin, yMax) {
    if (!neighborEdge) return null;
    const [pA, pB] = edge.d.date < neighborEdge.d.date ? [edge, neighborEdge] : [neighborEdge, edge];
    if (pA.d.date.getTime() === pB.d.date.getTime()) return null; // no elapsed time to derive a slope from
    const boundaryValue = lerpValueAtDate(pA, pB, boundaryDate);
    return {
        x1: chartXToPx(dayOfYear(edge.d.date)), y1: chartYToPx(edge.value, yMin, yMax),
        x2: chartXToPx(virtualDay), y2: chartYToPx(boundaryValue, yMin, yMax),
        avgNdvi: (edge.d.ndvi + neighborEdge.d.ndvi) / 2,
    };
}

// Builds just the per-year lines+markers SVG markup — every month currently in
// visibleMonths contributes a point to both its year's polyline and its own
// marker; a hidden month's observations are left out of the polyline's points
// list entirely (not merely display:none'd), so the line actually skips over
// the gap rather than passing through a hidden point. In colorMode 'ndvi', each
// segment between two consecutive (visible) points is drawn as its own <line>
// colored by the average of its two endpoints' NDVI values, since a single
// <polyline> can't vary color along its length — markers follow the same rule,
// each colored by its own value rather than a flat per-year color. Called both
// for the initial chart render and to regenerate just the series (via #ndvi-
// series-group's innerHTML) whenever a month or display-config toggle changes.
function buildSeriesMarkup(observations, years) {
    const { yMin, yMax } = computeYDomain(observations, years);
    if (isTimeline()) return buildTimelineSeriesMarkup(observations, years, yMin, yMax);
    let series = '';
    years.forEach((year, yearIndex) => {
        const flatColor = yearColor(yearIndex);
        const yearHiddenClass = visibleYears.has(year) ? '' : ' year-hidden';
        const points = pointsForYear(observations, year);
        // Each point's plotted position (see buildYearPlotPoints: its own NDVI,
        // or an interpolated stand-in when low-coverage interpolation is on)
        // and, from that, the y-value actually plotted — in 'cumulative' mode a
        // running total of those, otherwise unchanged. Colors always reflect a
        // point's own *raw* NDVI regardless of mode (see below) — only the
        // *position* changes here, not what "NDVI value" means for
        // color-by-value.
        const plotted = buildYearPlotPoints(points);
        const plotValues = plotValuesFromEffective(plotted);

        // Segments need individual elements (rather than one shared path)
        // whenever they can vary per-segment: colorMode 'ndvi' (color) or
        // interpolateLowCoverage (dashing across low-coverage stretches —
        // see buildYearPlotPoints' dottedBefore/dottedAfter). Falls back to a
        // single path otherwise, since that's simpler markup for what's
        // still the common case. Either way each segment is drawn as a
        // monotone cubic curve (see monotoneCubicSegments) rather than a
        // straight line, so the series reads as a gentle curve.
        const pxPoints = points.map(({ d }, k) => ({ x: chartXToPx(dayOfYear(d.date)), y: chartYToPx(plotValues[k], yMin, yMax) }));
        const curveSegments = monotoneCubicSegments(pxPoints);
        if (chartConfig.colorMode === 'ndvi' || chartConfig.interpolateLowCoverage) {
            for (let k = 0; k < points.length - 1; k++) {
                const a = points[k].d, b = points[k + 1].d;
                const segColor = chartConfig.colorMode === 'ndvi' ? ndviToRgbString((a.ndvi + b.ndvi) / 2) : flatColor;
                const dashAttr = plotted[k].dottedAfter ? ' stroke-dasharray="3,3"' : '';
                series += `<path class="ndvi-series-line${yearHiddenClass}" data-year="${year}" d="${segmentToPathD(curveSegments[k])}" fill="none" stroke="${segColor}" stroke-width="1.5"${dashAttr}/>`;
            }
        } else {
            const d = pxPoints.length ? `M${pxPoints[0].x.toFixed(1)},${pxPoints[0].y.toFixed(1)} ${curveSegments.map((seg) => `C${seg.cp1x.toFixed(1)},${seg.cp1y.toFixed(1)} ${seg.cp2x.toFixed(1)},${seg.cp2y.toFixed(1)} ${seg.x2.toFixed(1)},${seg.y2.toFixed(1)}`).join(' ')}` : '';
            series += `<path class="ndvi-series-line${yearHiddenClass}" data-year="${year}" d="${d}" fill="none" stroke="${flatColor}" stroke-width="1.5"/>`;
        }

        // Wrap-years extensions — dashed straight segments (not part of the
        // curve above, and adding no real point) from this year's own first/
        // last point out to Jan 1/Dec 31, interpolated toward the nearest
        // real observation on the other side of that boundary (see
        // buildWrapExtension). Only meaningful in 'absolute' mode: a
        // cumulative running total resets to 0 at each year's Jan 1 by
        // definition, so there's nothing sensible to extrapolate there.
        if (chartConfig.wrapYears && chartConfig.valueMode === 'absolute' && plotted.length > 0) {
            const prevYearPoints = pointsForYear(observations, year - 1);
            const nextYearPoints = pointsForYear(observations, year + 1);
            const prevEdge = prevYearPoints.length ? buildYearPlotPoints(prevYearPoints).pop() : null;
            const nextEdge = nextYearPoints.length ? buildYearPlotPoints(nextYearPoints)[0] : null;
            const startExt = buildWrapExtension(plotted[0], prevEdge, new Date(Date.UTC(year, 0, 1)), 1, yMin, yMax);
            const endExt = buildWrapExtension(plotted[plotted.length - 1], nextEdge, new Date(Date.UTC(year + 1, 0, 1)), daysInYear(year) + 1, yMin, yMax);
            [startExt, endExt].forEach((ext) => {
                if (!ext) return;
                const segColor = chartConfig.colorMode === 'ndvi' ? ndviToRgbString(ext.avgNdvi) : flatColor;
                series += `<line class="ndvi-series-line${yearHiddenClass}" data-year="${year}" x1="${ext.x1.toFixed(1)}" y1="${ext.y1.toFixed(1)}" x2="${ext.x2.toFixed(1)}" y2="${ext.y2.toFixed(1)}" stroke="${segColor}" stroke-width="1.5" stroke-dasharray="3,3"/>`;
            });
        }

        plotted.forEach(({ d, i, isInterpolated }, k) => {
            const cx = chartXToPx(dayOfYear(d.date));
            const cy = chartYToPx(plotValues[k], yMin, yMax);
            const month = d.date.getUTCMonth();
            // data-cx/data-cy is how the click handler recovers a clicked marker's
            // position for the selection ring.
            const posAttrs = `data-cx="${cx.toFixed(1)}" data-cy="${cy.toFixed(1)}" data-month="${month}"`;
            const markerColor = chartConfig.colorMode === 'ndvi' ? ndviToRgbString(d.ndvi) : flatColor;
            // A larger transparent hit-circle sits behind each marker so the small
            // dot is still easy to click, not just its own tiny radius.
            series += `<circle class="ndvi-marker-hit${yearHiddenClass}" data-index="${i}" data-year="${year}" ${posAttrs} cx="${cx}" cy="${cy}" r="6.5" fill="transparent"/>`;
            // Interpolated (low-polygon-coverage) points render hollow — an
            // outlined ring in the marker's usual color rather than a solid
            // dot — so they read as "estimated", not "measured".
            const markerAttrs = isInterpolated
                ? `fill="white" stroke="${markerColor}" stroke-width="1.5"`
                : `fill="${markerColor}" stroke="white" stroke-width="1"`;
            const interpolatedClass = isInterpolated ? ' ndvi-marker-interpolated' : '';
            series += `<circle class="ndvi-marker${interpolatedClass}${yearHiddenClass}" data-index="${i}" data-year="${year}" ${posAttrs} cx="${cx}" cy="${cy}" r="${CHART_MARKER_R}" ${markerAttrs}/>`;
        });
    });
    return series;
}


// --- Continuous timeline view -------------------------------------------------
// x-axis spans Jan 1 of the first year to Dec 31 of the last, so year gridlines
// line up with the data. Month/year visibility toggles don't apply here.

function timelineRange(years) {
    return { start: Date.UTC(years[0], 0, 1), end: Date.UTC(years[years.length - 1] + 1, 0, 1) };
}

function timelineXToPx(date, years) {
    const { start, end } = timelineRange(years);
    return CHART_MARGIN.left + CHART_PLOT_WIDTH * ((date.getTime() - start) / (end - start));
}

// Year gridlines (at each Jan 1) and year labels centered in each year's span.
function buildTimelineAxisMarkup(years) {
    const labelY = CHART_HEIGHT - CHART_MARGIN.bottom + 14;
    const step = Math.ceil(years.length / 10); // thin labels out for long records
    let markup = '';
    years.forEach((year, i) => {
        const x0 = timelineXToPx(new Date(Date.UTC(year, 0, 1)), years);
        const x1 = timelineXToPx(new Date(Date.UTC(year + 1, 0, 1)), years);
        markup += `<line class="ndvi-gridline" x1="${x0.toFixed(1)}" x2="${x0.toFixed(1)}" y1="${CHART_MARGIN.top}" y2="${CHART_HEIGHT - CHART_MARGIN.bottom}"/>`;
        if (i % step === 0) {
            markup += `<text x="${((x0 + x1) / 2).toFixed(1)}" y="${labelY}" text-anchor="middle">${year}</text>`;
        }
    });
    return markup;
}

// One continuous smoothed line across every observation, drawn per-segment so
// each can take its own color (by year, or by NDVI) and dash. Markers are
// small, since hundreds of them share the same width.
function buildTimelineSeriesMarkup(observations, years, yMin, yMax) {
    const points = observations.map((d, i) => ({ d, i })).sort((a, b) => a.d.date - b.d.date);
    const plotted = buildYearPlotPoints(points);
    const pxPoints = plotted.map((p) => ({ x: timelineXToPx(p.d.date, years), y: chartYToPx(p.value, yMin, yMax) }));
    const curveSegments = monotoneCubicSegments(pxPoints);
    const colorFor = (d) => chartConfig.colorMode === 'ndvi'
        ? ndviToRgbString(d.ndvi)
        : yearColor(years.indexOf(d.date.getUTCFullYear()));
    let series = '';
    for (let k = 0; k < plotted.length - 1; k++) {
        const a = plotted[k].d, b = plotted[k + 1].d;
        const segColor = chartConfig.colorMode === 'ndvi' ? ndviToRgbString((a.ndvi + b.ndvi) / 2) : colorFor(a);
        const dashAttr = plotted[k].dottedAfter ? ' stroke-dasharray="3,3"' : '';
        series += `<path class="ndvi-series-line" d="${segmentToPathD(curveSegments[k])}" fill="none" stroke="${segColor}" stroke-width="1.5"${dashAttr}/>`;
    }
    plotted.forEach(({ d, i, isInterpolated }, k) => {
        const { x, y } = pxPoints[k];
        const posAttrs = `data-cx="${x.toFixed(1)}" data-cy="${y.toFixed(1)}" data-month="${d.date.getUTCMonth()}" data-year="${d.date.getUTCFullYear()}"`;
        const color = colorFor(d);
        series += `<circle class="ndvi-marker-hit" data-index="${i}" ${posAttrs} cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" fill="transparent"/>`;
        const markerAttrs = isInterpolated
            ? `fill="white" stroke="${color}" stroke-width="1"`
            : `fill="${color}" stroke="white" stroke-width="0.5"`;
        series += `<circle class="ndvi-marker${isInterpolated ? ' ndvi-marker-interpolated' : ''}" data-index="${i}" ${posAttrs} cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1.7" ${markerAttrs}/>`;
    });
    return series;
}

// Repositions the selection ring onto whatever the current selection's marker's
// (possibly just-recomputed) position is — needed after any redraw that can move
// points, i.e. whenever the y-axis domain changes, not just after a month toggle
// (which never moves a still-visible point).
function repositionSelectionRing() {
    if (selectedIndex === null) return;
    const marker = document.querySelector(`#ndvi-chart .ndvi-marker[data-index="${selectedIndex}"]`);
    const ring = document.getElementById('ndvi-selection-ring');
    if (marker && ring) {
        ring.setAttribute('cx', marker.dataset.cx);
        ring.setAttribute('cy', marker.dataset.cy);
    }
}

// Regenerates both the y-axis and the series from currentAnalysis — cheaper and
// simpler than a full renderNdviChart call, and preserves everything else (month
// labels, legend, year/month toggle state, current selection). The y-axis has
// to be included even for a plain month toggle, not just a display-config
// change, because 'cumulative' mode's running totals (see
// plotValuesFromEffective) depend on which months are currently visible — an
// axis that only redrew the series would drift out of sync with the line.
function redrawChartVisuals() {
    if (!currentAnalysis) return;
    const { observations } = currentAnalysis;
    const years = [...new Set(observations.map((d) => d.date.getUTCFullYear()))].sort();
    const { yMin, yMax } = computeYDomain(observations, years);
    document.getElementById('ndvi-yaxis-group').innerHTML = buildYAxisMarkup(yMin, yMax);
    document.getElementById('ndvi-series-group').innerHTML = buildSeriesMarkup(observations, years);
    repositionSelectionRing();
}

// Switches between the stacked-by-year and continuous-timeline charts,
// keeping the selected observation (and its raster on the map) intact.
function applyViewMode() {
    const disabled = isTimeline();
    document.querySelectorAll('input[name="ndvi-value-mode"], #ndvi-settings-wrap-years').forEach((el) => { el.disabled = disabled; });
    if (!currentAnalysis) return;
    drawChart();
    clearYearHover();
    const marker = selectedIndex === null ? null : document.querySelector(`#ndvi-chart .ndvi-marker[data-index="${selectedIndex}"]`);
    const ring = document.getElementById('ndvi-selection-ring');
    if (marker && ring) {
        ring.setAttribute('cx', marker.dataset.cx);
        ring.setAttribute('cy', marker.dataset.cy);
        ring.setAttribute('data-year', marker.dataset.year);
        ring.style.display = '';
    }
    applyRestingHighlight();
}

// Renders a multi-year seasonal chart — one colored/shaped line+markers series per
// calendar year, x-axis = day-of-year (so different years' observations line up by
// season for direct comparison), y-axis = NDVI — as inline SVG, no charting library
// dependency, consistent with this repo's other openlayers apps, which build their
// own popups/UI by hand. A legend below the chart lists each year with its own
// color/shape swatch and a checkbox to show/hide that year individually, plus a
// "Toggle all" checkbox. Clicking a marker loads that date's full-grid NDVI raster
// onto the map — see the delegated click listener bound once in the
// DOMContentLoaded handler below, which reads back the `observations`/`ndviData`
// this render stashed on currentAnalysis.
function renderNdviChart(observations, ndviData) {
    currentAnalysis = { observations, ndviData };
    selectedIndex = null; // fresh chart, nothing selected yet — see selectObservation
    hoveredYearIndex = null;

    const years = [...new Set(observations.map((d) => d.date.getUTCFullYear()))].sort();
    visibleYears = new Set(years);
    visibleMonths = new Set(MONTH_ABBR.map((_, i) => i));
    drawChart();
}

// Builds the chart SVG + legend into the panel from currentAnalysis, using the
// current visibleYears/visibleMonths. Split from renderNdviChart so switching
// stacked/timeline (see applyViewMode) can redraw without resetting toggles or
// the selection.
function drawChart() {
    const { observations } = currentAnalysis;
    const years = [...new Set(observations.map((d) => d.date.getUTCFullYear()))].sort();
    const timeline = isTimeline();

    const width = CHART_WIDTH, height = CHART_HEIGHT, margin = CHART_MARGIN;
    const { yMin, yMax } = computeYDomain(observations, years);
    const xToPx = chartXToPx;

    const monthLabelY = height - margin.bottom + 14;
    let monthGridlines = '', monthLabels = '';
    MONTH_START_DAY.forEach((startDay, i) => {
        const px = xToPx(startDay + 1);
        monthGridlines += `<line class="ndvi-gridline" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${margin.top}" y2="${height - margin.bottom}"/>`;
        const nextPx = i + 1 < MONTH_START_DAY.length ? xToPx(MONTH_START_DAY[i + 1] + 1) : width - margin.right;
        monthLabels += `<text class="ndvi-month-label" data-month="${i}" x="${((px + nextPx) / 2).toFixed(1)}" y="${monthLabelY.toFixed(1)}" text-anchor="middle">${MONTH_ABBR[i]}</text>`;
    });
    // "All" toggle for months, sitting in the otherwise-empty left margin at the
    // same row as the month labels (the y-axis's own value labels are positioned
    // at different y's, one per gridline, so there's no collision).
    monthLabels += `<text class="ndvi-month-all-toggle" data-month-all="1" x="6" y="${monthLabelY.toFixed(1)}" text-anchor="start">All</text>`;

    const svg = `
        <svg id="ndvi-chart" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
            ${timeline ? buildTimelineAxisMarkup(years) : monthGridlines}
            <g id="ndvi-yaxis-group">${buildYAxisMarkup(yMin, yMax)}</g>
            <line class="ndvi-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>
            <g id="ndvi-series-group">${buildSeriesMarkup(observations, years)}</g>
            ${timeline ? '' : monthLabels}
            <circle id="ndvi-selection-ring" r="${timeline ? 3.6 : 4.6}" fill="none" stroke="#222" stroke-width="2" style="display:none"/>
        </svg>
    `;

    // Displayed latest-year-first (colors still tied to each year's original
    // ascending index, so they stay consistent with the chart regardless of this
    // display order).
    const legendRows = years
        .map((year, yearIndex) => ({ year, color: yearColor(yearIndex) }))
        .reverse()
        .map(({ year, color }) => `
            <label class="ndvi-year-toggle" data-year="${year}">
                <input type="checkbox" class="ndvi-year-checkbox" data-year="${year}" checked>
                <span class="ndvi-year-swatch" style="background:${color}"></span>
                <span>${year}</span>
            </label>
        `).join('');

    const legend = timeline ? '<div class="ndvi-legend-spacer"></div>' : `
        <div class="ndvi-legend-list">
            <label class="ndvi-year-toggle ndvi-year-toggle-all">
                <input type="checkbox" id="ndvi-year-toggle-all-checkbox" checked>
                <span>All</span>
            </label>
            ${legendRows}
        </div>
    `;

    document.getElementById('ndvi-panel-body').innerHTML = `
        <div class="ndvi-chart-hint">Click a marker to load that date's imagery</div>
        <div class="ndvi-chart-row">
            <div class="ndvi-chart-svg-wrap">${svg}</div>
            ${legend}
        </div>
    `;
}

// Shows/hides one calendar year's line+markers (and the selection ring, if it's
// currently pointing at a marker from that year) by toggling year-hidden on every
// SVG element tagged with that year — cheap DOM class flips rather than a redraw,
// since the SVG itself doesn't change, only what's visible.
function setYearVisible(year, visible) {
    if (visible) visibleYears.add(year); else visibleYears.delete(year);
    document.querySelectorAll(`#ndvi-chart [data-year="${year}"]`).forEach((el) => {
        el.classList.toggle('year-hidden', !visible);
    });
    reconcileSelectionVisibility();
}

// Shows/hides one calendar month's observations, across every year, by
// regenerating the series (see buildSeriesMarkup/redrawChartVisuals) rather
// than a simple CSS class flip — the point actually needs to drop out of its
// year's polyline, not just stop being drawn on top of it.
function setMonthVisible(month, visible) {
    if (visible) visibleMonths.add(month); else visibleMonths.delete(month);
    document.querySelector(`.ndvi-month-label[data-month="${month}"]`)?.classList.toggle('month-off', !visible);
    redrawChartVisuals();
    reconcileSelectionVisibility();
}

function setAllMonthsVisible(visible) {
    for (let month = 0; month < 12; month++) {
        if (visible) visibleMonths.add(month); else visibleMonths.delete(month);
        document.querySelector(`.ndvi-month-label[data-month="${month}"]`)?.classList.toggle('month-off', !visible);
    }
    redrawChartVisuals(); // one redraw for all twelve, not twelve redundant ones
    reconcileSelectionVisibility();
}

// If the currently selected observation just got hidden by a year/month toggle,
// moves the selection to the nearest still-visible one (checking forward, then
// backward) — or clears it entirely if nothing is visible at all — rather than
// leaving the raster/ring pointing at a point that's no longer plotted. Also
// clears a keyboard year-hover (see hoveredYearIndex) whose year just got
// hidden, for the same reason — otherwise it'd keep "highlighting" a line
// that's no longer drawn.
function reconcileSelectionVisibility() {
    if (hoveredYearIndex !== null && !visibleYears.has(currentYears()[hoveredYearIndex])) {
        hoveredYearIndex = null;
    }
    if (selectedIndex === null || !currentAnalysis) {
        applyRestingHighlight();
        return;
    }
    const { observations } = currentAnalysis;
    if (isObservationVisible(observations[selectedIndex])) return;
    for (let i = selectedIndex + 1; i < observations.length; i++) {
        if (isObservationVisible(observations[i])) return selectObservation(i);
    }
    for (let i = selectedIndex - 1; i >= 0; i--) {
        if (isObservationVisible(observations[i])) return selectObservation(i);
    }
    selectedIndex = null;
    document.getElementById('ndvi-selection-ring').style.display = 'none';
    hideNdviLegend();
    applyRestingHighlight();
}

// Highlights `year`'s line+markers and dims every other year's on the chart, so
// hovering one point makes its whole seasonal trajectory easy to trace against
// the others. The selection ring is excluded so it stays a consistent marker of
// "currently on the map" regardless of whatever's being hovered. Also
// highlights `year`'s row in the legend list and grays out every other row —
// the legend itself doubling as the "which year is this?" indicator instead of
// a floating tooltip. A row already toggled off (unchecked) keeps its own
// fully-grayed appearance via CSS regardless of this dimming, so there are
// three distinguishable states: hovered, visible-but-not-hovered, and hidden.
function setYearHovered(year) {
    if (isTimeline()) { clearYearHover(); return; } // one continuous line — no per-year series to highlight
    document.querySelectorAll('#ndvi-chart [data-year]').forEach((el) => {
        if (el.id === 'ndvi-selection-ring') return;
        const isThisYear = Number(el.dataset.year) === year;
        el.classList.toggle('ndvi-series-hovered', isThisYear);
        el.classList.toggle('ndvi-series-dimmed', !isThisYear);
    });
    document.querySelectorAll('.ndvi-year-toggle').forEach((el) => {
        const isThisYear = Number(el.dataset.year) === year;
        el.classList.toggle('year-hover-active', isThisYear);
        el.classList.toggle('year-hover-dimmed', !isThisYear);
    });
}

function clearYearHover() {
    document.querySelectorAll('#ndvi-chart [data-year]').forEach((el) => {
        el.classList.remove('ndvi-series-hovered', 'ndvi-series-dimmed');
    });
    document.querySelectorAll('.ndvi-year-toggle').forEach((el) => {
        el.classList.remove('year-hover-active', 'year-hover-dimmed');
    });
}

// Re-applies the highlight for whichever observation is currently selected (or
// clears it if none) — the "resting" state that a mouse hover temporarily
// overrides and mouseout reverts back to, and what left/right arrow-key
// navigation drives directly since there's no mouse position to hover from.
// Takes priority over a keyboard year-hover (see applyRestingHighlight) since
// it pins an actual raster on the map, not just a highlighted line.
function applySelectionHighlight() {
    if (selectedIndex === null || !currentAnalysis) {
        clearYearHover();
        return;
    }
    const marker = document.querySelector(`#ndvi-chart .ndvi-marker[data-index="${selectedIndex}"]`);
    if (!marker) return;
    setYearHovered(Number(marker.dataset.year));
}

// The actual "resting" state a mouse hover temporarily overrides and
// mouseout reverts back to: an observation selection (applySelectionHighlight)
// if there is one, otherwise a keyboard year-hover (up/down arrow keys) if
// there is one, otherwise nothing. Also what up/down arrow-key navigation
// calls directly, mirroring how left/right calls applySelectionHighlight.
function applyRestingHighlight() {
    if (selectedIndex !== null) {
        applySelectionHighlight();
        return;
    }
    if (hoveredYearIndex !== null) {
        const year = currentYears()[hoveredYearIndex];
        if (year !== undefined) {
            setYearHovered(year);
            return;
        }
    }
    clearYearHover();
}

// The chronological index (into currentAnalysis.observations, which is already
// sorted by date) of whichever marker's raster is currently shown on the map —
// null when nothing is selected. Left/right arrow-key navigation (bound once in
// DOMContentLoaded) steps this index and re-runs selectObservation.
let selectedIndex = null;

// Whether `obs` is currently plotted at all — i.e. neither its year nor its
// month is toggled off. Arrow-key navigation (below) uses this to skip past
// hidden observations rather than landing the selection/raster on one that
// isn't even visible in the chart.
function isObservationVisible(obs) {
    if (isTimeline()) return true;
    return visibleYears.has(obs.date.getUTCFullYear()) && visibleMonths.has(obs.date.getUTCMonth());
}

// Index into currentYears() of whichever year's line is highlighted via
// up/down arrow-key navigation — null when nothing is keyboard-hovered.
// Mirrors selectedIndex, but for a whole year's line rather than a single
// observation's raster; the two are independent (see applyRestingHighlight
// for how they combine when reverting from a mouse hover).
let hoveredYearIndex = null;

// The chart's years, chronologically ascending — same computation
// renderNdviChart/redrawChartVisuals already do inline, exposed here so
// up/down arrow-key navigation can step through the same list.
function currentYears() {
    if (!currentAnalysis) return [];
    return [...new Set(currentAnalysis.observations.map((d) => d.date.getUTCFullYear()))].sort();
}

// Positions the selection ring on observation `index`'s marker, loads its raster
// onto the map, and records it as the current selection — shared by marker clicks
// and arrow-key navigation so both stay in sync with the same piece of state.
// `index` is clamped to the valid range rather than ignored when out of bounds, so
// holding an arrow key at either end of the series just stops at the first/last
// observation instead of doing nothing.
async function selectObservation(index) {
    if (!currentAnalysis) return;
    const { observations, ndviData } = currentAnalysis;
    const clamped = Math.max(0, Math.min(index, observations.length - 1));
    selectedIndex = clamped;

    const marker = document.querySelector(`#ndvi-chart .ndvi-marker[data-index="${clamped}"]`);
    const ring = document.getElementById('ndvi-selection-ring');
    if (marker && ring) {
        const year = marker.dataset.year;
        ring.setAttribute('cx', marker.dataset.cx);
        ring.setAttribute('cy', marker.dataset.cy);
        ring.setAttribute('data-year', year);
        ring.style.display = '';
        ring.classList.toggle('year-hidden', !isTimeline() && !visibleYears.has(Number(year)));
        marker.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    applySelectionHighlight();

    // Latest-wins: holding an arrow key fires faster than frames can paint, so only
    // render the most recent selection once per animation frame.
    pendingRasterRender = { observation: observations[clamped], ndviData };
    if (!rasterRenderFrame) {
        rasterRenderFrame = requestAnimationFrame(() => {
            rasterRenderFrame = 0;
            const { observation, ndviData: data } = pendingRasterRender;
            pendingRasterRender = null;
            renderSelectedRaster(observation, data);
        });
    }
}
let pendingRasterRender = null;
let rasterRenderFrame = 0;

// Renders whichever raster layer chartConfig.layerMode currently selects, for
// `observation`, and updates the legend's date label to match whatever was
// actually rendered. In 'rgb' mode that's the *nearest* date in the RGB cube's
// own time axis (see loadRgbData), not necessarily `observation.date` itself —
// the label calls this out ("nearest") whenever the two diverge, so it's clear
// the image isn't from the exact date the chart point represents.
async function renderSelectedRaster(observation, ndviData) {
    const dateLabel = document.getElementById('ndvi-legend-date');
    const loadingEl = document.getElementById('ndvi-layer-loading');
    let renderedDate = observation.date;
    try {
        if (chartConfig.layerMode === 'rgb') {
            // The NDVI cube is always already loaded by this point (analyzePolygon
            // awaits it before a chart can even exist), so this loading state is
            // only ever visible for the RGB cube's first fetch — see loadRgbData.
            document.getElementById('ndvi-layer-loading-text').textContent = 'Loading visible imagery…';
            loadingEl.classList.add('visible');
            const rgbData = await loadRgbData();
            if (!ensureProjectionRegistered(rgbData.crs)) {
                dateLabel.textContent = `Unsupported CRS for the RGB datacube: ${rgbData.crs}`;
                return;
            }
            const rgbIndex = findNearestDateIndex(rgbData.dates, observation.date);
            renderedDate = rgbData.dates[rgbIndex];
            renderRgbRaster(rgbData, rgbIndex);
        } else {
            renderNdviRaster(ndviData, observation.tIndex);
        }
    } catch (e) {
        console.error('Failed to render raster layer:', e);
        dateLabel.textContent = `Failed to load ${chartConfig.layerMode === 'rgb' ? 'RGB' : 'NDVI'} raster: ${e.message}`;
        return;
    } finally {
        loadingEl.classList.remove('visible');
    }

    const isNearestRgb = chartConfig.layerMode === 'rgb' && renderedDate.getTime() !== observation.date.getTime();
    dateLabel.textContent =
        renderedDate.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) +
        (isNearestRgb ? ' (nearest RGB image)' : '');
}

// Runs the whole "polygon drawn" pipeline: load (or reuse) the cached zarr data,
// reproject the polygon into the array's CRS, compute per-timestep NDVI means, and
// render the result — surfacing any failure along the way as panel status text
// rather than letting it throw silently in an event handler.
async function analyzePolygon(polygonFeature) {
    showNdviPanel();
    if (!ndviLoadedSites[currentSiteKey]) setNdviStatus('Loading NDVI data…'); // cube already in memory otherwise
    try {
        const ndviData = await loadNdviData();

        if (!ensureProjectionRegistered(ndviData.crs)) {
            setNdviStatus(`Unsupported CRS for this datacube: ${ndviData.crs}`, true);
            return;
        }

        const polygon = polygonFeature.getGeometry().clone();
        if (ndviData.crs !== 'EPSG:4326') {
            polygon.transform('EPSG:4326', ndviData.crs);
        }

        const observations = computeObservations(ndviData, polygon);
        if (observations.length === 0) {
            setNdviStatus("The selected field doesn't overlap this site's data grid.", true);
            return;
        }

        renderNdviChart(observations, ndviData);
    } catch (e) {
        console.error('NDVI analysis failed:', e);
        setNdviStatus(`Failed to load/aggregate NDVI data: ${e.message}`, true);
    }
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

function clearSelection() {
    selectedFarmFeature = null;
    farmLayer.changed();
    updateYieldReadout(null);
    drawSource.clear();
    hideNdviPanel();
    hideNdviLegend();
    currentAnalysis = null;
    selectedIndex = null;
    hoveredYearIndex = null;
}

// Click a farm field to see its NDVI timeseries: the clicked polygon is highlighted
// (on the same layer the drawn polygon used to be) and run through the same
// analyzePolygon pipeline. Only the farm-boundaries layer is selectable.
let selectedFarmFeature = null;

// Farm features live in the view projection (EPSG:3857); analyzePolygon wants lon/lat.
function analyzeSelectedField() {
    if (!selectedFarmFeature) return;
    const geom = selectedFarmFeature.getGeometry().clone();
    const [x0] = geom.getExtent();
    if (Math.abs(x0) > 360) geom.transform('EPSG:3857', 'EPSG:4326');
    analyzePolygon(new Feature(geom));
}

// The cloud threshold changed: recompute the chart for the selected field and the yield
// proxy for every loaded field with the new set of scenes.
function applyCloudThreshold() {
    updateCloudCount();
    if (!lastNdviData) return;
    for (const f of farmSource.getFeatures()) f.set('yieldValue', undefined);
    analyzeSelectedField();
    computeYieldForLoadedFields(selectedFarmFeature).catch((e) => console.error('Yield computation failed:', e));
}

function selectFarmField(farmFeature) {
    selectedFarmFeature = farmFeature;
    farmLayer.changed(); // restyle: the selected field is drawn white
    drawSource.clear();
    // Drop the previous field's NDVI map overlay and selected date, as starting a new
    // drawing used to: otherwise the last date's raster stays painted over the map.
    hideNdviLegend();
    currentAnalysis = null;
    selectedIndex = null;
    hoveredYearIndex = null;
    const highlight = farmFeature.clone();
    drawSource.addFeature(highlight);
    updateYieldReadout(farmFeature);

    analyzeSelectedField();
    // Compute the yield proxy for this field (and, once the cube is loaded, the rest).
    computeYieldForLoadedFields(farmFeature).catch((e) => console.error('Yield computation failed:', e));
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

// __COMMIT_SHA__ is a build-time string constant (see vite.config.js's `define`) —
// not a real identifier, so no import/declaration exists for it in this file.
document.getElementById('build-version').textContent = typeof __COMMIT_SHA__ !== 'undefined' ? __COMMIT_SHA__ : 'dev';

document.addEventListener('DOMContentLoaded', () => {
    // Hit-test the farm polygons ourselves (point-in-polygon on the layer's source)
    // instead of map.forEachFeatureAtPixel/hasFeatureAtPixel: OpenLayers' pixel hit
    // detection on this layer left black polygons painted over the other fields on
    // the next render.
    const fieldAt = (coordinate) => {
        if (!farmLayer.getVisible()) return undefined;
        return farmSource.forEachFeatureIntersectingExtent(
            [coordinate[0], coordinate[1], coordinate[0], coordinate[1]],
            (f) => (f.getGeometry().intersectsCoordinate(coordinate) ? f : undefined));
    };
    map.on('singleclick', (event) => {
        const field = fieldAt(event.coordinate);
        if (field) selectFarmField(field);
    });
    map.on('pointermove', (event) => {
        if (event.dragging) return;
        map.getTargetElement().style.cursor = fieldAt(event.coordinate) ? 'pointer' : '';
    });


    // Closing the window also deselects the field (there is no separate Clear button).
    document.getElementById('ndvi-panel-close').addEventListener('click', clearSelection);
    document.getElementById('login-button').addEventListener('click', loginClicked);
    document.getElementById('gate-login-button').addEventListener('click', loginClicked);

    // Chart settings popover: fixed Y-axis range + line color mode. Initializes
    // the number inputs from chartConfig's defaults so they show something
    // sensible even before the user has ever touched them.
    const cloudSlider = document.getElementById('ndvi-settings-cloud');
    cloudSlider.addEventListener('input', () => {
        cloudConfig.maxCloudPct = Number(cloudSlider.value);
        document.getElementById('ndvi-settings-cloud-value').textContent = cloudSlider.value;
        updateCloudCount();
    });
    cloudSlider.addEventListener('change', applyCloudThreshold);
    document.getElementById('ndvi-settings-dim').addEventListener('input', (event) => {
        const pct = Number(event.target.value);
        document.getElementById('ndvi-settings-dim-value').textContent = pct;
        outsideDim = pct / 100;
        if (ndviRasterSource) ndviRasterSource.changed();
    });
    document.getElementById('ndvi-settings-ymin').value = chartConfig.yAxisMin;
    document.getElementById('ndvi-settings-ymax').value = chartConfig.yAxisMax;
    // The settings dialog opens beside the NDVI panel, to its right and level with the
    // gear, so the chart stays visible and changes can be watched live. If there is no
    // room on the right it is pushed as far right as the window allows, above the gear.
    function placeSettingsPanel() {
        const panel = document.getElementById('ndvi-panel').getBoundingClientRect();
        const btn = document.getElementById('ndvi-settings-button').getBoundingClientRect();
        const dlg = document.getElementById('ndvi-settings-panel');
        const w = dlg.offsetWidth, gap = 10;
        dlg.style.right = 'auto';
        if (panel.right + gap + w <= window.innerWidth - 8) {
            dlg.style.left = `${panel.width + gap}px`;
            dlg.style.bottom = '0px';
        } else {
            // Not enough room beside the panel: push it as far right as the window allows
            // and sit it above the gear, so it covers as little of the chart as possible.
            const left = Math.max(8, window.innerWidth - w - 8);
            dlg.style.left = `${left - panel.left}px`;
            dlg.style.bottom = `${panel.bottom - btn.top + 8}px`;
        }
    }
    document.getElementById('ndvi-settings-button').addEventListener('click', () => {
        const dlg = document.getElementById('ndvi-settings-panel');
        dlg.hidden = !dlg.hidden;
        if (!dlg.hidden) placeSettingsPanel();
    });
    document.getElementById('ndvi-settings-close').addEventListener('click', () => {
        document.getElementById('ndvi-settings-panel').hidden = true;
    });
    document.getElementById('ndvi-settings-fixed-yaxis').addEventListener('change', (event) => {
        chartConfig.fixedYAxis = event.target.checked;
        document.getElementById('ndvi-settings-yaxis-inputs').hidden = !chartConfig.fixedYAxis;
        redrawChartVisuals();
    });
    document.getElementById('ndvi-settings-ymin').addEventListener('change', (event) => {
        chartConfig.yAxisMin = parseFloat(event.target.value);
        if (chartConfig.fixedYAxis) redrawChartVisuals();
    });
    document.getElementById('ndvi-settings-ymax').addEventListener('change', (event) => {
        chartConfig.yAxisMax = parseFloat(event.target.value);
        if (chartConfig.fixedYAxis) redrawChartVisuals();
    });
    document.querySelectorAll('input[name="ndvi-color-mode"]').forEach((radio) => {
        radio.addEventListener('change', (event) => {
            if (!event.target.checked) return;
            chartConfig.colorMode = event.target.value;
            redrawChartVisuals();
        });
    });
    document.querySelectorAll('input[name="ndvi-value-mode"]').forEach((radio) => {
        radio.addEventListener('change', (event) => {
            if (!event.target.checked) return;
            chartConfig.valueMode = event.target.value;
            redrawChartVisuals();
        });
    });
    document.getElementById('ndvi-settings-interpolate').addEventListener('change', (event) => {
        chartConfig.interpolateLowCoverage = event.target.checked;
        redrawChartVisuals();
    });
    document.getElementById('ndvi-settings-wrap-years').addEventListener('change', (event) => {
        chartConfig.wrapYears = event.target.checked;
        redrawChartVisuals();
    });

    // Map layer (NDVI / Visible) and chart view (stacked / timeline), both in
    // the settings popover.
    document.querySelectorAll('input[name="ndvi-layer-mode"]').forEach((radio) => {
        radio.addEventListener('change', (event) => {
            if (!event.target.checked) return;
            const layer = event.target.value;
            if (layer === chartConfig.layerMode) return;
            chartConfig.layerMode = layer;
            if (selectedIndex !== null && currentAnalysis) {
                renderSelectedRaster(currentAnalysis.observations[selectedIndex], currentAnalysis.ndviData);
            }
        });
    });
    document.querySelectorAll('input[name="ndvi-view-mode"]').forEach((radio) => {
        radio.addEventListener('change', (event) => {
            if (!event.target.checked) return;
            chartConfig.viewMode = event.target.value;
            applyViewMode();
        });
    });

    // Delegated click handler for the chart's markers and month labels (bound
    // once here, rather than per renderNdviChart call, so redrawing doesn't stack
    // duplicate listeners — see currentAnalysis's comment).
    document.getElementById('ndvi-panel-body').addEventListener('click', (event) => {
        if (event.target.dataset.monthAll !== undefined) {
            // Mirrors the year "All" checkbox's semantics: if every month is
            // currently visible, hide them all; otherwise show them all.
            setAllMonthsVisible(visibleMonths.size < 12);
            return;
        }
        if (event.target.classList.contains('ndvi-month-label')) {
            const month = Number(event.target.dataset.month);
            setMonthVisible(month, !visibleMonths.has(month));
            return;
        }
        const index = event.target.dataset.index;
        if (index === undefined || !currentAnalysis) return;
        selectObservation(Number(index));
    });

    // Delegated change handler for the legend's per-year and "Toggle all"
    // checkboxes — same bind-once rationale as the click handler above.
    document.getElementById('ndvi-panel-body').addEventListener('change', (event) => {
        if (event.target.id === 'ndvi-year-toggle-all-checkbox') {
            const checked = event.target.checked;
            document.querySelectorAll('.ndvi-year-checkbox').forEach((cb) => {
                cb.checked = checked;
                setYearVisible(Number(cb.dataset.year), checked);
            });
            return;
        }
        if (event.target.classList.contains('ndvi-year-checkbox')) {
            setYearVisible(Number(event.target.dataset.year), event.target.checked);
            const allChecked = [...document.querySelectorAll('.ndvi-year-checkbox')].every((cb) => cb.checked);
            document.getElementById('ndvi-year-toggle-all-checkbox').checked = allChecked;
        }
    });

    // Left/right arrow keys step the current raster selection through the
    // chronological observation list — only once a marker has actually been
    // clicked (selectedIndex set), so arrow keys don't do anything unexpected
    // before then. Up/down arrow keys instead step a keyboard "year hover"
    // through the chart's years (see hoveredYearIndex/currentYears),
    // highlighting that year's line without touching the map/raster
    // selection — a keyboard equivalent of hovering a legend row, usable
    // even before anything's been clicked. Both skip past toggled-off
    // entries rather than landing on one that isn't visible. Left/right
    // clamp at the ends (there's nothing sensible to land on beyond the
    // observation list); up/down instead wrap through "nothing hovered" at
    // the ends, so continuing past the last/first year clears the highlight
    // back to the default all-years look rather than getting stuck there.
    // Not scoped to the panel having focus: with no text inputs in this app,
    // there's nothing else on the page arrow keys would otherwise do.
    document.addEventListener('keydown', (event) => {
        if (!currentAnalysis) return;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            if (selectedIndex === null) return;
            event.preventDefault();
            const { observations } = currentAnalysis;
            const step = event.key === 'ArrowRight' ? 1 : -1;
            let next = selectedIndex + step;
            while (next >= 0 && next < observations.length && !isObservationVisible(observations[next])) {
                next += step;
            }
            // Ran off the end without finding a visible observation in that
            // direction — stay put rather than selecting one that's hidden.
            if (next < 0 || next >= observations.length) return;
            selectObservation(next);
            return;
        }
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            if (isTimeline()) return;
            const years = currentYears();
            if (years.length === 0) return;
            event.preventDefault();
            const step = event.key === 'ArrowUp' ? 1 : -1;
            // Nothing hovered yet — anchor at the end the step is heading
            // away from, so the very first press lands on the first year in
            // that direction rather than skipping straight to the second.
            let next = hoveredYearIndex === null ? (step === 1 ? 0 : years.length - 1) : hoveredYearIndex + step;
            while (next >= 0 && next < years.length && !visibleYears.has(years[next])) {
                next += step;
            }
            // Ran past the last/first year — clear the hover rather than
            // sticking at the end, so one more press in the same direction
            // starts back over from that end.
            hoveredYearIndex = (next < 0 || next >= years.length) ? null : next;
            applyRestingHighlight();
        }
    });

    // Delegated hover handlers — cover both the chart's own markers/lines and the
    // legend's year rows (hovering a legend row highlights that series exactly
    // like hovering one of its points), same bind-once rationale as the click/
    // change handlers above. Uses closest('[data-year]') rather than reading
    // event.target directly, since a legend row's year text sits in a nested
    // <span> without its own data-year. mouseout only reverts the highlight once
    // the pointer has actually left that year's territory — not just moved
    // between two data-year elements for the SAME year (e.g. the stacked hit-
    // circle and visible dot for one point, or from a chart marker to its
    // legend row) — by comparing years, not elements.
    document.getElementById('ndvi-panel-body').addEventListener('mouseover', (event) => {
        const yearEl = event.target.closest('[data-year]');
        if (!yearEl) return;
        const year = Number(yearEl.dataset.year);
        if (!visibleYears.has(year)) return; // nothing to highlight if it's toggled off
        setYearHovered(year);
    });
    document.getElementById('ndvi-panel-body').addEventListener('mouseout', (event) => {
        const leavingYearEl = event.target.closest('[data-year]');
        if (!leavingYearEl) return;
        const enteringYearEl = event.relatedTarget?.closest?.('[data-year]');
        if (enteringYearEl && Number(enteringYearEl.dataset.year) === Number(leavingYearEl.dataset.year)) return;
        // Revert to whatever's actually selected/hovered (arrow-key/click),
        // rather than clearing outright — hover is a temporary look, not a
        // reset.
        applyRestingHighlight();
    });
});

// ---- Chart: yield proxy vs forest cover ------------------------------------------
// One point per farm field that has a yield proxy: x = forest share (NLCD 2024) of the
// grid cell the field's centre falls in (BLM survey section, or the 1 km / 2 km grid if
// one is chosen), y = the field's yield proxy (peak NDVI, or t/ha in that mode).
const ycState = { points: [], cells: 0, skipped: 0, pending: 0, run: 0 };
const ycDialog = document.getElementById('yield-chart-dialog');
const ycCanvas = document.getElementById('yield-chart-canvas');
const ycNote = document.getElementById('yield-chart-note');

function pointInRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

async function computeYieldForestPoints(run) {
    const farms = farmSource.getFeatures().filter((f) => typeof f.get('yieldValue') === 'number');
    ycState.pending = farmSource.getFeatures().length - farms.length;
    const size = gridSizeMeters || SECTION_M;
    const toUtm = proj4('EPSG:4326', GRID_PROJ_DEF);
    const BIN = 0.2; // degrees: keeps each NLCD request within its 1024 px cap
    const bins = new globalThis.Map();
    for (const f of farms) {
        const g = f.getGeometry();
        const [lon, lat] = (g.getInteriorPoint ? g.getInteriorPoint().getCoordinates() : g.getExtent().slice(0, 2));
        const key = `${Math.floor(lon / BIN)}:${Math.floor(lat / BIN)}`;
        if (!bins.has(key)) bins.set(key, { farms: [], w: Infinity, s: Infinity, e: -Infinity, n: -Infinity });
        const b = bins.get(key);
        b.farms.push({ f, lon, lat });
        b.w = Math.min(b.w, lon); b.e = Math.max(b.e, lon); b.s = Math.min(b.s, lat); b.n = Math.max(b.n, lat);
    }
    const points = [];
    let cells = 0, skipped = 0, done = 0;
    for (const b of bins.values()) {
        ycNote.textContent = `Reading forest cover… ${done} of ${farms.length} fields`;
        const cellRings = new globalThis.Map(); // cell key -> ring
        const cellOf = new globalThis.Map();    // farm -> cell key
        if (size === SECTION_M) {
            const pad = 0.02;
            let rings = [];
            try { rings = await fetchSurveySections([b.w - pad, b.s - pad, b.e + pad, b.n + pad]); } catch (err) { console.error('Survey sections unavailable:', err); }
            for (const item of b.farms) {
                const idx = rings.findIndex((r) => pointInRing(item.lon, item.lat, r));
                if (idx >= 0) { cellRings.set(idx, rings[idx]); cellOf.set(item, idx); }
            }
        } else {
            for (const item of b.farms) {
                const [x, y] = toUtm.forward([item.lon, item.lat]);
                const c = Math.floor(x / size), r = Math.floor(y / size);
                const key = `${c},${r}`;
                if (!cellRings.has(key)) {
                    const ring = [[c, r], [c + 1, r], [c + 1, r + 1], [c, r + 1], [c, r]].map(([cx, cy]) => toUtm.inverse([cx * size, cy * size]));
                    cellRings.set(key, ring);
                }
                cellOf.set(item, key);
            }
        }
        if (run !== ycState.run) return;
        const keys = [...cellRings.keys()];
        let fractions = [];
        if (keys.length) fractions = await forestFractionsForCells(keys.map((k) => cellRings.get(k)), () => run === ycState.run);
        if (!fractions || run !== ycState.run) return;
        const frac = new globalThis.Map(keys.map((k, i) => [k, fractions[i]]));
        cells += keys.length;
        for (const item of b.farms) {
            const v = frac.get(cellOf.get(item));
            if (v === undefined || v === null) { skipped++; continue; }
            points.push({ forest: v, ndvi: item.f.get('yieldValue'), name: item.f.get('FARM_NAME') });
        }
        done += b.farms.length;
        Object.assign(ycState, { points: points.slice(), cells, skipped });
        drawYieldChart();
    }
    Object.assign(ycState, { points, cells, skipped });
}

function drawYieldChart() {
    const dpr = window.devicePixelRatio || 1;
    const cssW = ycCanvas.clientWidth, cssH = ycCanvas.clientHeight;
    ycCanvas.width = cssW * dpr; ycCanvas.height = cssH * dpr;
    const ctx = ycCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const L = 56, R = 16, T = 12, B = 44;
    const tonnes = yieldState.tonnes;
    const pts = ycState.points.map((p) => ({ ...p, y: tonnes ? yieldToTonnes(p.ndvi) : p.ndvi, x: p.forest * 100 }));
    let y0 = tonnes ? 1 : 0, y1 = tonnes ? 5 : 1;
    if (!tonnes && pts.length) {
        const ys = pts.map((p) => p.y);
        y0 = Math.max(0, Math.floor((Math.min(...ys) - 0.02) * 20) / 20);
        y1 = Math.min(1, Math.ceil((Math.max(...ys) + 0.02) * 20) / 20);
        if (y1 - y0 < 0.1) y1 = y0 + 0.1;
    }
    const px = (x) => L + (x / 100) * (cssW - L - R);
    const py = (y) => T + (1 - (y - y0) / (y1 - y0)) * (cssH - T - B);
    ctx.font = '11px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillStyle = '#666'; ctx.strokeStyle = '#e6e6e6'; ctx.lineWidth = 1;
    for (let x = 0; x <= 100; x += 20) {
        ctx.beginPath(); ctx.moveTo(px(x), T); ctx.lineTo(px(x), cssH - B); ctx.stroke();
        ctx.textAlign = 'center'; ctx.fillText(`${x}%`, px(x), cssH - B + 15);
    }
    const step = tonnes ? 1 : (y1 - y0 > 0.5 ? 0.1 : 0.05);
    for (let y = Math.ceil(y0 / step - 1e-9) * step; y <= y1 + 1e-9; y += step) {
        ctx.beginPath(); ctx.moveTo(L, py(y)); ctx.lineTo(cssW - R, py(y)); ctx.stroke();
        ctx.textAlign = 'right'; ctx.fillText(tonnes ? y.toFixed(0) : y.toFixed(2), L - 6, py(y) + 4);
    }
    ctx.fillStyle = '#333'; ctx.textAlign = 'center';
    ctx.fillText('Forest cover of the grid cell (NLCD 2024)', L + (cssW - L - R) / 2, cssH - 8);
    ctx.save(); ctx.translate(13, T + (cssH - T - B) / 2); ctx.rotate(-Math.PI / 2);
    ctx.fillText(tonnes ? 'Yield (t/ha, indicative)' : 'Yield proxy (peak NDVI)', 0, 0); ctx.restore();
    ctx.fillStyle = 'rgba(44, 74, 110, 0.45)';
    for (const p of pts) { ctx.beginPath(); ctx.arc(px(p.x), py(p.y), 3.5, 0, Math.PI * 2); ctx.fill(); }
    // Least-squares trend line and r.
    let stats = '';
    if (pts.length >= 3) {
        const n = pts.length, mx = pts.reduce((a, p) => a + p.x, 0) / n, my = pts.reduce((a, p) => a + p.y, 0) / n;
        let sxx = 0, sxy = 0, syy = 0;
        for (const p of pts) { sxx += (p.x - mx) ** 2; sxy += (p.x - mx) * (p.y - my); syy += (p.y - my) ** 2; }
        if (sxx > 0 && syy > 0) {
            const slope = sxy / sxx, icpt = my - slope * mx, r = sxy / Math.sqrt(sxx * syy);
            const xa = Math.min(...pts.map((p) => p.x)), xb = Math.max(...pts.map((p) => p.x));
            ctx.strokeStyle = '#d9541e'; ctx.lineWidth = 2;
            ctx.beginPath(); ctx.moveTo(px(xa), py(slope * xa + icpt)); ctx.lineTo(px(xb), py(slope * xb + icpt)); ctx.stroke();
            stats = ` · trend line r = ${r.toFixed(2)} (R² ${(r * r).toFixed(2)})`;
        }
    }
    const label = gridSizeMeters === 1000 ? '1 km' : gridSizeMeters === 2000 ? '2 km' : 'BLM section';
    ycNote.textContent = `${pts.length} fields in ${ycState.cells} ${label} cells` + stats
        + (ycState.skipped ? ` · ${ycState.skipped} skipped (no cell or land-cover data)` : '')
        + (ycState.pending ? ` · ${ycState.pending} loaded fields have no yield yet` : '');
}

async function openYieldChart() {
    ycDialog.hidden = false;
    const run = ++ycState.run;
    ycState.points = []; ycState.cells = 0; ycState.skipped = 0;
    drawYieldChart();
    ycNote.textContent = 'Preparing…';
    try {
        await computeYieldForLoadedFields(null); // make sure every loaded field has its yield
        if (run !== ycState.run) return;
        await computeYieldForestPoints(run);
        if (run === ycState.run) drawYieldChart();
    } catch (e) {
        console.error('Yield chart failed:', e);
        if (run === ycState.run) ycNote.textContent = 'Could not build the chart (the land-cover or survey service did not respond)';
    }
}
document.getElementById('yield-chart-button').addEventListener('click', openYieldChart);
document.getElementById('yield-chart-close').addEventListener('click', () => { ycDialog.hidden = true; ycState.run++; });
ycDialog.addEventListener('click', (e) => { if (e.target === ycDialog) { ycDialog.hidden = true; ycState.run++; } });
window.addEventListener('resize', () => { if (!ycDialog.hidden) drawYieldChart(); });
