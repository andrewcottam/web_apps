import { Map, View } from 'ol';
import { useGeographic, transformExtent } from 'ol/proj';
import { getCenter } from 'ol/extent';
import Control from 'ol/control/Control';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';
import ImageLayer from 'ol/layer/Image';
import TileLayer from 'ol/layer/Tile';
import TileWMS from 'ol/source/TileWMS';
import TileImage from 'ol/source/TileImage';
import XYZ from 'ol/source/XYZ';
import { createXYZ } from 'ol/tilegrid';
import ImageCanvas from 'ol/source/ImageCanvas';
import ImageStatic from 'ol/source/ImageStatic';
import { Fill, Stroke, Style, Text } from 'ol/style';
import RegularShape from 'ol/style/RegularShape';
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
// Only restor.eco accounts may sign in. 'hd' only steers Google's account chooser; the real check is isAllowedUser below
// (and it must also be enforced where the data is served, in fgb_proxy).
const ALLOWED_EMAIL_DOMAIN = 'restor.eco';
provider.setCustomParameters({ hd: ALLOWED_EMAIL_DOMAIN, prompt: 'select_account' });
// Individual addresses outside that domain that may also sign in (exact match, lower case).
const ALLOWED_EXTRA_EMAILS = ['thomas.crowther11@gmail.com', 'a.cottam@gmail.com'];
const isAllowedUser = (u) => {
    const email = u && u.email ? u.email.toLowerCase() : '';
    return !!email && u.emailVerified !== false && (email.endsWith('@' + ALLOWED_EMAIL_DOMAIN) || ALLOWED_EXTRA_EMAILS.includes(email));
};
function rejectUser(user) {
    console.info('[auth] rejecting', user && user.email);
    const who = user && user.email ? user.email : 'that account';
    console.warn('Sign-in rejected:', user && user.email, 'verified:', user && user.emailVerified);
    signOut(auth).catch(() => {});
    showDataNotice(`Sign-in is limited to <b>@${ALLOWED_EMAIL_DOMAIN}</b> accounts and approved addresses, and <b>${escapeHtml(who)}</b> is not one. Please sign in with your ${ALLOWED_EMAIL_DOMAIN} address.`);
}

// Fixed zarr stores this app samples — two independently-generated per-site
// datacubes: a derived NDVI timeseries, and a true-color RGB composite (see
// loadRgbData). Switchable in the UI via the legend's NDVI/Visible toggle.
const BUCKET_URL = 'https://storage.googleapis.com/restor-datacube';

// The sample area this app covers. `slug` names the per-site stores under
// sentinel2_ndvi/ and sentinel2_rgb/. `extent` is [minLon, minLat, maxLon, maxLat].
const SITES = {
    'star-of-the-west': {
        label: 'Prairie Gold',
        slug: 'star-of-the-west',
        extent: [-83.72781279677886, 43.29762812849104, -83.56556464151794, 43.37688517880135],
    },
};
const currentSiteKey = 'star-of-the-west';

function ndviStoreUrl() { return `${BUCKET_URL}/sentinel2_ndvi/${SITES[currentSiteKey].slug}_timeseries.zarr`; }
function rgbStoreUrl() { return `${BUCKET_URL}/sentinel2_rgb/${SITES[currentSiteKey].slug}_timeseries.zarr`; }

const DEFAULT_LAT = 43.510575;
const DEFAULT_LON = -84.114510;
const DEFAULT_ZOOM = 8.89;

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
// "Dim outside farm" slider. Applied inside the NDVI layer; the spatial design also uses it to dim the map outside the grid cell.
let outsideDim = 0.25;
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

// ---- Notices and the land cover fallback ------------------------------------
// A small dismissible banner for problems with outside data services.
function showDataNotice(html) {
    const n = document.getElementById('data-notice');
    document.getElementById('data-notice-text').innerHTML = html;
    n.hidden = false;
}
document.getElementById('data-notice-close').addEventListener('click', () => { document.getElementById('data-notice').hidden = true; });

// When the USGS (MRLC) server is down, the land cover display switches to Esri's open 10 m land cover
// (Impact Observatory, Sentinel-2, 2024), which has different classes, so the class filter is hidden.
// The forest-cover and cell-design analysis switch to it too (see loadLandCoverImage).
const ESRI_LC_URL = 'https://ic.imagery1.arcgis.com/arcgis/rest/services/Sentinel2_10m_LandCover/ImageServer/exportImage';
const esriLandCoverLayer = new TileLayer({
    visible: false,
    opacity: 0.75,
    zIndex: OVERLAY_Z_INDEX + 1,
    source: new TileImage({
        tileGrid: createXYZ({ tileSize: 256 }),
        projection: 'EPSG:3857',
        crossOrigin: 'anonymous',
        attributions: 'Land cover: Esri, Impact Observatory, Microsoft (Sentinel-2 10 m, 2024)',
        tileUrlFunction: (tc) => {
            if (!tc) return undefined;
            const [z, x, y] = tc;
            const ext = createXYZ({ tileSize: 256 }).getTileCoordExtent([z, x, y]);
            return ESRI_LC_URL + '?' + new URLSearchParams({
                bbox: ext.join(','), bboxSR: '3857', imageSR: '3857', size: '256,256', format: 'png', transparent: 'true',
                time: String(Date.UTC(2024, 6, 1)), f: 'image',
            });
        },
    }),
});
map.addLayer(esriLandCoverLayer);
let nlcdFallback = false;
let nlcdErrors = 0;
function syncLandCoverLayers() {
    const on = document.getElementById('nlcd-toggle').checked;
    nlcdLayer.setVisible(on && !nlcdFallback);
    esriLandCoverLayer.setVisible(on && nlcdFallback);
    syncLayersBox();
}
let nlcdNoticeShown = false;
// Called when any NLCD request fails after its retries (display tiles, forest-cover images).
function reportNlcdDown() {
    if (nlcdNoticeShown) return;
    nlcdNoticeShown = true;
    nlcdFallback = true;
    syncLandCoverLayers();
    showDataNotice('<b>The USGS NLCD land cover service is not responding.</b> The map is showing Esri\u2019s 10 m land cover (2024) instead, for the map and for forest cover and cell design. Its classes differ, so forest figures may differ slightly from NLCD; each result records its source and year. Reload the page to try NLCD again.');
}
// Land cover used for the analysis (forest share, cell design). NLCD first; if it fails, Esri's 10 m land cover
// stands in. Every result records which source and year it came from.
const NLCD_YEAR = 2024, ESRI_LC_YEAR = 2024;
const LC_SOURCES = {
    nlcd: { key: 'nlcd', name: 'NLCD', year: NLCD_YEAR },
    esri: { key: 'esri', name: 'Esri 10 m land cover', year: ESRI_LC_YEAR },
};
// Esri's classes mapped onto the same kinds as NLCD: [kind, rgb]. Snow/ice and clouds are treated as no data.
const ESRI_PALETTE = [
    ['forest', [53, 130, 33]], ['water', [26, 91, 171]], ['wetland', [135, 209, 158]], ['open', [255, 219, 92]],
    ['developed', [237, 2, 42]], ['open', [237, 233, 228]], ['open', [239, 207, 168]],
];
let lastLandCover = null; // the source object last used by the analysis
function landCoverLabel() { const l = lastLandCover || LC_SOURCES.nlcd; return `${l.name} ${l.year}`; }
function forestRgbFor(src) { return src.key === 'esri' ? [ESRI_PALETTE[0][1]] : NLCD_FOREST_RGB; }
async function loadLandCoverImage(minLon, minLat, maxLon, maxLat, W, H) {
    const bbox = [minLon, minLat, maxLon, maxLat].join(',');
    const load = async (url, attempts) => {
        for (let a = 0; a < attempts; a++) {
            if (a) await new Promise((r) => setTimeout(r, 1500 * a));
            const cand = new Image();
            cand.crossOrigin = 'anonymous';
            try {
                await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('land cover image timed out')), 20000); cand.onload = () => { clearTimeout(t); res(); }; cand.onerror = () => { clearTimeout(t); rej(new Error('land cover image failed to load')); }; cand.src = url; });
                return cand;
            } catch (err) { if (a === attempts - 1) throw err; }
        }
    };
    if (!nlcdFallback) {
        try {
            const img = await load('https://www.mrlc.gov/geoserver/mrlc_display/wms?' + new URLSearchParams({
                service: 'WMS', version: '1.1.1', request: 'GetMap', layers: 'Annual_NLCD_LndCov_2024_CU_C1V1-wmstest', styles: '', srs: 'EPSG:4326',
                bbox, width: W, height: H, format: 'image/png', transparent: 'true',
            }), 2);
            lastLandCover = LC_SOURCES.nlcd;
            return { img, source: LC_SOURCES.nlcd };
        } catch (err) { reportNlcdDown(); }
    }
    // Ask in Web Mercator with a size matching the box's own aspect ratio: with a degrees box and a W x H that doesn't match
    // it (a degree of longitude is shorter than a degree of latitude), the server pads the box and the image shifts north.
    const mercY = (lat) => 6378137 * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
    const mx0 = minLon * Math.PI / 180 * 6378137, mx1 = maxLon * Math.PI / 180 * 6378137, my0 = mercY(minLat), my1 = mercY(maxLat);
    const img = await load(ESRI_LC_URL + '?' + new URLSearchParams({
        bbox: [mx0, my0, mx1, my1].join(','), bboxSR: '3857', imageSR: '3857', size: `${W},${Math.max(1, Math.round(W * (my1 - my0) / (mx1 - mx0)))}`, format: 'png', transparent: 'true',
        interpolation: 'RSP_NearestNeighbor', time: String(Date.UTC(ESRI_LC_YEAR, 6, 1)), f: 'image',
    }), 2);
    lastLandCover = LC_SOURCES.esri;
    return { img, source: LC_SOURCES.esri };
}
nlcdLayer.getSource().on('tileloaderror', () => {
    // A few failed tiles are normal; several in a row means the server is down.
    if (++nlcdErrors >= 4 && document.getElementById('nlcd-toggle').checked) reportNlcdDown();
});
nlcdLayer.getSource().on('tileloadend', () => { nlcdErrors = 0; });

// Land cover classes: the MRLC server ignores client styling (SLD), so tiles are recoloured in the browser.
// The WMS returns the official NLCD palette, so any pixel that isn't one of the chosen classes' colours is made
// transparent. The server sends CORS headers, so pixels are readable.
const NLCD_CLASSES = [
    ['Open water', [71, 107, 160]],
    ['Developed, open space', [221, 201, 201]],
    ['Developed, low', [216, 147, 130]],
    ['Developed, medium', [237, 0, 0]],
    ['Developed, high', [170, 0, 0]],
    ['Barren', [178, 173, 163]],
    ['Deciduous forest', [104, 170, 99]],
    ['Evergreen forest', [28, 99, 48]],
    ['Mixed forest', [181, 201, 142]],
    ['Shrub', [204, 186, 124]],
    ['Grassland', [226, 226, 193]],
    ['Pasture and hay', [219, 216, 61]],
    ['Cultivated crops', [170, 112, 40]],
    ['Woody wetlands', [186, 216, 234]],
    ['Emergent wetlands', [112, 163, 186]],
];
// The three forest classes (deciduous, evergreen, mixed), also used to measure the forest share of each cell.
const NLCD_FOREST_RGB = NLCD_CLASSES.slice(6, 9).map((c) => c[1]);
let nlcdKeepRgb = NLCD_CLASSES.map((c) => c[1]);
function classFilterTileLoader(imageTile, src) {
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
            for (const [r, g, b] of nlcdKeepRgb) {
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
function applyNlcdClasses() {
    const boxes = [...document.querySelectorAll('.nlcd-class')];
    const on = boxes.filter((b) => b.checked);
    const all = document.getElementById('nlcd-all');
    all.checked = on.length === boxes.length;
    all.indeterminate = on.length > 0 && on.length < boxes.length;
    nlcdKeepRgb = on.map((b) => NLCD_CLASSES[Number(b.dataset.i)][1]);
    const source = nlcdLayer.getSource();
    source.setTileLoadFunction(on.length === boxes.length ? nlcdDefaultTileLoader : classFilterTileLoader);
    source.refresh();
}
document.querySelectorAll('.nlcd-class').forEach((b) => b.addEventListener('change', applyNlcdClasses));
document.getElementById('nlcd-all').addEventListener('change', (event) => {
    document.querySelectorAll('.nlcd-class').forEach((b) => { b.checked = event.target.checked; });
    applyNlcdClasses();
});
// The same class filter for the Esri fallback: its tiles use a fixed palette too, so unticked classes are made transparent.
const ESRI_CLASSES = [
    ['Water', [26, 91, 171]], ['Trees', [53, 130, 33]], ['Flooded vegetation', [135, 209, 158]], ['Crops', [255, 219, 92]],
    ['Built area', [237, 2, 42]], ['Bare ground', [237, 233, 228]], ['Rangeland', [239, 207, 168]], ['Snow / ice', [242, 250, 255]],
];
let esriKeepRgb = ESRI_CLASSES.map((c) => c[1]);
const esriDefaultTileLoader = esriLandCoverLayer.getSource().getTileLoadFunction();
function esriFilterTileLoader(imageTile, src) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.width; canvas.height = img.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const px = data.data;
        for (let i = 0; i < px.length; i += 4) {
            let keep = false;
            for (const [r, g, b] of esriKeepRgb) {
                if (Math.abs(px[i] - r) < 3 && Math.abs(px[i + 1] - g) < 3 && Math.abs(px[i + 2] - b) < 3) { keep = true; break; }
            }
            if (!keep) px[i + 3] = 0;
        }
        ctx.putImageData(data, 0, 0);
        imageTile.getImage().src = canvas.toDataURL('image/png');
    };
    img.onerror = () => imageTile.setState(3);
    img.src = src;
}
document.getElementById('lb-esri').innerHTML = '<label class="lb-row"><input type="checkbox" id="esri-all" checked> All classes</label>' +
    ESRI_CLASSES.map(([name, [r, g, b]], i) => `<label class="lb-row lb-class"><input type="checkbox" class="esri-class" data-i="${i}" checked><span class="lb-sw" style="background:rgb(${r}, ${g}, ${b})"></span>${name}</label>`).join('');
function applyEsriClasses() {
    const boxes = [...document.querySelectorAll('.esri-class')];
    const on = boxes.filter((b) => b.checked);
    const all = document.getElementById('esri-all');
    all.checked = on.length === boxes.length;
    all.indeterminate = on.length > 0 && on.length < boxes.length;
    esriKeepRgb = on.map((b) => ESRI_CLASSES[Number(b.dataset.i)][1]);
    const source = esriLandCoverLayer.getSource();
    source.setTileLoadFunction(on.length === boxes.length ? esriDefaultTileLoader : esriFilterTileLoader);
    source.refresh();
}
document.querySelectorAll('.esri-class').forEach((b) => b.addEventListener('change', applyEsriClasses));
document.getElementById('esri-all').addEventListener('change', (event) => {
    document.querySelectorAll('.esri-class').forEach((b) => { b.checked = event.target.checked; });
    applyEsriClasses();
});
document.getElementById('farms-opacity').addEventListener('input', (event) => {
    farmLayer.setOpacity(event.target.value / 100);
    document.getElementById('farms-opacity-value').textContent = event.target.value;
});
document.getElementById('nlcd-opacity').addEventListener('input', (event) => {
    nlcdLayer.setOpacity(event.target.value / 100);
    esriLandCoverLayer.setOpacity(event.target.value / 100);
    document.getElementById('nlcd-opacity-value').textContent = event.target.value;
});
document.getElementById('nlcd-toggle').addEventListener('change', syncLandCoverLayers);
document.getElementById('cube-opacity').addEventListener('input', (event) => {
    cubeExtentLayer.setOpacity(event.target.value / 100);
    document.getElementById('cube-opacity-value').textContent = event.target.value;
});
document.getElementById('grid-opacity').addEventListener('input', (event) => {
    for (const l of [gridLayer, forestCellLayer, reforestLayer]) l.setOpacity(event.target.value / 100);
    document.getElementById('grid-opacity-value').textContent = event.target.value;
});


// ---- Farm boundaries (FlatGeobuf, behind login) ------------------------------
// The farm boundaries file is in a private bucket, so it is
// read through the fgb_proxy cloud function (Firebase ID token + HTTP range
// requests), same as openlayers/vector_tiles. Only the features in the current
// map extent are fetched (FlatGeobuf's spatial index).
const FGB_PROXY_URL = 'https://europe-west6-restor-gis.cloudfunctions.net/fgb_proxy';
const FARMS_FGB_SOURCE = 'star_of_the_west_fields';
const farmGeoJson = new GeoJSON();
const farmSource = new VectorSource({ strategy: bboxStrategy });
// Fields can arrive twice (a panned view overlapping an earlier one, or the whole-file load
// the yield chart does), so each is kept once, keyed by FIELD_ID (or its first vertex).
const farmKeys = new Set();
function farmKey(feature) {
    const id = feature.get('FIELD_ID');
    if (id !== undefined && id !== null && id !== '') return `id:${id}`;
    const g = feature.getGeometry();
    return `xy:${g.getExtent().join(',')}`;
}
// Real farm names, IDs and contact details are never shown: they are replaced or dropped here, as each farm is read and before
// anything else can see it. The invented name and ID are the same every time for a given farm.
const FARM_WORD_A = ['Maple', 'Cedar', 'Willow', 'Birch', 'Aspen', 'Clover', 'Prairie', 'Meadow', 'Harvest', 'Sunrise', 'Hawthorn', 'Juniper', 'Linden', 'Oakmont', 'Redwing', 'Stonebrook'];
const FARM_WORD_B = ['Ridge', 'Hollow', 'Creek', 'Field', 'Crossing', 'Hill', 'Bend', 'Acres', 'Vale', 'Grove', 'Run', 'Point', 'Terrace', 'Fork', 'Green', 'Lane'];
const PRIVATE_COLUMNS = /name|email|phone|owner|farmer|grower|operator|producer|client|contact|address|note|comment|^src_/i;
function anonymiseFarm(feature, key) {
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
    h >>>= 0;
    for (const k of feature.getKeys()) if (k !== feature.getGeometryName() && PRIVATE_COLUMNS.test(k)) feature.unset(k, true);
    feature.set('FARM_NAME', `${FARM_WORD_A[h % 16]} ${FARM_WORD_B[(h >>> 4) % 16]} Farms`, true);
    feature.set('FIELD_ID', `PG-${100000 + (h % 900000)}`, true);
    return feature;
}
// Adds a farm to `out` unless it has been read before (judged on its real ID, which is then replaced).
function keepFarm(feature, out) {
    const key = farmKey(feature);
    if (farmKeys.has(key)) return;
    farmKeys.add(key);
    out.push(anonymiseFarm(feature, key.replace(/^id:/, ''))); // the name and ID are derived from the real ID alone
}
let allFarmsPromise = null;
// Reads every field inside the NDVI data cube's footprint, so the yield chart covers all
// farms rather than just those in the views visited so far.
// Zoom to extent: a map button, left of the zoom buttons, that fits the view to every farm.
{
    const el = document.createElement('div');
    el.className = 'ol-control ol-zoom-farms';
    el.innerHTML = '<button type="button" title="Zoom to all farms" aria-label="Zoom to all farms"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg></button>';
    el.querySelector('button').addEventListener('click', async () => {
        if (!current_user) { showDataNotice('Sign in to see the farms.'); return; }
        try {
            await loadEveryFarm();
            // A few farms sit far from the main group; fitting to them would zoom out far beyond where the farms are, so
            // the fit ignores any farm more than 5 interquartile ranges from the median centre.
            const feats = farmSource.getFeatures().filter((f) => f.getGeometry());
            if (!feats.length) return;
            const centres = feats.map((f) => getCenter(f.getGeometry().getExtent()));
            const spread = (k) => {
                const v = centres.map((c) => c[k]).sort((x, y) => x - y);
                const at = (p) => v[Math.floor(p * (v.length - 1))];
                const iqr = Math.max(at(0.75) - at(0.25), 0.05);
                return [at(0.5) - 5 * iqr, at(0.5) + 5 * iqr];
            };
            const [x0, x1] = spread(0), [y0, y1] = spread(1);
            const ext = [Infinity, Infinity, -Infinity, -Infinity];
            feats.forEach((f, i) => {
                const [cx, cy] = centres[i];
                if (cx < x0 || cx > x1 || cy < y0 || cy > y1) return;
                const e = f.getGeometry().getExtent();
                ext[0] = Math.min(ext[0], e[0]); ext[1] = Math.min(ext[1], e[1]); ext[2] = Math.max(ext[2], e[2]); ext[3] = Math.max(ext[3], e[3]);
            });
            if (!isFinite(ext[0])) return;
            map.getView().fit(ext, { padding: [60, 60, 60, 60], duration: 600 });
        } catch (e) { console.error('Zoom to farms failed:', e); showDataNotice('Could not load the farms to zoom to them.'); }
    });
    map.addControl(new Control({ element: el }));
}
let totalFarmsInFile = null; // feature count from the FlatGeobuf header (whole file)
function loadAllFarms() {
    if (!allFarmsPromise) {
        allFarmsPromise = (async () => {
            if (!current_user) throw new Error('Sign in to load all farms');
            // Query box = the NDVI data cube's own footprint (in lon/lat).
            const ndviData = await loadNdviData();
            const [minX, minY, maxX, maxY] = cubeBoundsLonLat(ndviData);
            const headers = { Authorization: `Bearer ${await current_user.getIdToken()}` };
            const features = [];
            for await (const f of fgbDeserialize(`${FGB_PROXY_URL}?source=${FARMS_FGB_SOURCE}`, { minX, minY, maxX, maxY }, (h) => { if (h && h.featuresCount) totalFarmsInFile = h.featuresCount; }, false, headers)) {
                const feature = farmGeoJson.readFeature(f, { featureProjection: 'EPSG:4326', dataProjection: 'EPSG:4326' });
                keepFarm(feature, features);
            }
            farmSource.addFeatures(features);
        })().catch((e) => { allFarmsPromise = null; throw e; });
    }
    return allFarmsPromise;
}
// Reads every field in the file, wherever it is (the agent counts all the sites that supply the mill, not just
// those inside the NDVI cube's footprint). Fields outside the cube simply get no yield.
let everyFarmPromise = null;
function loadEveryFarm() {
    if (!everyFarmPromise) {
        everyFarmPromise = (async () => {
            if (!current_user) throw new Error('Sign in to load the farms');
            const headers = { Authorization: `Bearer ${await current_user.getIdToken()}` };
            const features = [];
            for await (const f of fgbDeserialize(`${FGB_PROXY_URL}?source=${FARMS_FGB_SOURCE}`, { minX: -180, minY: -90, maxX: 180, maxY: 90 }, (h) => { if (h && h.featuresCount) totalFarmsInFile = h.featuresCount; }, false, headers)) {
                const feature = farmGeoJson.readFeature(f, { featureProjection: 'EPSG:4326', dataProjection: 'EPSG:4326' });
                keepFarm(feature, features);
            }
            farmSource.addFeatures(features);
        })().catch((e) => { everyFarmPromise = null; throw e; });
    }
    return everyFarmPromise;
}
// Bounding box of the data cube as [minLon, minLat, maxLon, maxLat].
function cubeBoundsLonLat(ndviData) {
    const [x0, y0, x1, y1] = getRasterGeometry(ndviData.x, ndviData.y, ndviData.crs).extent;
    if (ndviData.crs === 'EPSG:4326') return [x0, y0, x1, y1];
    if (!ensureProjectionRegistered(ndviData.crs)) throw new Error(`Unsupported CRS for this datacube: ${ndviData.crs}`);
    const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => proj4(ndviData.crs, 'EPSG:4326', p));
    return [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
}
// The NDVI data cube's footprint as a polygon (its four corners, reprojected), toggled from the layers box.
const cubeExtentSource = new VectorSource();
const cubeExtentLayer = new VectorLayer({
    visible: false,
    source: cubeExtentSource,
    zIndex: OVERLAY_Z_INDEX + 2,
    style: new Style({ stroke: new Stroke({ color: '#1565c0', width: 2, lineDash: [8, 6] }), fill: new Fill({ color: 'rgba(21, 101, 192, 0.04)' }) }),
});
map.addLayer(cubeExtentLayer);
document.getElementById('cube-extent-toggle').addEventListener('change', async (event) => {
    const on = event.target.checked;
    cubeExtentLayer.setVisible(on);
    if (!on || cubeExtentSource.getFeatures().length) return;
    try {
        const d = await loadNdviData();
        const [x0, y0, x1, y1] = getRasterGeometry(d.x, d.y, d.crs).extent;
        let ring = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        if (d.crs !== 'EPSG:4326') {
            if (!ensureProjectionRegistered(d.crs)) throw new Error(`Unsupported CRS: ${d.crs}`);
            ring = ring.map((q) => proj4(d.crs, 'EPSG:4326', q));
        }
        cubeExtentSource.addFeature(new Feature(new Polygon([[...ring, ring[0]]])));
    } catch (e) {
        console.error('Cube extent failed:', e);
        event.target.checked = false;
        cubeExtentLayer.setVisible(false);
        showDataNotice('Could not load the NDVI data cube extent.');
    }
});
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
            const feature = farmGeoJson.readFeature(f, { featureProjection: projection, dataProjection: 'EPSG:4326' });
            keepFarm(feature, features);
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
    visible: true, // shown by default (the checkbox in the Layers panel starts ticked)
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
// The three measures the satellite yield assessment offers as the proxy for yield. All are worked out for every field at
// once (see yieldStats); the picker in the assessment's panel chooses which one the app uses.
const YIELD_METRIC_DEFS = [
    { key: 'peak', label: 'Peak NDVI', chip: 'peak NDVI', how: 'the peak NDVI of each farm, the highest value across its cloud-free satellite scenes', tip: 'The highest NDVI on the chart across all years, and the year it occurs' },
    { key: 'avgpeak', label: 'Avg annual peak', chip: 'average annual peak', how: 'the average annual peak NDVI of each farm, the highest value in each year\u2019s cloud-free scenes, averaged over the years', tip: 'Each year’s highest NDVI, averaged over the years' },
    { key: 'area', label: 'Avg annual area', chip: 'average annual area', how: 'the average annual area under the NDVI curve of each farm: the area between the curve and straight lines joining the seasonal minima, each season counted in its harvest year, averaged over the years', tip: 'The area under each growing season, counted in its harvest year (even if it began the year before), averaged over the years' },
    { key: 'season', label: 'Growing-season area', chip: 'growing-season area', how: 'the area under each farm\u2019s NDVI curve inside its crop\u2019s growing season only, averaged over the years', tip: 'NDVI area inside the crop\u2019s growing season only (wheat 1 April to 15 July, maize and beans June to September), averaged over the years' },
];
let yieldMetricKey = 'area'; // average annual area
// The growing-season metric is shown on the charts as a productivity index (100 = the average farm), in proportion to
// the metric, so that the scaling does not decide where a production peak falls.
const isSeasonMetric = () => yieldMetricKey === 'season';
const isIndexMetric = () => yieldSourceMode === 'satellite' && isSeasonMetric();
const metricUnit = () => (yieldMetricKey === 'area' || yieldMetricKey === 'season' ? 'NDVI-days' : '');
const metricText = (v) => (metricUnit() ? String(Math.round(v)) : v.toFixed(3));
const yieldMetricDef = () => YIELD_METRIC_DEFS.find((m) => m.key === yieldMetricKey) || YIELD_METRIC_DEFS[0];
const DAY_MS = 86400000;
// Area under the NDVI curve, above straight lines joining the seasonal minima, in NDVI-days. It is measured on the whole
// series at once, not year by year, so a season that starts in one year and ends in the next (winter wheat) stays whole.
// pts = [[days, ndvi], ...] in time order.
function seasonGeom(pts) {
    const n = pts.length;
    if (n < 3) return null;
    // The seasonal minima: local minima of the series (the first and last points count if lower than their one neighbour) that
    // stand out, i.e. the curve climbs at least 15% of the series' range on each side (so wobbles near the peak don't count).
    let lo = Infinity, hi = -Infinity;
    for (const p of pts) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; }
    const need = 0.15 * (hi - lo);
    const mins = [];
    for (let i = 0; i < n; i++) {
        if (!((i === 0 || pts[i][1] < pts[i - 1][1]) && (i === n - 1 || pts[i][1] <= pts[i + 1][1]))) continue;
        // How high the curve climbs on each side before dropping below this point; a side with nothing lower out to the end of
        // the year is open (the low point of the season), so a flat winter stretch still counts.
        let left = -Infinity, right = -Infinity, j = i - 1, k = i + 1;
        for (; j >= 0 && pts[j][1] >= pts[i][1]; j--) left = Math.max(left, pts[j][1]);
        for (; k < n && pts[k][1] >= pts[i][1]; k++) right = Math.max(right, pts[k][1]);
        if (j < 0) left = Infinity;
        if (k >= n) right = Infinity;
        if (Math.min(left, right) - pts[i][1] >= need) mins.push(i);
    }
    if (mins.length < 2) return null;
    // Straight lines join consecutive minima; the area is what lies above them, one region per pair of minima. Between two
    // minima the line follows the lowest points (their lower convex hull), so it never rises above the curve in between.
    const segs = [];
    let area = 0;
    for (let k = 0; k + 1 < mins.length; k++) {
        const ia = mins[k], ib = mins[k + 1];
        const hull = [];
        for (let i = ia; i <= ib; i++) {
            while (hull.length >= 2) {
                const p = pts[hull[hull.length - 2]], q = pts[hull[hull.length - 1]], r = pts[i];
                if ((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]) <= 0) hull.pop(); else break;
            }
            hull.push(i);
        }
        const base = (t) => {
            for (let h = 0; h + 1 < hull.length; h++) {
                const [t0, v0] = pts[hull[h]], [t1, v1] = pts[hull[h + 1]];
                if (t <= t1 || h + 2 === hull.length) return t1 > t0 ? v0 + ((v1 - v0) / (t1 - t0)) * (t - t0) : Math.min(v0, v1);
            }
            return pts[ia][1];
        };
        let a2 = 0;
        for (let i = ia + 1; i <= ib; i++) {
            const h0 = Math.max(0, pts[i - 1][1] - base(pts[i - 1][0])), h1 = Math.max(0, pts[i][1] - base(pts[i][0]));
            a2 += ((h0 + h1) / 2) * (pts[i][0] - pts[i - 1][0]);
        }
        segs.push({ ia, ib, hull, area: a2, base: pts.slice(ia, ib + 1).map((p) => base(p[0])) });
        area += a2;
    }
    return { area, mins, segs };
}
// The harvest year of a date: its calendar year, except that October to December belong to the next year's harvest (an
// autumn-sown crop greening up).
function harvestYear(days) { const d = new Date(days * DAY_MS); return d.getUTCFullYear() + (d.getUTCMonth() >= 9 ? 1 : 0); }
// Each season (one minimum to the next) counts, whole, towards the harvest year of the date it stands highest above its
// baseline. A harvest year beyond the last year of the record is left out. Returns Map(year -> { area, segs }) or null.
function harvestSeasons(pts) {
    const g = seasonGeom(pts);
    if (!g) return null;
    const lastYear = new Date(pts[pts.length - 1][0] * DAY_MS).getUTCFullYear();
    const years = new globalThis.Map();
    for (const sg of g.segs) {
        let peak = sg.ia;
        for (let i = sg.ia; i <= sg.ib; i++) if (pts[i][1] - sg.base[i - sg.ia] > pts[peak][1] - sg.base[peak - sg.ia]) peak = i;
        const y = harvestYear(pts[peak][0]);
        if (y > lastYear) continue;
        const e = years.get(y) || { area: 0, segs: [] };
        e.area += sg.area; e.segs.push(sg);
        years.set(y, e);
    }
    return years.size ? years : null;
}
// The average annual area: the mean of the harvest years.
function seasonArea(pts) {
    const years = harvestSeasons(pts);
    return years ? [...years.values()].reduce((a, e) => a + e.area, 0) / years.size : null;
}
// Growing season of each crop as [month from 0, day] pairs. Starting values, not yet checked against Michigan crop calendars.
// Beans are given the soybean window. Other crops have no window, so no value in the growing-season metrics.
function cropWindow(crop) {
    if (/wheat/i.test(crop)) return [[3, 1], [6, 15]];
    if (/corn|maize|bean|soy/i.test(crop)) return [[5, 1], [8, 30]];
    return null;
}
// Area under a curve inside the window of each year, in index-days, averaged over the years. pts = [[days, value], ...] in
// time order. A year counts only with at least 3 clear scenes in the window, the first and last within 30 days of its ends.
function windowArea(pts, win) {
    if (!win || !pts.length) return null;
    const years = new Set(pts.map((p) => new Date(p[0] * DAY_MS).getUTCFullYear()));
    let sum = 0, n = 0;
    for (const y of years) {
        const [start, end] = win.map(([m, d]) => Date.UTC(y, m, d) / DAY_MS);
        const inside = pts.filter((p) => p[0] >= start && p[0] <= end);
        if (inside.length < 3 || inside[0][0] - start > 30 || end - inside[inside.length - 1][0] > 30) continue;
        // the value on the window's edge: between the scenes either side of it (held flat if there is none outside)
        const edge = (t, near) => {
            const out = t === start ? pts[pts.indexOf(near) - 1] : pts[pts.indexOf(near) + 1];
            return out && out[0] !== near[0] ? [t, out[1] + ((near[1] - out[1]) * (t - out[0])) / (near[0] - out[0])] : [t, near[1]];
        };
        const line = [edge(start, inside[0]), ...inside, edge(end, inside[inside.length - 1])];
        for (let i = 1; i < line.length; i++) sum += ((line[i - 1][1] + line[i][1]) / 2) * (line[i][0] - line[i - 1][0]);
        n++;
    }
    return n ? { value: sum / n, n } : null;
}
// All the metrics for one series: obs = [{ t: ms, v: NDVI }] in time order, and the farm's crop.
function yieldStats(obs, crop) {
    const byYear = {};
    for (const o of obs) {
        if (!Number.isFinite(o.v)) continue;
        const y = new Date(o.t).getUTCFullYear();
        (byYear[y] ||= []).push([o.t / DAY_MS, o.v]);
    }
    let peak = null, peakYear = null, sumPeak = 0, nPeak = 0;
    for (const [ys, pts] of Object.entries(byYear)) {
        const y = Number(ys);
        let p = -Infinity;
        for (const q of pts) if (q[1] > p) p = q[1];
        if (peak === null || p > peak) { peak = p; peakYear = y; }
        sumPeak += p; nPeak++;
    }
    if (peak === null) return null;
    const all = obs.filter((o) => Number.isFinite(o.v)).map((o) => [o.t / DAY_MS, o.v]);
    const seasons = harvestSeasons(all);
    const win = cropWindow(crop);
    return { peak, peakYear, avgPeak: sumPeak / nPeak, nYears: nPeak, area: seasonArea(all), nAreaYears: seasons ? seasons.size : 0,
        season: windowArea(all, win) };
}
// Puts the chosen metric's value on a field (yieldValue, with a short note beside it: the year, the number of years or the unit).
function applyYieldMetric(f) {
    const st = f.get('yieldStats');
    if (st === undefined) return; // not computed yet
    let v = null, note = '';
    if (st) {
        if (yieldMetricKey === 'peak') { v = st.peak; note = String(st.peakYear); }
        else if (yieldMetricKey === 'avgpeak') { v = st.avgPeak; note = `${st.nYears} yr${st.nYears === 1 ? '' : 's'}`; }
        else if (yieldMetricKey === 'area') { v = st.area; note = 'NDVI-days'; }
        else { const w = st[yieldMetricKey]; if (w) { v = w.value; note = `${metricUnit()} \u00b7 ${w.n} yr${w.n === 1 ? '' : 's'}`; } }
    }
    f.set('yieldValue', Number.isFinite(v) ? v : null);
    f.set('yieldYear', note);
}
// ---- Measured yield (a column of the farm file) ----------------------------------------------------------------
// Instead of the satellite proxy, the yield of each farm can come from a column of the FlatGeobuf file. Every value is put
// on one scale, metric tonnes per hectare, whatever unit the file uses (see unitToTonnesPerHa).
let yieldSourceMode = 'satellite'; // 'satellite' | 'measured'
let measuredField = null;
const ACRES_PER_HA = 2.47105381;
const LB_KG = 0.45359237;
// Kilograms in a US bushel of each crop (the standard test weights); 60 lb is the default.
const BUSHEL_KG = { wheat: 60 * LB_KG, soybeans: 60 * LB_KG, corn: 56 * LB_KG, barley: 48 * LB_KG, oats: 32 * LB_KG, rye: 56 * LB_KG };
function bushelKg(crop) {
    const c = String(crop || '').toLowerCase();
    const k = Object.keys(BUSHEL_KG).find((name) => c.includes(name));
    return k ? BUSHEL_KG[k] : 60 * LB_KG;
}
// value in `unit` (such as "bu/acre", "cwt/acre", "kg/ha", "t/ha") to metric tonnes per hectare; null if the unit is not understood.
function unitToTonnesPerHa(value, unit, crop) {
    const m = String(unit || '').toLowerCase().replace(/\s+/g, '').match(/^(bu|bushels?|cwt|lbs?|pounds?|kg|kilograms?|t|mt|tonnes?|tons?)(?:\/|per)(ac|acres?|ha|hectares?)$/);
    if (!m) return null;
    const kgPerUnit = /^bu|^bushel/.test(m[1]) ? bushelKg(crop) : m[1] === 'cwt' ? 100 * LB_KG : /^lb|^pound/.test(m[1]) ? LB_KG
        : m[1] === 'kg' || /^kilogram/.test(m[1]) ? 1 : /^ton$|^tons$/.test(m[1]) ? 907.18474 : 1000; // US short ton, otherwise metric tonne
    const perAcre = /^ac/.test(m[2]);
    return value * kgPerUnit * (perAcre ? ACRES_PER_HA : 1) / 1000;
}
// Columns of the loaded farms that could hold a yield: numeric, with a name that says so (otherwise any numeric column that is not an obvious ID, area or coordinate).
// Properties the app puts on a farm itself (not columns of the file).
const APP_FEATURE_PROPS = new Set(['yieldValue', 'yieldStats', 'yieldOutside', 'yieldYear', 'centerPoint', 'nePoint']);
function measuredYieldCandidates() {
    const cols = {};
    for (const f of filteredFarms()) { // only the farms of the chosen crop
        for (const [k, v] of Object.entries(f.getProperties())) {
            if (k === 'geometry' || APP_FEATURE_PROPS.has(k) || v === null || v === undefined || v === '' || typeof v === 'object') continue;
            const c = cols[k] ||= { name: k, n: 0, numeric: true };
            if (!Number.isFinite(Number(v))) c.numeric = false; else c.n++;
        }
    }
    const numeric = Object.values(cols).filter((c) => c.numeric && c.n > 0);
    const named = numeric.filter((c) => /yield|yld|harvest|prod/i.test(c.name) && !/unit|basis|source|check|asof|date|year|flag/i.test(c.name));
    if (named.length) return named;
    return numeric.filter((c) => !/^(lat|lon|acres|csb_acres|dist_m|field_num|field_id|id|objectid)$/i.test(c.name) && !/lat|lon|acre|area|dist|_id$|^yieldyear/i.test(c.name));
}
// The unit a column is in: from a companion column (YIELD -> YIELD_UNIT) or from the column's own name; null if neither says.
function measuredUnitOf(f, col) {
    const u = f.get(col + '_UNIT') ?? f.get(col + '_UNITS') ?? f.get(col.toLowerCase() + '_unit');
    if (u) return String(u);
    const n = col.toLowerCase();
    if (/(^|_)t_?ha|tonnes?_?ha|mt_?ha/.test(n)) return 't/ha';
    if (/kg_?ha/.test(n)) return 'kg/ha';
    if (/bu_?ac/.test(n)) return 'bu/acre';
    if (/cwt/.test(n)) return 'cwt/acre';
    if (/lb_?ac/.test(n)) return 'lb/acre';
    return null;
}
// One field's measured yield in t/ha (null if it has none or the unit is not understood). Unit-less columns are taken as t/ha.
function measuredTonnes(f) {
    if (!measuredField) return null;
    const raw = f.get(measuredField);
    if (raw === null || raw === undefined || raw === '') return null;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0) return null;
    const unit = measuredUnitOf(f, measuredField);
    return unit ? unitToTonnesPerHa(v, unit, f.get('CROP')) : v;
}
function applyMeasuredYield(f) {
    const t = measuredTonnes(f);
    f.set('yieldStats', null);
    f.set('yieldOutside', false);
    f.set('yieldValue', t);
    f.set('yieldYear', 't/ha');
}
function applyMeasuredYieldAll() { for (const f of farmSource.getFeatures()) applyMeasuredYield(f); }
// Plain-language summary of what was converted, for the agent.
function measuredSummary() {
    const byUnit = {};
    let n = 0, sum = 0, lo = Infinity, hi = -Infinity;
    for (const f of filteredFarms()) { // only the farms of the chosen crop
        const t = measuredTonnes(f);
        if (t === null) continue;
        const u = measuredUnitOf(f, measuredField) || 't/ha';
        byUnit[u] = (byUnit[u] || 0) + 1;
        n++; sum += t; lo = Math.min(lo, t); hi = Math.max(hi, t);
    }
    return { n, byUnit, mean: n ? sum / n : 0, lo, hi };
}
// Switch between the satellite proxy and a measured column for every loaded field.
function setYieldSource(mode, field) {
    yieldSourceMode = mode;
    measuredField = mode === 'measured' ? field : null;
    if (mode === 'measured') {
        applyMeasuredYieldAll();
        prefetchForestCover(); // farms that now have a yield need their forest cover: read it in the background
    } else {
        for (const f of farmSource.getFeatures()) { f.set('yieldValue', undefined); f.set('yieldStats', undefined); }
        if (lastNdviData) computeYieldForLoadedFields(selectedFarmFeature).catch((e) => console.error('Yield computation failed:', e));
    }
    updateYieldDomain();
    farmLayer.changed();
    updateYieldReadout(selectedFarmFeature);
    ycRedrawIfOpen();
    refreshToolCards();
}
const YIELD_RAMP = ['#d73027', '#fc8d59', '#fee08b', '#d9ef8b', '#91cf60', '#1a9850'];
// Colour stretch: from the lowest peak NDVI among the loaded fields to just above the
// highest, recomputed as fields are computed (see updateYieldDomain).
const YIELD_DOMAIN = [0.6, 0.95];
const yieldState = { on: false, cubeReady: false };
const yieldScale = { lo: 0, hi: 1, mean: 1 }; // lowest and highest value of the chosen metric among the fields (to scale the area metric to t/ha)

const farmBaseStyle = new Style({
    stroke: new Stroke({ color: '#ff9800', width: 2 }),
    fill: new Fill({ color: 'rgba(255, 152, 0, 0.08)' }),
});
// The page opens on a Restor-site-style landing screen where the farm outlines are drawn in the Restor site boundary yellow.
const demoState = { landing: false };
const MILL_NAME = 'Prairie Gold'; // an invented mill name
const farmLandingStyle = new Style({
    stroke: new Stroke({ color: '#fade7a', width: 2 }), // the pale yellow of site boundaries on restor.eco
    fill: new Fill({ color: 'rgba(250, 222, 122, 0.12)' }),
});
const farmSelectedNoFill = new Style({ stroke: new Stroke({ color: '#ffffff', width: 2 }) });
const farmSelectedThin = new Style({ stroke: new Stroke({ color: '#ffffff', width: 1 }) });
const yieldStyleCache = {};
function updateYieldDomain() {
    let lo = Infinity, hi = -Infinity, sum = 0, n = 0;
    for (const f of farmSource.getFeatures()) {
        if (!farmMatchesCrop(f)) continue;
        const v = f.get('yieldValue');
        if (typeof v !== 'number') continue;
        sum += v; n++;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
    }
    if (n) yieldScale.mean = sum / n;
    if (!(hi > lo)) return;
    yieldScale.lo = lo; yieldScale.hi = hi;
    YIELD_DOMAIN[0] = lo;
    YIELD_DOMAIN[1] = hi + 0.03 * (hi - lo); // a little headroom so the top field isn't off the scale
}
function yieldColorIndex(v) {
    const [d0, d1] = YIELD_DOMAIN;
    const f = (v - d0) / (d1 - d0);
    return Math.max(0, Math.min(YIELD_RAMP.length - 1, Math.floor(f * YIELD_RAMP.length)));
}
// Crop filter (left panel): '' = all crops, otherwise the main crop type (CROP without a trailing
// "(Organic)" / "(Conventional)" subtype).
let farmCropFilter = '';
function farmMainCrop(f) { return String(f.get('CROP') || '').replace(/\s*\(.*\)\s*$/, '').trim(); }
function farmMatchesCrop(f) { return !farmCropFilter || farmMainCrop(f) === farmCropFilter; }
function filteredFarms() { return farmSource.getFeatures().filter(farmMatchesCrop); }

function farmFieldStyle(feature) {
    if (demoState.landing) return farmLandingStyle;
    if (!farmMatchesCrop(feature)) return null;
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
function computeFieldYield(ndviData, geometry, crop) {
    if (!ensureProjectionRegistered(ndviData.crs)) return null;
    const polygon = geometry.clone();
    if (ndviData.crs !== 'EPSG:4326') polygon.transform('EPSG:4326', ndviData.crs);
    const observations = computeObservations(ndviData, polygon);
    // outside = no cube pixel centres under the farm; otherwise pixels exist but every scene was cloudy / masked.
    if (observations.length === 0) return { stats: null, outside: computeObservations.lastPixels === 0 };
    return { stats: yieldStats(observations.map((o) => ({ t: o.date.getTime(), v: o.ndvi })), crop) };
}

const HA_PER_ACRE = 0.40468564224;
// Field area in hectares from the file's ACRES attribute (no geometry maths needed).
function fieldAreaHa(feature) {
    const acres = Number(feature.get('ACRES'));
    return Number.isFinite(acres) && acres > 0 ? acres * HA_PER_ACRE : null;
}

function storeFieldYield(feature, result) {
    feature.set('yieldStats', result ? result.stats : null);
    feature.set('yieldOutside', !!(result && result.outside));
    applyYieldMetric(feature);
}

// Site details (farm name as the panel title, then crop, area and yield proxy) live at
// the top of the NDVI timeseries panel.
function updateYieldReadout(feature) {
    const titleEl = document.getElementById('ndvi-panel-title');
    const infoEl = document.getElementById('ndvi-site-info');
    // A grid cell owns the header while it is open: clearing a farm selection must not wipe the cell statistics.
    if (!feature && document.getElementById('ndvi-panel').classList.contains('cell-mode')) return;
    if (!feature) { titleEl.textContent = 'NDVI timeseries'; infoEl.innerHTML = ''; return; }
    const fieldId = feature.get('FIELD_ID');
    titleEl.innerHTML = escapeHtml(String(feature.get('FARM_NAME') || 'Field'))
        + (fieldId ? `<span class="panel-title-id" title="Farm ID">${escapeHtml(String(fieldId))}</span>` : '')
        + (fieldAreaHa(feature) !== null ? `<span class="panel-title-ha" title="Site area"><b>${fmtHa(fieldAreaHa(feature))}</b> ha</span>` : '');
    const items = [];
    const item = (label, valueHtml, { tip, cls = '' } = {}) =>
        `<div class="info-item"${tip ? ` title="${tip}"` : ''}><span class="info-label">${label}</span><span class="info-value ${cls}">${valueHtml}</span></div>`;
    const crop = feature.get('CROP');
    items.push(item('Crop', crop ? `<b>${escapeHtml(String(crop))}</b>` : '\u2013', { cls: 'crop', tip: crop ? escapeHtml(String(crop)) : '' }));
    const v = feature.get('yieldValue');
    if (yieldSourceMode === 'measured') {
        // The value as the grower reported it (with its unit and wet or dry basis); the metric tonnes per hectare used by the app is in the tooltip.
        const raw = feature.get(measuredField), unit = measuredUnitOf(feature, measuredField), basis = feature.get(measuredField + '_BASIS');
        const has = raw !== null && raw !== undefined && raw !== '';
        const body = typeof v === 'number' && has
            ? `<span class="ndvi-chip" style="background:${YIELD_RAMP[yieldColorIndex(v)]}"></span><b>${escapeHtml(String(raw))}</b><span class="info-year">${escapeHtml((unit || 't/ha') + (basis ? ' (' + String(basis).toLowerCase() + ')' : ''))}</span>`
            : '<span class="info-year">None reported</span>';
        const tip = typeof v === 'number' ? `${v.toFixed(2)} t/ha (metric tonnes per hectare, as used in the optimizer)` : 'No measured yield for this field';
        items.push(`<div class="info-item" title="${escapeHtml(tip)}"><span class="info-label">Measured yield</span><span class="info-value">${body}</span></div>`);
        infoEl.innerHTML = items.join('');
        return;
    }
    const def = yieldMetricDef();
    // The label is the metric's name and doubles as the picker for which metric stands in for yield.
    const yItem = (valueHtml) => `<div class="info-item"><span class="info-label yp-item"><span class="yp-tip"><b>Yield proxy</b>${escapeHtml(def.tip)}.</span><button type="button" class="yp-pick" aria-haspopup="menu">${def.label} &#9662;</button></span><span class="info-value">${valueHtml}</span></div>`;
    if (v === undefined) {
        items.push(yItem('Computing\u2026'));
    } else if (v === null) {
        items.push(yItem(feature.get('yieldOutside') ? 'Outside data cube' : 'No clear scenes'));
    } else {
        const chip = `<span class="ndvi-chip" style="background:${YIELD_RAMP[yieldColorIndex(v)]}"></span>`;
        items.push(yItem(`${chip}<b>${metricText(v)}</b><span class="info-year">${escapeHtml(String(feature.get('yieldYear') || ''))}</span>`));
    }
    infoEl.innerHTML = items.join('');
}

// Choosing the metric: recolours the yield layer, refreshes the readout and the charts, and tells the agent.
function setYieldMetric(key) {
    if (key === yieldMetricKey || !YIELD_METRIC_DEFS.some((m) => m.key === key)) return;
    yieldMetricKey = key;
    for (const f of farmSource.getFeatures()) applyYieldMetric(f);
    updateYieldDomain();
    farmLayer.changed();
    updateYieldReadout(selectedFarmFeature);
    if (currentAnalysis && document.getElementById('ndvi-chart')) applyRestingHighlight();
    ycRedrawIfOpen();
    refreshToolCards();
}
const ypMenu = document.createElement('div');
ypMenu.id = 'yp-menu';
ypMenu.hidden = true;
document.body.appendChild(ypMenu);
document.getElementById('ndvi-site-info').addEventListener('click', (e) => {
    const b = e.target.closest('.yp-pick');
    if (!b) return;
    if (!ypMenu.hidden) { ypMenu.hidden = true; return; }
    ypMenu.innerHTML = YIELD_METRIC_DEFS.map((m) => `<button type="button" data-k="${m.key}" class="${m.key === yieldMetricKey ? 'on' : ''}" title="${escapeHtml(m.tip)}">${m.label}</button>`).join('');
    const r = b.getBoundingClientRect();
    ypMenu.hidden = false;
    ypMenu.style.top = `${r.bottom + 4}px`;
    ypMenu.style.left = `${Math.max(8, r.left)}px`;
});
ypMenu.addEventListener('click', (e) => { const m = e.target.closest('button'); if (m) { ypMenu.hidden = true; setYieldMetric(m.dataset.k); } });
document.addEventListener('pointerdown', (e) => { if (!ypMenu.hidden && !ypMenu.contains(e.target) && !e.target.closest('.yp-pick')) ypMenu.hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') ypMenu.hidden = true; });

let yieldQueueRunning = false;
function setYieldNote(text) {
    const el = document.getElementById('yield-note');
    el.textContent = text || '';
    el.hidden = !text;
}

async function computeYieldForLoadedFields(selectedFeature) {
    if (yieldSourceMode === 'measured') { // nothing to compute: the values come from the file
        applyMeasuredYieldAll();
        updateYieldDomain();
        updateYieldReadout(selectedFeature);
        farmLayer.changed();
        return;
    }
    if (!yieldState.cubeReady && yieldState.on) setYieldNote('Loading NDVI data\u2026');
    const ndviData = await loadNdviData();
    yieldState.cubeReady = true;
    if (selectedFeature && selectedFeature.get('yieldValue') === undefined) {
        storeFieldYield(selectedFeature, computeFieldYield(ndviData, selectedFeature.getGeometry(), farmMainCrop(selectedFeature)));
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
                storeFieldYield(f, computeFieldYield(ndviData, f.getGeometry(), farmMainCrop(f)));
            }
            updateYieldDomain();
            farmLayer.changed();
            if (yieldState.on) setYieldNote(`Calculating\u2026 ${farmSource.getFeatures().filter((f) => f.get('yieldValue') !== undefined).length} of ${farmSource.getFeatures().length} farms`);
            await new Promise((r) => setTimeout(r, 0)); // let the UI breathe between batches
        }
    } finally {
        yieldQueueRunning = false;
        setYieldNote('');
        if (selectedFarmFeature) updateYieldReadout(selectedFarmFeature); // chip colour follows the final stretch
    }
}
// Fields that load after the cube is ready (panning to new areas) get computed too.
farmSource.on('addfeature', (e) => { if (yieldSourceMode === 'measured') { applyMeasuredYield(e.feature); updateYieldDomain(); farmLayer.changed(); return; } if (yieldState.cubeReady || yieldState.on) computeYieldForLoadedFields(null).catch((e) => console.error('Yield computation failed:', e)); });

function syncYieldControls() {
    const farmsOn = document.getElementById('farms-toggle').checked;
    document.getElementById('yield-toggle').disabled = !farmsOn;
    document.getElementById('yield-options').style.opacity = farmsOn ? '' : '0.5';
    if (!farmsOn && yieldState.on) {
        document.getElementById('yield-toggle').checked = false;
        yieldState.on = false;
        setYieldNote('');
    }
    farmLayer.changed();
    syncYieldLayerBox();
}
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

// Layers box: the colouring of the farm polygons by yield proxy (peak NDVI), driving the hidden yield checkbox.
function syncYieldLayerBox() {
    const t = document.getElementById('yield-toggle'), box = document.getElementById('lb-yield');
    box.checked = t.checked && !t.disabled;
    box.disabled = t.disabled;
    document.getElementById('lb-yield-legend').hidden = !box.checked;
}
document.getElementById('lb-yield').addEventListener('change', (event) => {
    const t = document.getElementById('yield-toggle');
    t.checked = event.target.checked;
    t.dispatchEvent(new Event('change', { bubbles: true }));
});
document.getElementById('yield-toggle').addEventListener('change', syncYieldLayerBox);
document.getElementById('farms-toggle').addEventListener('change', (event) => {
    farmLayer.setVisible(event.target.checked);
    // Hiding the farm boundaries also drops the selected field (its red highlight and
    // the NDVI chart/overlay), since there is nothing left to select it from.
    // A selected grid cell isn't a farm, so it stays open.
    if (!event.target.checked && selectedFarmFeature) clearSelection();
    syncYieldControls();
    if (event.target.checked && !current_user) {
        document.getElementById('farms-note').hidden = false;
    }
});

syncYieldLayerBox();
syncYieldControls(); // farm boundaries start on, so the yield checkbox starts enabled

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
// Both colourings label each cell at its centre.
function cellCenterPoint(feature) {
    let p = feature.get('centerPoint');
    if (!p) {
        p = feature.getGeometry().getInteriorPoint();
        feature.set('centerPoint', p, true);
    }
    return p;
}
function cellLabel(text, tone) { // tone: 'add' (green) or 'cut' (red) text on a white outline; default light text on a dark outline
    return new Text({
        text,
        overflow: true,
        textAlign: 'center',
        textBaseline: 'middle',
        font: '600 11px -apple-system, BlinkMacSystemFont, sans-serif',
        // Same treatment as the section ID: light text with a dark outline, readable on any cell colour.
        fill: new Fill({ color: tone === 'add' ? '#14803c' : tone === 'cut' ? '#d32f2f' : 'rgba(255, 255, 255, 0.95)' }),
        stroke: tone ? new Stroke({ color: 'rgba(255, 255, 255, 0.95)', width: 3 }) : new Stroke({ color: 'rgba(0, 0, 0, 0.65)', width: 2.5 }),
    });
}
// Fill on the polygon, plus the label drawn on the corner point.
function cellStyles(fillColor, text) {
    const styles = [new Style({ fill: new Fill({ color: fillColor }) })];
    if (text) styles.push(new Style({ geometry: cellCenterPoint, text }));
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
    return forestStyleCache[key] ??= cellStyles(FOREST_RAMP[idx] + 'cc', label ? cellLabel(`${pct}%`) : null);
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
        const { img, source: lcSource } = await loadLandCoverImage(minLon, minLat, maxLon, maxLat, W, H);
        const forestRgb = forestRgbFor(lcSource);
        if (requestId !== forestRequestId) return;
        const canvas = document.createElement('canvas');
        canvas.width = W; canvas.height = H;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, W, H);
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
                for (const [fr, fg, fb] of forestRgb) {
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
                feat.set('landcover', `${lcSource.name} ${lcSource.year}`);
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
    let response = null;
    for (let attempt = 0; attempt < 3 && !response; attempt++) { // a stalled request must not block the whole analysis
        try { response = await fetch(`${PLSS_SECTION_URL}?${params}`, { signal: AbortSignal.timeout(20000) }); }
        catch (err) { if (attempt === 2) throw err; }
    }
    if (!response.ok) throw new Error(`PLSS request failed: ${response.status}`);
    const json = await response.json();
    if (json.error) throw new Error(`PLSS error: ${json.error.message}`);
    const quarters = [];
    for (const f of json.features || []) {
        const g = f.geometry;
        if (!g) continue;
        const polys = g.type === 'MultiPolygon' ? g.coordinates : [g.coordinates];
        for (const p of polys) {
            const ring = p[0]; // outer ring of each section, as published
            ring.id = f.properties && f.properties.FRSTDIVID; // unique section ID, e.g. MI190110N0070E0SN270
            quarters.push(ring);
        }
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
    gridSource.addFeatures(inView.map((ring) => {
        const line = new Feature(new LineString(ring));
        if (ring.id) line.set('cellId', String(ring.id).slice(-5)); // e.g. SN140: section type + number
        return line;
    }));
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
    const { img, source: lcSource } = await loadLandCoverImage(minLon, minLat, maxLon, maxLat, W, H);
    const forestRgb = forestRgbFor(lcSource);
    if (!stillWanted()) return null;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, W, H); // the Esri image may differ in height (Mercator aspect): stretch it onto the cell's grid
    const px = ctx.getImageData(0, 0, W, H).data;
    const sx = W / (maxLon - minLon), sy = H / (maxLat - minLat);
    const result = cells.map((ring) => {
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
                for (const [fr, fg, fb] of forestRgb) {
                    if (Math.abs(px[k] - fr) < 3 && Math.abs(px[k + 1] - fg) < 3 && Math.abs(px[k + 2] - fb) < 3) { forest++; break; }
                }
            }
        }
        return total ? forest / total : null;
    });
    result.source = lcSource; // which land cover data these shares came from
    return result;
}

async function computeForestCoverCells(cells, requestId) {
    const fractions = await forestFractionsForCells(cells, () => requestId === forestRequestId);
    if (!fractions || requestId !== forestRequestId) return;
    const features = [];
    cells.forEach((ring, i) => {
        if (fractions[i] === null) return;
        const feat = new Feature(new Polygon([ring]));
        feat.set('forest', fractions[i]);
        feat.set('landcover', `${fractions.source.name} ${fractions.source.year}`);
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
    return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 40;
}
function reforestStyle(feature, resolution) {
    const delta = Math.round(reforestTarget() - feature.get('forest') * 100);
    const label = cellIsBigOnScreen(resolution) ? (delta > 0 ? `+${delta}%` : delta < 0 ? `\u2212${-delta}%` : '0%') : '';
    const key = `${delta}|${label}`;
    if (!reforestStyleCache[key]) {
        const bin = Math.min(Math.floor(Math.abs(delta) / 10), (delta >= 0 ? REFOREST_ADD_RAMP : REFOREST_CUT_RAMP).length - 1);
        const color = delta === 0 ? '#ffffff55' : (delta > 0 ? REFOREST_ADD_RAMP : REFOREST_CUT_RAMP)[bin] + 'cc';
        const dark = delta > 0 ? bin >= 4 : delta < 0 ? bin >= 4 : false;
        reforestStyleCache[key] = cellStyles(color, label ? cellLabel(label, delta > 0 ? 'add' : delta < 0 ? 'cut' : undefined) : null);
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

// Short BLM section ID (last 5 characters of FRSTDIVID, e.g. SN140), small and grey in the
// top-right corner of each survey cell whenever the BLM grid is on.
function cellNEPoint(feature) {
    let p = feature.get('nePoint');
    if (!p) {
        const g = feature.getGeometry();
        const [minX, minY, maxX, maxY] = g.getExtent();
        const w = maxX - minX || 1, h = maxY - minY || 1;
        let best = null, bestScore = Infinity;
        const coords = g.getCoordinates();
        for (const [x, y] of (Array.isArray(coords[0][0]) ? coords[0] : coords)) {
            const score = (maxX - x) / w + (maxY - y) / h;
            if (score < bestScore) { bestScore = score; best = [x, y]; }
        }
        p = new Point(best);
        feature.set('nePoint', p, true);
    }
    return p;
}
const cellIdStyleCache = {};
const cellIdLayer = new VectorLayer({
    source: gridSource,
    zIndex: OVERLAY_Z_INDEX + 1.7,
    style: (feature, resolution) => {
        const id = feature.get('cellId');
        if (!id || gridSizeMeters !== SECTION_M || !cellIsBigOnScreen(resolution)) return null;
        return cellIdStyleCache[id] ??= new Style({
            geometry: cellNEPoint,
            text: new Text({
                text: id, overflow: true, textAlign: 'right', textBaseline: 'top', offsetX: -8, offsetY: 8,
                font: '10px -apple-system, BlinkMacSystemFont, sans-serif',
                fill: new Fill({ color: 'rgba(255, 255, 255, 0.92)' }),
                stroke: new Stroke({ color: 'rgba(0, 0, 0, 0.65)', width: 2.5 }),
            }),
        });
    },
});
map.addLayer(cellIdLayer);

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
    syncGridSection();
    document.querySelectorAll('input[name="cell-layer"]').forEach((el) => { el.disabled = !hasGrid; });
    document.getElementById('cell-layer-options').style.opacity = hasGrid ? '' : '0.5';
    if (!hasGrid) {
        document.getElementById('cell-layer-none').checked = true;
        forestCellLayer.setVisible(false);
        reforestLayer.setVisible(false);
        onForestLayerToggled();
    }
}
// Layers box, "Grid cells" section: a switch for the grid, and two colourings of the cells (one at a time).
// They drive the hidden grid slider and cell-layer radios that the rest of the app is built on.
let lastGridIndex = 3;
function syncGridSection() {
    const on = gridSizeMeters > 0;
    const checked = (id) => document.getElementById(id).checked;
    document.getElementById('lb-grid').checked = on;
    document.getElementById('lb-forest').checked = on && checked('forest-cells-toggle');
    document.getElementById('lb-reforest').checked = on && checked('reforest-toggle');
    document.getElementById('lb-forest').disabled = document.getElementById('lb-reforest').disabled = !on;
}
document.getElementById('lb-grid').addEventListener('change', (event) => {
    if (!event.target.checked) lastGridIndex = Number(gridSlider.value) || lastGridIndex;
    agentSetGrid(event.target.checked ? lastGridIndex : 0);
});
for (const [boxId, radioId] of [['lb-forest', 'forest-cells-toggle'], ['lb-reforest', 'reforest-toggle']]) {
    document.getElementById(boxId).addEventListener('change', (event) => {
        const id = event.target.checked ? radioId : 'cell-layer-none';
        const el = document.getElementById(id);
        el.checked = true;
        el.dispatchEvent(new Event('change', { bubbles: true }));
    });
}
syncCellLayerControls();
document.querySelectorAll('input[name="cell-layer"]').forEach((radio) => {
    radio.addEventListener('change', () => {
        if (!radio.checked) return;
        forestCellLayer.setVisible(radio.value === 'forest');
        reforestLayer.setVisible(radio.value === 'reforest');
        onForestLayerToggled();
        syncGridSection();
    });
});
document.getElementById('reforest-target').addEventListener('input', () => {
    reforestLayer.changed();
    ycRedrawIfOpen(); // the optimum chart follows this setting
    if (cellState.ring && cellState.summary) renderCellSummary(cellState.summary.cell, cellState.summary.forest);
});

map.on('moveend', updateGrid);
const GRID_SIZES = [0, 1000, 2000, SECTION_M]; // None, 1 km, 2 km, BLM (survey sections, ~1 mile)
const gridSlider = document.getElementById('grid-size-slider');
function applyGridSlider() {
    const i = Number(gridSlider.value);
    gridSizeMeters = GRID_SIZES[i];
    clearGridCell(true); // a selected cell belongs to the old grid
    if (gridSizeMeters && precompute.promise) prefetchForestCover(); // a different grid needs its own forest cover reading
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
let basemapOpacity = 1, basemapOn = true; // basemapOpacity is the Layers panel setting
// Every layer below the overlays' z-index is basemap: the transparency slider in the settings fades them all.
function applyBasemapOpacity() {
    map.getLayers().forEach((l) => { if ((l.getZIndex() || 0) < OVERLAY_Z_INDEX) l.setOpacity(basemapOn ? basemapOpacity : 0); });
}
// Other open base maps to choose from in the Layers panel (the default is the MapTiler satellite style above).
const BASEMAPS = {
    satellite: { name: 'Satellite imagery' },
    osm: { name: 'OpenStreetMap', url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors', maxZoom: 19 },
    light: { name: 'Light', url: 'https://api.maptiler.com/maps/dataviz-light/256/{z}/{x}/{y}.png?key=67VOA297U9cciigsJVvm', attr: '&copy; <a href="https://www.maptiler.com/copyright/">MapTiler</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors', maxZoom: 20 },
    dark: { name: 'Dark', url: 'https://api.maptiler.com/maps/dataviz-dark/256/{z}/{x}/{y}.png?key=67VOA297U9cciigsJVvm', attr: '&copy; <a href="https://www.maptiler.com/copyright/">MapTiler</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors', maxZoom: 20 },
    topo: { name: 'Topographic', url: 'https://{a-c}.tile.opentopomap.org/{z}/{x}/{y}.png', attr: 'Map data &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM | Style &copy; <a href="https://opentopomap.org">OpenTopoMap</a>', maxZoom: 17 },
};
const basemapTileLayers = {};
let styleBasemapLayers = [];
for (const [key, b] of Object.entries(BASEMAPS)) {
    if (!b.url) continue;
    basemapTileLayers[key] = new TileLayer({ visible: false, zIndex: 0, source: new XYZ({ url: b.url, attributions: b.attr, maxZoom: b.maxZoom, crossOrigin: 'anonymous' }) });
    map.addLayer(basemapTileLayers[key]);
}
function chooseBasemap(key) {
    for (const [k, l] of Object.entries(basemapTileLayers)) l.setVisible(k === key);
    for (const l of styleBasemapLayers) l.setVisible(key === 'satellite');
    const pick = document.getElementById('basemap-choice');
    if (pick) pick.value = key;
}
apply(map, styleJson).then(() => {
    styleBasemapLayers = map.getLayers().getArray().filter((l) => (l.getZIndex() || 0) < OVERLAY_Z_INDEX && !Object.values(basemapTileLayers).includes(l));
    const picked = document.getElementById('basemap-choice');
    if (picked && picked.value !== 'satellite') chooseBasemap(picked.value);
    applyBasemapOpacity();
}).catch(() => {});
document.getElementById('lb-basemap').innerHTML = `<select id="basemap-choice" aria-label="Base map">${Object.entries(BASEMAPS).map(([k, b]) => `<option value="${k}"${k === 'satellite' ? ' selected' : ''}>${b.name}</option>`).join('')}</select>`;
document.getElementById('basemap-choice').addEventListener('change', (ev) => chooseBasemap(ev.target.value));
// The style's own layers can reset their opacity as the zoom changes (so a zoom to another cell showed the base map in
// full again): put the slider's setting back whenever the resolution or the view settles.
map.getView().on('change:resolution', () => { if (basemapOpacity !== 1) applyBasemapOpacity(); });
map.on('moveend', () => { if (basemapOpacity !== 1) applyBasemapOpacity(); });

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
    farmKeys.clear();
    allFarmsPromise = null;
    everyFarmPromise = null;
    precompute.promise = null; precompute.forest = null;
    designState.plan = null;
    document.getElementById('yield-chart-button').disabled = true;
    for (const k of Object.keys(forestByGrid)) delete forestByGrid[k];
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

let wasSignedIn = false;
// Signing out hides the agent and everything it has put on the map, and resets the conversation for the next sign-in.
function onSignedOut() {
    try {
        document.getElementById('yield-chart-close').click();
        clearSelection();
        clearGridCell(true);
        for (const id of ['nlcd-toggle', 'cube-extent-toggle', 'yield-toggle']) { const el = document.getElementById(id); if (el.checked) { el.checked = false; el.dispatchEvent(new Event('change', { bubbles: true })); } }
        agentSetRadio('cell-layer-none');
        agentSetGrid(0);
        setLayersPanel(false);
        agentState.i = 0; agentState.hist = []; agentState.sites = null; agentState.yieldMetric = null; agentState.note = ''; agentState.busy = false;
        agentState.panelTool = null; agentState.dialogTool = null; agentState.reopenYield = false;
        // Transparency settings go back to their defaults for the next sign-in (otherwise a base map left fully transparent stays that way).
        for (const id of ['basemap-opacity', 'ndvi-settings-layers', 'ndvi-settings-dim']) {
            const slider = document.getElementById(id);
            if (slider && slider.value !== slider.defaultValue) { slider.value = slider.defaultValue; slider.dispatchEvent(new Event('input', { bubbles: true })); }
        }
        chooseBasemap('satellite');
        const bm = document.getElementById('basemap-toggle');
        if (bm && !bm.checked) { bm.checked = true; bm.dispatchEvent(new Event('change', { bubbles: true })); }
        agentShow(0);
    } catch (e) { console.error('Sign-out cleanup failed:', e); }
}
function updateLoginButton() {
    document.body.classList.toggle('signed-out', !current_user);
    if (!current_user && wasSignedIn) onSignedOut();
    wasSignedIn = !!current_user;
    onAuthChangedRefreshFarms();
    document.getElementById('login-gate').hidden = !!current_user || IS_LOCAL_DEV;
    document.getElementById('gate-login-button').disabled = !authResolved;
    const btn = document.getElementById('login-button');
    if (current_user) {
        btn.innerHTML = current_user.photoURL ? `<img src="${current_user.photoURL}" alt="" referrerpolicy="no-referrer">` : DEFAULT_LOGIN_ICON;
        btn.title = `Signed in as ${current_user.email || current_user.displayName || ''} — click for your account`;
    } else {
        btn.innerHTML = DEFAULT_LOGIN_ICON;
        btn.title = 'Sign in with Google';
    }
}

// Restore an existing session on page load.
onAuthStateChanged(auth, (user) => {
    console.info('[auth] state:', user ? `${user.email} verified=${user.emailVerified}` : 'signed out', performance.now().toFixed(0) + 'ms');
    if (user && !isAllowedUser(user)) { rejectUser(user); return; } // signing out fires this callback again with no user
    authResolved = true;
    current_user = user;
    updateLoginButton();
    if (user && !IS_LOCAL_DEV) preloadCubes(); // locally the satellite data is only read when a step needs it (see ensureCubes)
    window.dispatchEvent(new Event('sotw-auth'));
});

// Once signed in (including a restored session at page load), start fetching both data
// cubes straight away instead of waiting for the first click / "Visible" switch.
// First-time set-up feedback: the first sign-in on a machine downloads the NDVI cube (cached in IndexedDB afterwards).
let setupFirst = true;
function showSetupBox(first = true) {
    setupFirst = first;
    const b = document.getElementById('setup-box');
    document.getElementById('setup-scene').innerHTML = AGENT_TRACTOR;
    b.classList.toggle('repeat', !first);
    document.getElementById('setup-title').textContent = first ? 'Setting up for the first time' : 'Getting your data ready';
    b.hidden = false;
    document.body.classList.add('setting-up');
    setupProgress(0);
}
function hideSetupBox() { document.getElementById('setup-box').hidden = true; document.body.classList.remove('setting-up'); }
function setupProgress(pct) {
    const b = document.getElementById('setup-box');
    if (b.hidden) return;
    const verb = setupFirst ? 'Downloading' : 'Loading';
    document.getElementById('setup-progress').textContent = pct ? `${verb} the satellite data\u2026 ${pct}%` : `${verb} the satellite data\u2026`;
}
if (IS_LOCAL_DEV) window.__setupBox = { show: showSetupBox, progress: setupProgress, hide: hideSetupBox };
async function cubeIsCached() {
    try { const db = await getChunkCacheDb(); return !!(db && await idbGet(db, `setup-done::${ndviStoreUrl()}`)); } catch (e) { return false; }
}
async function markSetupDone() {
    try { const db = await getChunkCacheDb(); if (db) await idbPut(db, `setup-done::${ndviStoreUrl()}`, '1'); } catch (e) { /* not essential */ }
}
let preloading = false, preloadPromise = null;
// Locally the satellite data is not read at start-up (it makes every reload slow): the satellite yield assessment and the
// spatial design call this first, and it shows the usual set-up box while the data comes in.
function ensureCubes() { return IS_LOCAL_DEV ? preloadCubes() : Promise.resolve(); }
function preloadCubes() { return preloadPromise || (preloadPromise = preloadCubesRun().then(() => { if (!precompute.promise) preloadPromise = null; })); }
async function preloadCubesRun() {
    if (preloading) return;
    preloading = true;
    const first = !(await cubeIsCached());
    showSetupBox(first); // the agent stays hidden until the data is in
    // As soon as the NDVI cube is in, read every farm field and compute all their yield
    // proxies (yield layer on or not), so the layer, the panel and the chart are ready.
    try {
        await loadNdviData();
        await precomputeAll();
        if (first) await markSetupDone();
    } catch (e) {
        console.error('NDVI cube / yield preload failed:', e);
    } finally {
        hideSetupBox();
        preloading = false;
    }
}

async function loginClicked() {
    console.info('[auth] loginClicked, current_user =', current_user && current_user.email);
    if (current_user) { toggleAccountPanel(); return; } // the avatar opens the account panel; signing out is a button in it
    try {
        const result = await signInWithPopup(auth, provider);
        if (!isAllowedUser(result.user)) { rejectUser(result.user); return; }
        current_user = result.user;
        if (!IS_LOCAL_DEV) preloadCubes();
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
                if (total) setupProgress(Math.min(100, Math.round((loaded / total) * 100)));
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
const cloudConfig = { maxCloudPct: 12 };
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
    computeObservations.lastPixels = insideIdx.length;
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
    { const d = document.getElementById('ndvi-legend-date'); if (d) d.textContent = ''; }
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

// Year colours: a sequence over the years in the chart, oldest to newest, picked in the
// settings dialog. 'emphasis' greys every year except the latest.
const YEAR_RAMPS = {
    original: { label: 'Original', cycle: ['#6b9b5e', '#4a7fb5', '#c9852f', '#8a4ab5', '#c94f63', '#2fa89c'] },
    rainbow: { label: 'Rainbow', stops: ['#5e4fa2', '#3288bd', '#66c2a5', '#abdda4', '#fdae61', '#f46d43', '#d53e4f'] },
    grayscale: { label: 'Grayscale', stops: ['#c6c6c4', '#8a8a87', '#4d4d4b', '#1c1c1b'] },
    blue: { label: 'Single hue (blue)', stops: ['#bcd6ee', '#6aa6dc', '#2a78d6', '#0c3d7a'] },
    emphasis: { label: 'Emphasis (latest year)', emphasis: true },
};
let yearColorCount = 1; // number of years in the chart being drawn
function rampColor(stops, t) {
    const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
    const n = stops.length - 1, x = Math.min(n - 1e-9, Math.max(0, t * n)), i = Math.floor(x), f = x - i;
    const a = hex(stops[i]), b = hex(stops[i + 1]);
    return `rgb(${a.map((v, k) => Math.round(v + (b[k] - v) * f)).join(',')})`;
}
function yearColor(index, count = yearColorCount) {
    const ramp = YEAR_RAMPS[chartConfig.yearRamp] || YEAR_RAMPS.original;
    if (ramp.cycle) return ramp.cycle[index % ramp.cycle.length]; // the earlier palette, repeated
    if (ramp.emphasis) return index === count - 1 ? '#2a78d6' : '#b9b8b0';
    return rampColor(ramp.stops, count > 1 ? index / (count - 1) : 1);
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
const CHART_HEIGHT = 275; // 10% larger than the original 420x250
let CHART_WIDTH = 462; // in chart units; grows when the panel is dragged wider (see np-resize)
const CHART_MARGIN = { top: 14, right: 12, bottom: 34, left: 34 };
let CHART_PLOT_WIDTH = CHART_WIDTH - CHART_MARGIN.left - CHART_MARGIN.right;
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
    yearRamp: 'emphasis', // see YEAR_RAMPS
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
    yearColorCount = years.length;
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
        series += `<circle class="ndvi-marker-hit" data-index="${i}" ${posAttrs} cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5" fill="transparent"/>`;
        const markerAttrs = isInterpolated
            ? `fill="white" stroke="${color}" stroke-width="1"`
            : `fill="${color}" stroke="white" stroke-width="0.5"`;
        series += `<circle class="ndvi-marker${isInterpolated ? ' ndvi-marker-interpolated' : ''}" data-index="${i}" ${posAttrs} cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.8" ${markerAttrs}/>`;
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
            <circle id="ndvi-selection-ring" r="${timeline ? 5 : 4.6}" fill="none" stroke="#222" stroke-width="2" style="display:none"/>
        </svg>
    `;

    // Displayed latest-year-first (colors still tied to each year's original
    // ascending index, so they stay consistent with the chart regardless of this
    // display order).
    yearColorCount = years.length;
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

    // The timeline keeps the (invisible) legend so the chart is exactly the same width, and so the same height, in both views.
    const legend = `
        <div class="ndvi-legend-list"${timeline ? ' style="visibility:hidden;pointer-events:none" inert aria-hidden="true"' : ''}>
            <label class="ndvi-year-toggle ndvi-year-toggle-all">
                <input type="checkbox" id="ndvi-year-toggle-all-checkbox" checked>
                <span>All</span>
            </label>
            ${legendRows}
        </div>
    `;

    const prevDate = (document.getElementById('ndvi-legend-date') || {}).textContent || '';
    document.getElementById('ndvi-panel-body').innerHTML = `
        <div class="ndvi-chart-hint"><span>Click a marker to load that date's imagery</span><span id="ndvi-legend-date">${escapeHtml(prevDate)}</span></div>
        <div class="ndvi-chart-row">
            <div class="ndvi-chart-svg-wrap">${svg}</div>
            ${legend}
        </div>
    `;
    // A redraw (view switch, wider panel) keeps the years and months that were switched off.
    document.querySelectorAll('.ndvi-year-checkbox').forEach((cb) => { cb.checked = visibleYears.has(Number(cb.dataset.year)); });
    const nOn = years.filter((y) => visibleYears.has(y)).length, allBox = document.getElementById('ndvi-year-toggle-all-checkbox');
    allBox.checked = nOn === years.length;
    allBox.indeterminate = nOn > 0 && nOn < years.length;
    document.querySelectorAll('.ndvi-month-label').forEach((el) => el.classList.toggle('month-off', !visibleMonths.has(Number(el.dataset.month))));
    // Right-align the date with the right edge of the plot's gridlines.
    { const sv = document.getElementById('ndvi-chart'); const h = document.querySelector('#ndvi-panel-body .ndvi-chart-hint');
      if (sv && h) { h.style.paddingRight = '0px'; const r = sv.getBoundingClientRect();
        const plotRight = r.left + (CHART_WIDTH - CHART_MARGIN.right) * (r.width / CHART_WIDTH);
        h.style.paddingRight = Math.max(0, h.getBoundingClientRect().right - plotRight) + 'px'; } }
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
    drawSeasonOverlay(year);
}

// For the average-annual-area yield proxy: while one year is highlighted, shade the season(s) harvested that year between the
// NDVI curve and the line joining the seasonal minima, and label the total (NDVI-days). Only the highlighted year's
// curve is shaded, though a season that began the previous calendar year counts that autumn in its total. The rest of the highlighted year's curve, which belongs to the season before
// or after, is shaded in amber, so no part of the year is left blank.
function drawSeasonOverlay(year) {
    document.getElementById('ndvi-season-overlay')?.remove();
    const svg = document.getElementById('ndvi-chart');
    if (svg && isSeasonMetric() && currentAnalysis && chartConfig.valueMode === 'absolute') { drawWindowOverlay(svg, year); return; }
    if (!svg || yieldMetricKey !== 'area' || !currentAnalysis || chartConfig.valueMode !== 'absolute') return;
    const all = currentAnalysis.observations.filter((d) => Number.isFinite(d.ndvi)).sort((x, y) => x.date - y.date);
    const pts = all.map((d) => [d.date.getTime() / DAY_MS, d.ndvi]);
    const geom = seasonGeom(pts);
    if (!geom) return;
    const season = harvestSeasons(pts)?.get(year) || { area: null, segs: [] };
    const own = new Set(season.segs.map((sg) => sg.ia));
    const { yMin, yMax } = computeYDomain(currentAnalysis.observations, currentYears());
    // The same smoothed curve the chart draws for each calendar year, so the shading sits exactly under it.
    const drawn = new globalThis.Map();
    const yearCurve = (yy) => {
        if (!drawn.has(yy)) {
            const points = pointsForYear(currentAnalysis.observations, yy);
            const plotValues = plotValuesFromEffective(buildYearPlotPoints(points));
            const pxPoints = points.map(({ d }, k) => ({ x: chartXToPx(dayOfYear(d.date)), y: chartYToPx(plotValues[k], yMin, yMax) }));
            drawn.set(yy, { points, pxPoints, curve: monotoneCubicSegments(pxPoints) });
        }
        return drawn.get(yy);
    };
    const color = yearColor(currentYears().indexOf(year));
    const f = (v) => v.toFixed(1);
    let shapes = '', label = null;
    // Before the first minimum and after the last one the season is cut off by the end of the record: it is someone else's too,
    // so it gets a flat baseline at that minimum.
    const stretch = (ia, ib, m) => ({ ia, ib, base: pts.slice(ia, ib + 1).map((p) => Math.min(p[1], pts[m][1])) });
    const first = geom.mins[0], last = geom.mins[geom.mins.length - 1];
    for (const sg of [stretch(0, first, first), ...geom.segs, stretch(last, pts.length - 1, last)]) {
        const mine = own.has(sg.ia) && geom.segs.includes(sg);
        const fill = mine ? color : '#e8a93a';
        // the season's observations, split by calendar year
        const parts = new globalThis.Map();
        for (let i = sg.ia; i <= sg.ib; i++) {
            const yy = all[i].date.getUTCFullYear();
            if (!parts.has(yy)) parts.set(yy, []);
            parts.get(yy).push({ obs: all[i], base: sg.base[i - sg.ia] });
        }
        for (const [yy, part] of parts) {
            if (yy !== year) continue; // only ever shade under the highlighted year's own curve
            const { points, pxPoints, curve } = yearCurve(yy);
            const at = (o) => points.findIndex(({ d }) => d.date.getTime() === o.date.getTime());
            const pa = at(part[0].obs), pb = at(part[part.length - 1].obs);
            if (pa < 0 || pb < 0) continue;
            const base = part.map((q) => ({ x: chartXToPx(dayOfYear(q.obs.date)), y: chartYToPx(q.base, yMin, yMax) }));
            const A = pxPoints[pa];
            shapes += `<path d="M${f(A.x)},${f(A.y)} ${curve.slice(pa, pb).map((c) => `C${f(c.cp1x)},${f(c.cp1y)} ${f(c.cp2x)},${f(c.cp2y)} ${f(c.x2)},${f(c.y2)}`).join(' ')} ${base.slice().reverse().map((p) => `L${f(p.x)},${f(p.y)}`).join(' ')} Z" fill="${fill}" fill-opacity="0.22"/>`;
            shapes += `<polyline points="${base.map((p) => `${f(p.x)},${f(p.y)}`).join(' ')}" fill="none" stroke="${fill}" stroke-width="1.4" stroke-dasharray="4,3"/>`;
            if (!mine) continue;
            // the label goes where the curve stands highest above the baseline, preferring the highlighted year's own curve
            for (let k = 0; k < base.length && pa + k <= pb; k++) {
                const height = base[k].y - pxPoints[pa + k].y;
                if (!label || height > label.height) label = { height, x: base[k].x, baseY: base[k].y, curveY: pxPoints[pa + k].y };
            }
        }
    }
    if (label) {
        const ly = label.height < 16 ? label.curveY - 6 : (label.curveY + label.baseY) / 2 + 4;
        shapes += `<text x="${f(label.x)}" y="${f(ly)}" text-anchor="middle" font-size="11" font-weight="600" fill="#333" stroke="#fff" stroke-width="3" paint-order="stroke">${Math.round(season.area)} NDVI-days</text>`;
    }
    const el = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    el.id = 'ndvi-season-overlay';
    el.setAttribute('pointer-events', 'none');
    el.innerHTML = shapes;
    svg.insertBefore(el, document.getElementById('ndvi-selection-ring'));
}

// For the growing-season area: shade under the highlighted year's curve inside the crop's window, which is what is counted
// for that year, and label it. Nothing is shaded for a year with too few clear scenes in the window, as it is left out.
function drawWindowOverlay(svg, year) {
    const win = selectedFarmFeature && cropWindow(farmMainCrop(selectedFarmFeature));
    const points = pointsForYear(currentAnalysis.observations, year);
    const counted = windowArea(points.map(({ d }) => [d.date.getTime() / DAY_MS, d.ndvi]).filter((p) => Number.isFinite(p[1])), win);
    if (!counted) return;
    const { yMin, yMax } = computeYDomain(currentAnalysis.observations, currentYears());
    const values = plotValuesFromEffective(buildYearPlotPoints(points));
    const px = points.map(({ d }, k) => ({ x: chartXToPx(dayOfYear(d.date)), y: chartYToPx(values[k], yMin, yMax) }));
    const f = (v) => v.toFixed(1);
    const [x0, x1] = win.map(([m, d]) => chartXToPx(dayOfYear(new Date(Date.UTC(year, m, d)))));
    const floor = chartYToPx(Math.max(0, yMin), yMin, yMax);
    const last = px[px.length - 1];
    // the whole year's area down to zero (held flat to the window's edges), cut to the window
    const path = `M${f(x0)},${f(floor)} L${f(x0)},${f(px[0].y)} L${f(px[0].x)},${f(px[0].y)} ${monotoneCubicSegments(px).map((c) => `C${f(c.cp1x)},${f(c.cp1y)} ${f(c.cp2x)},${f(c.cp2y)} ${f(c.x2)},${f(c.y2)}`).join(' ')} L${f(x1)},${f(last.y)} L${f(x1)},${f(floor)} Z`;
    const color = yearColor(currentYears().indexOf(year));
    const el = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    el.id = 'ndvi-season-overlay';
    el.setAttribute('pointer-events', 'none');
    el.innerHTML = `<clipPath id="ndvi-window-clip"><rect x="${f(x0)}" y="0" width="${f(x1 - x0)}" height="${f(floor)}"/></clipPath>`
        + `<path d="${path}" fill="${color}" fill-opacity="0.22" clip-path="url(#ndvi-window-clip)"/>`
        + [x0, x1].map((x) => `<line x1="${f(x)}" x2="${f(x)}" y1="${f(chartYToPx(yMax, yMin, yMax))}" y2="${f(floor)}" stroke="${color}" stroke-width="1" stroke-dasharray="4,3"/>`).join('')
        + `<text x="${f((x0 + x1) / 2)}" y="${f(floor - 8)}" text-anchor="middle" font-size="11" font-weight="600" fill="#333" stroke="#fff" stroke-width="3" paint-order="stroke">${Math.round(counted.value)} NDVI-days</text>`;
    svg.insertBefore(el, document.getElementById('ndvi-selection-ring'));
}

function clearYearHover() {
    document.getElementById('ndvi-season-overlay')?.remove();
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
            setNdviStatus("The selected farm doesn't overlap this site's data grid.", true);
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
    clearGridCell();
    selectedFarmFeature = null;
    farmLayer.changed();
    ycRedrawIfOpen();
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
// Redraw the yield chart (if it is open) so it highlights the selected field's point.
function ycRedrawIfOpen() { try { if (!ycDialog.hidden && ycState.hit) drawYieldChart(); } catch { /* chart not initialised yet */ } }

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
    for (const f of farmSource.getFeatures()) { f.set('yieldValue', undefined); f.set('yieldStats', undefined); }
    analyzeSelectedField();
    computeYieldForLoadedFields(selectedFarmFeature).catch((e) => console.error('Yield computation failed:', e));
}

function selectFarmField(farmFeature) {
    clearGridCell();
    selectedFarmFeature = farmFeature;
    ycRedrawIfOpen();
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

// ---- Grid cell selection ---------------------------------------------------------
// Clicking a grid cell (not a farm) highlights it and turns the farm/NDVI panel into a
// short cell summary: its ID, forest area (NLCD 2024), the reforestation change needed,
// and a button that zooms the cell into the free space on the right of the screen.
const cellHighlightSource = new VectorSource();
const CELL_OUTLINE_STYLES = [
    new Style({ stroke: new Stroke({ color: 'rgba(0, 0, 0, 0.55)', width: 5 }) }),
    new Style({ stroke: new Stroke({ color: '#ffeb3b', width: 3 }) }),
];
const CELL_FILLED_STYLES = [new Style({ fill: new Fill({ color: 'rgba(255, 235, 59, 0.10)' }) }), ...CELL_OUTLINE_STYLES];
const cellHighlightLayer = new VectorLayer({
    source: cellHighlightSource,
    zIndex: OVERLAY_Z_INDEX + 2.5,
    // Yellow wash while the cell is just selected; outline only once zoomed in on it.
    style: () => (cellState.zoomed ? CELL_OUTLINE_STYLES : CELL_FILLED_STYLES),
});
map.addLayer(cellHighlightLayer);
const cellState = { ring: null, token: 0, zoomed: false };

function gridCellAt(coordinate) {
    const [lon, lat] = coordinate;
    if (gridSizeMeters === SECTION_M) {
        const rings = plssCache ? plssCache.quarters : [];
        const ring = rings.find((r) => pointInRing(lon, lat, r));
        return ring ? { ring, id: ring.id ? String(ring.id).slice(-5) : '' } : null;
    }
    if (!gridSizeMeters) return null;
    const toUtm = proj4('EPSG:4326', GRID_PROJ_DEF);
    const [x, y] = toUtm.forward([lon, lat]);
    const c = Math.floor(x / gridSizeMeters), r = Math.floor(y / gridSizeMeters);
    const ring = [[c, r], [c + 1, r], [c + 1, r + 1], [c, r + 1], [c, r]].map(([cx, cy]) => toUtm.inverse([cx * gridSizeMeters, cy * gridSizeMeters]));
    return { ring, id: '' };
}

function renderCellSummary(cell, forest) {
    cellState.summary = { cell, forest }; // so it can be redrawn when the optimum forest cover changes
    // Hectare equivalents (from the 30 m land-cover raster) appear under each percentage once the cell has been zoomed to.
    const totalHa = designState.data ? designAreas(designState.data, true).total : null;
    const sgn = (v, signed) => (signed && v > 0 ? '+' : signed && v < 0 ? '\u2212' : '');
    // Main line and sub line swap once hectares are known: hectares on top, percentage underneath.
    const pair = (pct, ha, signed, tint = '', link = false) => {
        const st = tint ? ` style="${tint}"` : '';
        const lk = (h) => link ? `<button type="button" class="target-link" title="Change the target in the natural vegetation cover optimizer">${h}</button>` : h;
        const pctHtml = `${sgn(pct, signed)}${Math.abs(pct)}<span class="info-unit">%</span>`;
        if (totalHa === null) return { value: lk(`<b${st}>${sgn(pct, signed)}${Math.abs(pct)}</b><span class="info-unit"${st}>%</span>`), sub: '' };
        return { value: `<b${st}>${sgn(ha, signed)}${fmtHa(Math.abs(ha))}</b><span class="info-unit"${st}>ha</span>`, sub: `<span class="info-ha"${st}>${lk(pctHtml)}</span>` };
    };
    const item = (label, p, tip) =>
        `<div class="info-item"${tip ? ` title="${tip}"` : ''}><span class="info-label">${label}</span><span class="info-value">${p.value}</span>${p.sub}</div>`;
    document.getElementById('ndvi-panel-title').innerHTML =
        'Grid cell' + (cell.id ? `<span class="panel-title-id">${escapeHtml(cell.id)}</span>` : '')
        + (totalHa === null ? '' : `<span class="panel-title-ha" title="Area of the grid cell"><b>${fmtHa(totalHa)}</b> ha</span>`);
    const items = [];
    const text = (v) => ({ value: v, sub: '' });
    if (forest === undefined) {
        items.push(item('Forest area', text('Reading\u2026')));
    } else if (forest === null) {
        items.push(item('Forest area', text('No data')));
    } else {
        const pct = Math.round(forest * 100);
        const ia = totalHa === null ? null : intAreas(designAreas(designState.data, true), reforestTarget());
        const forestHa = ia ? ia.F : 0;
        items.push(item('Forest area', pair(pct, forestHa, false)));
        // The target and the change needed only exist once an optimum forest cover has been entered.
        const entered = parseFloat(document.getElementById('reforest-target').value);
        if (!Number.isFinite(entered)) { document.getElementById('ndvi-site-info').innerHTML = items.join(''); return; }
        const target = reforestTarget(), delta = Math.round(target - forest * 100);
        // Red when the reforestation needed is more than the plantable land available.
        const short = delta > 0 && ia !== null && (ia.TG - ia.F) > Math.round(designAreas(designState.data, designState.wetlandsExcluded).plantable);
        const tint = short ? 'color:#d32f2f' : delta > 0 ? 'color:#14803c' : delta < 0 ? 'color:#d32f2f' : '';
        items.push(item('Target', pair(target, ia ? ia.TG : 0, false, '', true), 'Optimum set in the natural vegetation cover optimizer'));
        const need = delta > 0 ? 'Reforestation required' : delta < 0 ? 'Deforestation required' : 'Target met';
        items.push(item(need, pair(delta, ia ? ia.TG - ia.F : 0, true, tint), `Change in forest area needed to reach ${target}%`));
    }
    document.getElementById('ndvi-site-info').innerHTML = items.join('');
}

// The target percentage in the design panel opens the optimizer on its last tab, to change the target interactively.
document.getElementById('ndvi-site-info').addEventListener('click', (e) => {
    if (!e.target.closest('.target-link')) return;
    openYieldChart().then(() => document.querySelector('#yield-chart-steps .yc-step[data-mode="optimum"]')?.click());
});
async function selectGridCell(coordinate) {
    const cell = gridCellAt(coordinate);
    if (!cell) return;
    // Leave any open farm: its highlight, NDVI overlay and chart state go; the panel stays.
    selectedFarmFeature = null;
    farmLayer.changed();
    ycRedrawIfOpen();
    drawSource.clear();
    hideNdviLegend();
    currentAnalysis = null; selectedIndex = null; hoveredYearIndex = null;

    const token = ++cellState.token;
    cellState.ring = cell.ring;
    cellState.zoomed = false;
    leaveCellDesign();
    document.getElementById('ndvi-settings-panel').hidden = true;
    cellHighlightSource.clear();
    cellHighlightSource.addFeature(new Feature(new Polygon([cell.ring])));
    document.getElementById('ndvi-panel').classList.add('cell-mode');
    showNdviPanel();

    // Forest share: use the coloured cell if it is already computed, else read it now.
    let forest;
    const hit = forestCellSource.forEachFeatureIntersectingExtent(
        [coordinate[0], coordinate[1], coordinate[0], coordinate[1]],
        (f) => (f.getGeometry().intersectsCoordinate(coordinate) ? f : undefined));
    if (hit) forest = hit.get('forest');
    renderCellSummary(cell, forest);
    // In the agent's spatial design step, clicking a cell goes straight into the design (no separate Start button).
    const autoDesign = () => { if (token === cellState.token && agentState.i >= AGENT_TURNS.findIndex((t) => t.id === 'handoff')) document.getElementById('cell-zoom-button').click(); };
    if (forest !== undefined) autoDesign();
    if (forest === undefined) {
        try {
            forest = (await forestFractionsForCells([cell.ring], () => token === cellState.token))?.[0];
        } catch (e) {
            console.error('Grid cell forest cover failed:', e);
            forest = null;
        }
        if (token !== cellState.token) return;
        renderCellSummary(cell, forest === undefined ? null : forest);
        autoDesign();
    }
}

function clearGridCell(hidePanel = false) {
    leaveCellDesign();
    document.getElementById('ndvi-settings-panel').hidden = true;
    cellState.token++;
    cellState.ring = null;
    cellHighlightSource.clear();
    const panel = document.getElementById('ndvi-panel');
    if (panel.classList.contains('cell-mode')) {
        panel.classList.remove('cell-mode');
        document.getElementById('ndvi-panel-title').textContent = 'NDVI timeseries';
        document.getElementById('ndvi-site-info').innerHTML = '';
        if (hidePanel) hideNdviPanel();
    }
}

// ---- Spatial design: step 1, baseline --------------------------------------------
// Inside the zoomed grid cell, NLCD 2024 is read as a ~30 m raster and every pixel gets a class:
// existing forest, excluded (water, developed, wetlands: nothing can be planted there) or plantable.
// The later design steps (shelter belts, blocks, manual edits) all work on this raster.
const NLCD_PALETTE = [ // official NLCD colours as served by the MRLC WMS
    [11, 'water', [71, 107, 160]], [12, 'water', [209, 222, 248]],
    [21, 'developed', [221, 201, 201]], [22, 'developed', [216, 147, 130]], [23, 'developed', [237, 0, 0]], [24, 'developed', [171, 0, 0]],
    [31, 'open', [179, 172, 159]],
    [41, 'forest', [104, 170, 99]], [42, 'forest', [28, 99, 48]], [43, 'forest', [181, 201, 142]],
    [52, 'open', [204, 184, 121]], [71, 'open', [223, 223, 194]], [81, 'open', [219, 216, 61]], [82, 'open', [170, 112, 40]],
    [90, 'wetland', [186, 216, 234]], [95, 'wetland', [112, 163, 186]],
];
// Pixel classes in the design raster.
const DC = { OUTSIDE: 0, FOREST: 1, WATER: 2, DEVELOPED: 3, WETLAND: 4, PLANTABLE: 5 };
let DESIGN_PIXEL_HA = 0.09; // nominal 30 m x 30 m; reset per cell so the pixels add up to the cell's true area
const designState = { data: null, layer: null, show: { forest: true, excluded: true, plantable: false, planted: true, yield: false }, wetlandsExcluded: true, token: 0,
    step: 'baseline', yield: null, plant: null, wind: null, shelter: null, showBy: {}, edit: null };
// Layer toggles each design step starts with (each step then remembers its own).
function designShowDefaults(step) {
    const off = { forest: false, excluded: false, plantable: false, planted: false, yield: false, belts: false, shelter: false };
    if (step === 'reforest') return { ...off, yield: true };
    if (step === 'shelter') return { ...off, belts: true };
    if (step === 'edit') return { ...off, forest: true, excluded: true, planted: true, plantable: true };
    return { ...off, forest: true, excluded: true, planted: true };
}

async function loadCellLandCover(ring) {
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    for (const [lon, lat] of ring) { minLon = Math.min(minLon, lon); maxLon = Math.max(maxLon, lon); minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat); }
    const degLat = 30 / 111320, degLon = degLat / Math.cos(((minLat + maxLat) / 2) * Math.PI / 180);
    const W = Math.min(1024, Math.ceil((maxLon - minLon) / degLon)), H = Math.min(1024, Math.ceil((maxLat - minLat) / degLat));
    const { img, source: lcSource } = await loadLandCoverImage(minLon, minLat, maxLon, maxLat, W, H);
    const palette = lcSource.key === 'esri' ? ESRI_PALETTE.map(([kind, rgb]) => [0, kind, rgb]) : NLCD_PALETTE;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, W, H);
    const px = ctx.getImageData(0, 0, W, H).data;
    const classes = new Uint8Array(W * H);
    let insidePx = 0;
    const kindToClass = { forest: DC.FOREST, water: DC.WATER, developed: DC.DEVELOPED, wetland: DC.WETLAND, open: DC.PLANTABLE };
    for (let j = 0; j < H; j++) {
        const lat = maxLat - ((j + 0.5) / H) * (maxLat - minLat);
        for (let i = 0; i < W; i++) {
            const lon = minLon + ((i + 0.5) / W) * (maxLon - minLon);
            if (!pointInRing(lon, lat, ring)) continue; // outside the cell polygon
            insidePx++;
            const k = (j * W + i) * 4;
            if (px[k + 3] === 0) continue; // no data
            let best = null, bd = 1e9;
            for (const [, kind, [pr, pg, pb]] of palette) {
                const d = Math.abs(px[k] - pr) + Math.abs(px[k + 1] - pg) + Math.abs(px[k + 2] - pb);
                if (d < bd) { bd = d; best = kind; }
            }
            if (bd <= 24) classes[j * W + i] = kindToClass[best];
        }
    }
    // The pixel grid is rounded up to whole pixels, so each pixel is slightly smaller than 30 m: size them from the cell's true area.
    if (insidePx > 0) DESIGN_PIXEL_HA = ringAreaHa(ring, proj4('EPSG:4326', GRID_PROJ_DEF)) / insidePx;
    return { classes, W, H, bbox: [minLon, minLat, maxLon, maxLat], landCover: { source: lcSource.name, year: lcSource.year } };
}

// Hectares per class, with wetlands counted as excluded or plantable depending on the toggle.
function designAreas(data, wetlandsExcluded) {
    const n = new Array(6).fill(0);
    for (const c of data.classes) n[c]++;
    const ha = (c) => n[c] * DESIGN_PIXEL_HA;
    const total = ha(DC.FOREST) + ha(DC.WATER) + ha(DC.DEVELOPED) + ha(DC.WETLAND) + ha(DC.PLANTABLE);
    return {
        total, forest: ha(DC.FOREST), water: ha(DC.WATER), developed: ha(DC.DEVELOPED), wetland: ha(DC.WETLAND),
        plantable: ha(DC.PLANTABLE) + (wetlandsExcluded ? 0 : ha(DC.WETLAND)),
    };
}

const DESIGN_COLOURS = {
    forest: [35, 139, 69], unsuitable: [120, 120, 120], plantable: [244, 196, 48], planted: [139, 195, 74],
};
// Shelter belts are drawn as vectors, not raster: orange lines across the wind, and arrows pointing downwind from them
// (perpendicular to the belts) to show the sheltered ground. Both only run over plantable land that is still free.
let shelterVecLayer = null, shelterVecKey = null;
function shelterFeatures(d, sh) {
    const [minLon, minLat, maxLon, maxLat] = d.bbox;
    const lonPx = (maxLon - minLon) / d.W, latPx = (maxLat - minLat) / d.H;
    const toLL = (e, n) => [minLon + (e / sh.dx) * lonPx, minLat + (n / sh.dy) * latPx];
    const Wm = d.W * sh.dx, Hm = d.H * sh.dy;
    const crop = (e, n) => {
        const i = Math.floor(e / sh.dx), j = Math.floor(d.H - n / sh.dy);
        return i >= 0 && j >= 0 && i < d.W && j < d.H && !!sh.crop[j * d.W + i];
    };
    const { ux, uy } = sh, vx = -uy, vy = ux;
    const ts = [0, Wm * ux, Hm * uy, Wm * ux + Hm * uy];
    const tmin = Math.min(...ts), tmax = Math.max(...ts);
    const kMin = Math.floor((tmin - sh.off) / sh.spacing) - 1, kMax = Math.ceil((tmax - sh.off) / sh.spacing) + 1;
    const D = Math.hypot(Wm, Hm), step = 5, minLen = 25;
    const arrowGap = 90, arrowLen = sh.reach * 0.7;
    const features = [];
    for (let k = kMin; k <= kMax; k++) {
        const t0 = sh.off + sh.beltW / 2 + k * sh.spacing;
        const px = t0 * ux, py = t0 * uy;
        let seg = null, nextArrow = 0;
        const flush = () => {
            if (seg && seg.length * step >= minLen) {
                const pts = seg.map(([e, n]) => toLL(e, n));
                features.push(new Feature({ geometry: new LineString(pts), kind: 'belt' }));
            }
            seg = null;
        };
        for (let sPos = -D * 2; sPos <= D * 2; sPos += step) {
            const e = px + sPos * vx, n = py + sPos * vy;
            if (crop(e, n)) {
                (seg || (seg = [])).push([e, n]);
                if (sPos >= nextArrow) {
                    nextArrow = sPos + arrowGap;
                    const e0 = e + ux * (sh.beltW / 2 + 8), n0 = n + uy * (sh.beltW / 2 + 8);
                    let len = 0;
                    while (len < arrowLen && crop(e0 + ux * (len + step), n0 + uy * (len + step))) len += step;
                    if (len >= 40) features.push(new Feature({ geometry: new LineString([toLL(e0, n0), toLL(e0 + ux * len, n0 + uy * len)]), kind: 'arrow', bearing: Math.atan2(ux, uy) }));
                }
            } else flush();
        }
        flush();
    }
    return features;
}
const BELT_CASING = new Style({ stroke: new Stroke({ color: 'rgba(255,255,255,0.95)', width: 7, lineCap: 'round' }) });
const BELT_LINE = new Style({ stroke: new Stroke({ color: '#ff6d00', width: 4, lineCap: 'round' }) });
const ARROW_CASING = new Style({ stroke: new Stroke({ color: 'rgba(0,40,80,0.55)', width: 4, lineCap: 'butt' }) });
const ARROW_LINE = new Style({ stroke: new Stroke({ color: '#7fd4ff', width: 2, lineCap: 'butt' }) });
function shelterStyle(feature) {
    if (feature.get('kind') === 'belt') return [BELT_CASING, BELT_LINE];
    const coords = feature.getGeometry().getCoordinates();
    const head = (radius, fill) => new Style({
        geometry: new Point(coords[coords.length - 1]),
        image: new RegularShape({ points: 3, radius, rotation: feature.get('bearing'), fill: new Fill({ color: fill }), displacement: [0, 0] }),
    });
    return [ARROW_CASING, ARROW_LINE, head(7, 'rgba(0,40,80,0.55)'), head(5, '#7fd4ff')];
}
function syncShelterVectors() {
    const sh = designState.shelter, d = designState.data;
    const want = designState.step === 'shelter' && sh && d && designState.show.belts;
    if (!want) {
        if (shelterVecLayer) { map.removeLayer(shelterVecLayer); shelterVecLayer = null; shelterVecKey = null; }
        return;
    }
    const key = `${sh.from}|${sh.off}|${sh.beltHa}|${d.W}x${d.H}`;
    if (shelterVecLayer && shelterVecKey === key) return;
    if (shelterVecLayer) map.removeLayer(shelterVecLayer);
    shelterVecKey = key;
    shelterVecLayer = new VectorLayer({ source: new VectorSource({ features: shelterFeatures(d, sh) }), style: shelterStyle, zIndex: OVERLAY_Z_INDEX + 2.6, opacity: designLayerOpacity });
    map.addLayer(shelterVecLayer);
}

// Layer transparency in the settings box: fades every layer of the spatial design (forest, plantable, unsuitable, planted, yield, shelter belts).
let designLayerOpacity = 0.9; // the slider's default (10% transparent); at 0% the layers are fully solid
function renderDesignLayer() {
    const d = designState.data;
    // Keep the old layer on the map until the new image has loaded, so redraws never blink.
    const oldLayer = designState.layer;
    designState.layer = null;
    if (!d) { if (oldLayer) map.removeLayer(oldLayer); syncShelterVectors(); return; }
    let cv = document.createElement('canvas');
    cv.width = d.W; cv.height = d.H;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(d.W, d.H);
    const { show, wetlandsExcluded } = designState;
    const reforest = designState.step === 'reforest';
    const shelterStep = designState.step === 'shelter';
    const editStep = designState.step === 'edit' && designState.edit;
    let yLo = 0, yHi = 1;
    if (reforest && show.yield && designState.yield) { [yLo, yHi] = designState.yield.range; }
    for (let i = 0; i < d.classes.length; i++) {
        const c = d.classes[i];
        let col = null;
        if (editStep) {
            if (c === DC.FOREST && show.forest) col = DESIGN_COLOURS.forest;
            else if (designState.edit.trees[i] && show.planted) col = DESIGN_COLOURS.planted;
            else if ((c === DC.WATER || c === DC.DEVELOPED || c === DC.WETLAND) && show.excluded) col = DESIGN_COLOURS.unsuitable;
            else if (c === DC.PLANTABLE && !designState.edit.trees[i] && show.plantable) col = DESIGN_COLOURS.plantable;
            if (col) { img.data[i * 4] = col[0]; img.data[i * 4 + 1] = col[1]; img.data[i * 4 + 2] = col[2]; img.data[i * 4 + 3] = 255; }
            continue;
        }
        if (reforest || shelterStep) {
            if (c === DC.FOREST && show.forest) col = DESIGN_COLOURS.forest;
            else if ((c === DC.WATER || c === DC.DEVELOPED || c === DC.WETLAND) && show.excluded) col = DESIGN_COLOURS.unsuitable;
            else if (designState.plant && designState.plant.planted[i] && show.planted) col = DESIGN_COLOURS.planted;
            else if (c === DC.PLANTABLE && show.yield && designState.yield) {
                const v = designState.yield.smooth[i];
                if (Number.isFinite(v)) col = yieldRampColour((v - yLo) / (yHi - yLo || 1));
            } else if (c === DC.PLANTABLE && show.plantable) col = DESIGN_COLOURS.plantable;
            if (col) { img.data[i * 4] = col[0]; img.data[i * 4 + 1] = col[1]; img.data[i * 4 + 2] = col[2]; img.data[i * 4 + 3] = 255; }
            continue;
        }
        if (c === DC.FOREST && show.forest) col = DESIGN_COLOURS.forest;
        else if ((c === DC.WATER || c === DC.DEVELOPED || (c === DC.WETLAND && wetlandsExcluded)) && show.excluded) col = DESIGN_COLOURS.unsuitable;
        else if ((c === DC.PLANTABLE || (c === DC.WETLAND && !wetlandsExcluded)) && show.plantable) col = DESIGN_COLOURS.plantable;
        if (!col) continue;
        img.data[i * 4] = col[0]; img.data[i * 4 + 1] = col[1]; img.data[i * 4 + 2] = col[2]; img.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    const source = new ImageStatic({ url: cv.toDataURL('image/png'), imageExtent: d.bbox, projection: 'EPSG:4326', interpolate: false });
    designState.layer = new ImageLayer({ source, zIndex: OVERLAY_Z_INDEX + 2.4, opacity: designLayerOpacity });
    map.addLayer(designState.layer);
    syncShelterVectors();
    if (oldLayer) {
        const drop = () => map.removeLayer(oldLayer);
        source.once('imageloadend', drop);
        source.once('imageloaderror', drop);
        setTimeout(drop, 1500);
    }
}

// Low-to-high yield colours for the yield surface (red, yellow, green).
function yieldRampColour(t) {
    const stops = [[215, 48, 39], [254, 224, 139], [26, 152, 80]];
    t = Math.min(1, Math.max(0, t));
    const k = t * 2, i = Math.min(1, Math.floor(k)), f = k - i;
    return stops[i].map((c, n) => Math.round(c + (stops[i + 1][n] - c) * f));
}

// Multi-year mean of each year's peak NDVI, per 30 m design pixel (the cube is 10 m, so a 3 x 3 block each),
// then a light smoothing so the lowest-yield land comes out in blocks rather than scattered pixels.
async function computeDesignYield(d) {
    const cube = await loadNdviData();
    if (!ensureProjectionRegistered(cube.crs)) throw new Error(`Unsupported CRS ${cube.crs}`);
    const fwd = proj4('EPSG:4326', cube.crs);
    const { ndvi, x, y, dates, sceneCloud } = cube;
    const [nt, ny, nx] = ndvi.shape, data = ndvi.data;
    const x0 = x.data[0], dx = x.data[1] - x.data[0], y0 = y.data[0], dy = y.data[1] - y.data[0];
    const years = [...new Set(dates.map((t) => t.getUTCFullYear()))].sort();
    const yi = dates.map((t) => years.indexOf(t.getUTCFullYear()));
    const clearT = [];
    for (let t = 0; t < nt; t++) if (sceneIsClear(cube, t)) clearT.push(t);
    const cache = new Float32Array(nx * ny).fill(-2); // -2 = not computed yet, NaN = no data
    const dayOf = dates.map((t) => t.getTime() / DAY_MS);
    // The chosen yield metric for one cube pixel: the highest NDVI, the mean of each year's peak, or the mean seasonal area.
    const cubeMean = (idx) => {
        if (cache[idx] !== -2) return cache[idx];
        const pts = years.map(() => []);
        for (const t of clearT) { const v = data[t * ny * nx + idx]; if (v === v) pts[yi[t]].push([dayOf[t], v]); }
        if (yieldMetricKey === 'area') { const area = seasonArea(pts.flat()); return (cache[idx] = area === null ? NaN : area); }
        if (isSeasonMetric()) {
            // the window of the crop being analysed (wheat, the mill's crop, if all crops are shown)
            const w = windowArea(pts.flat(), cropWindow(farmCropFilter) || cropWindow('wheat'));
            return (cache[idx] = w ? w.value : NaN);
        }
        let best = -Infinity, sum = 0, cnt = 0;
        for (const p of pts) {
            if (!p.length) continue;
            let v = -Infinity;
            for (const q of p) if (q[1] > v) v = q[1];
            if (v > best) best = v;
            sum += v; cnt++;
        }
        return (cache[idx] = !cnt ? NaN : yieldMetricKey === 'peak' ? best : sum / cnt);
    };
    const [minLon, minLat, maxLon, maxLat] = d.bbox;
    const raw = new Float32Array(d.W * d.H).fill(NaN);
    for (let j = 0; j < d.H; j++) {
        const lat = maxLat - ((j + 0.5) / d.H) * (maxLat - minLat);
        for (let i = 0; i < d.W; i++) {
            const k = j * d.W + i;
            if (d.classes[k] !== DC.PLANTABLE) continue; // only land that could be planted needs a yield
            const lon = minLon + ((i + 0.5) / d.W) * (maxLon - minLon);
            const [X, Y] = fwd.forward([lon, lat]);
            const ci = Math.round((X - x0) / dx), cj = Math.round((Y - y0) / dy);
            let sum = 0, cnt = 0;
            for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
                const ii = ci + a, jj = cj + b;
                if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
                const m = cubeMean(jj * nx + ii);
                if (Number.isFinite(m)) { sum += m; cnt++; }
            }
            if (cnt) raw[k] = sum / cnt;
        }
    }
    // Box smoothing over valid neighbours (radius 2 pixels, about 60 m).
    const smooth = new Float32Array(raw.length).fill(NaN);
    for (let j = 0; j < d.H; j++) for (let i = 0; i < d.W; i++) {
        const k = j * d.W + i;
        if (!Number.isFinite(raw[k])) continue;
        let sum = 0, cnt = 0;
        for (let b = -2; b <= 2; b++) for (let a = -2; a <= 2; a++) {
            const ii = i + a, jj = j + b;
            if (ii < 0 || jj < 0 || ii >= d.W || jj >= d.H) continue;
            const v = raw[jj * d.W + ii];
            if (Number.isFinite(v)) { sum += v; cnt++; }
        }
        smooth[k] = sum / cnt;
    }
    const vals = [...smooth].filter(Number.isFinite).sort((p, q) => p - q);
    const range = vals.length ? [vals[Math.floor(vals.length * 0.05)], vals[Math.floor(vals.length * 0.95)]] : [0, 1];
    return { raw, smooth, range };
}

// Reforest: take plantable pixels from the lowest (smoothed) yield upwards until the hectares needed are covered.
function computePlanting() {
    const d = designState.data, yd = designState.yield;
    if (!d || !yd) return null;
    const a = designAreas(d, true);
    const needHa = Math.max(0, (reforestTarget() / 100) * a.total - a.forest);
    const cand = [];
    for (let k = 0; k < d.classes.length; k++) if (d.classes[k] === DC.PLANTABLE) cand.push(k);
    cand.sort((p, q) => (Number.isFinite(yd.smooth[p]) ? yd.smooth[p] : Infinity) - (Number.isFinite(yd.smooth[q]) ? yd.smooth[q] : Infinity));
    const n = Math.min(cand.length, Math.ceil(needHa / DESIGN_PIXEL_HA - 1e-9));
    const planted = new Uint8Array(d.classes.length);
    let lost = 0, total = 0;
    const prod = (k) => (Number.isFinite(yd.raw[k]) ? Math.max(0, ndviToTonnes(yd.raw[k])) * DESIGN_PIXEL_HA : 0);
    for (const k of cand) total += prod(k);
    for (let m = 0; m < n; m++) { planted[cand[m]] = 1; lost += prod(cand[m]); }
    return { planted, n, ha: n * DESIGN_PIXEL_HA, needHa, plantableHa: cand.length * DESIGN_PIXEL_HA,
        lostPct: total ? (lost / total) * 100 : 0, evenPct: cand.length ? (n / cand.length) * 100 : 0 };
}

async function ensureDesignYield() {
    const token = designState.token;
    if (designState.yield || !designState.data) return;
    renderDesignPanel('Reading NDVI to find the lowest-yield land…');
    try {
        const yd = await computeDesignYield(designState.data);
        if (token !== designState.token) return;
        designState.yield = yd;
    } catch (e) {
        console.error('Design yield failed:', e);
        if (token === designState.token) renderDesignPanel(`Could not read NDVI: ${e && e.message || e}`);
        return;
    }
    renderDesignPanel();
}

// Hectares are shown as whole numbers everywhere. intAreas rounds the cell total, forest and plantable once and
// derives the rest from them (unsuitable = what is left, need = target - forest), so the rows always add up.
// ---- Shelter belts ----------------------------------------------------------------------------------
// Belts run across the wind; the benefit fades downwind of each belt.
const SHELTER = { treeH: 20, spacingH: 15, reachH: 10, benefitCut: 0.3 };
// A fixed prevailing wind (247 degrees, west-south-west).
async function fetchPrevailingWind() { return { from: 247, steadiness: 0.6, assumed: false }; }
const COMPASS16 = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
function compassName(deg) { return COMPASS16[Math.round(deg / 22.5) % 16]; }

// Belts: lines of trees across the wind on the plantable land left after the reforestation blocks. Returns the
// belt pixels and, for the cropland between them, the wind-shelter benefit (1 at a belt, fading to 0 downwind).
function computeShelter(d, plant, fromDeg) {
    const [minLon, minLat, maxLon, maxLat] = d.bbox;
    const latMid = (minLat + maxLat) / 2;
    const dx = ((maxLon - minLon) * 111320 * Math.cos((latMid * Math.PI) / 180)) / d.W;
    const dy = ((maxLat - minLat) * 110540) / d.H;
    const th = (fromDeg * Math.PI) / 180;
    const ux = -Math.sin(th), uy = -Math.cos(th); // direction the wind blows towards
    const spacing = SHELTER.treeH * SHELTER.spacingH, reach = SHELTER.treeH * SHELTER.reachH;
    const beltW = Math.max(dx, dy);
    const n = d.W * d.H;
    const t = new Float32Array(n);
    const crop = new Uint8Array(n); // plantable land not taken by the reforestation blocks
    for (let j = 0; j < d.H; j++) for (let i = 0; i < d.W; i++) {
        const k = j * d.W + i;
        t[k] = (i + 0.5) * dx * ux + (d.H - j - 0.5) * dy * uy;
        if (d.classes[k] === DC.PLANTABLE && !(plant && plant.planted[k])) crop[k] = 1;
    }
    // Slide the belt lines across the cell to the offset that puts the most belt on plantable land.
    let bestOff = 0, bestScore = -1;
    for (let off = 0; off < spacing; off += 10) {
        let score = 0;
        for (let k = 0; k < n; k++) if (crop[k] && (((t[k] - off) % spacing) + spacing) % spacing < beltW) score++;
        if (score > bestScore) { bestScore = score; bestOff = off; }
    }
    const belts = new Uint8Array(n), benefit = new Float32Array(n);
    let beltPx = 0, cropPx = 0, shelteredPx = 0;
    const planted = plant && plant.planted;
    // Is there a wind barrier (existing forest, reforestation block or a belt) at this pixel position?
    const barrierAt = (x, y) => {
        const i = Math.floor(x), j = Math.floor(y);
        if (i < 0 || j < 0 || i >= d.W || j >= d.H) return false;
        const k = j * d.W + i;
        if (d.classes[k] === DC.FOREST || (planted && planted[k])) return true;
        if (!crop[k]) return false;
        const tt = x * dx * ux + (d.H - y) * dy * uy;
        return ((((tt - bestOff) % spacing) + spacing) % spacing) < beltW;
    };
    // Shelter at a point: march upwind to the nearest barrier; 1 right behind it, fading to 0 at `reach` metres.
    const stepM = 5, sxp = -ux / dx, syp = uy / dy;
    const benefitAt = (x, y) => {
        for (let m = stepM; m <= reach; m += stepM) if (barrierAt(x + sxp * m, y + syp * m)) return 1 - m / reach;
        return 0;
    };
    for (let k = 0; k < n; k++) {
        if (!crop[k]) continue;
        const r = (((t[k] - bestOff) % spacing) + spacing) % spacing;
        if (r < beltW) { belts[k] = 1; beltPx++; continue; }
        cropPx++;
        const b = benefitAt((k % d.W) + 0.5, Math.floor(k / d.W) + 0.5);
        benefit[k] = b;
        if (b >= SHELTER.benefitCut) shelteredPx++;
    }    return { belts, benefit, crop, benefitAt, ux, uy, dx, dy, off: bestOff, beltW, beltHa: beltPx * DESIGN_PIXEL_HA, cropHa: cropPx * DESIGN_PIXEL_HA, shelteredPct: cropPx ? (shelteredPx / cropPx) * 100 : 0, spacing, reach, from: fromDeg };
}

async function ensureShelter() {
    const token = designState.token;
    if (!designState.data) return;
    if (!designState.yield) await ensureDesignYield();
    if (token !== designState.token || (designState.step !== 'shelter' && designState.step !== 'edit')) return;
    if (!designState.wind) {
        renderDesignPanel('Reading the prevailing wind…');
        const [minLon, minLat, maxLon, maxLat] = designState.data.bbox;
        try {
            designState.wind = await fetchPrevailingWind((minLat + maxLat) / 2, (minLon + maxLon) / 2);
        } catch (e) {
            console.error('Wind lookup failed:', e);
            designState.wind = { from: 270, steadiness: 0, assumed: true, error: String((e && e.message) || e) };
        }
        if (token !== designState.token) return;
    }
    renderDesignPanel();
}

// Bottom line of the design box: a hairline, then any info icons (hover for the explanation), then the text.
// Shown while the design data loads: a blank white box the same height as the loaded panel, with a spinner, so the panel never jumps.
function loadingNote(text) {
    return `<div class="cd-loading"><span class="cd-spinner"></span><span>${escapeHtml(text)}</span></div>`;
}
function designStrip(text, tips = [], bad = false) {
    const icons = tips.map(([label, tip]) => `<span class="cd-help" tabindex="0">i<span class="cd-tip"><b>${label}</b>${tip.startsWith('<') ? tip : `<p>${tip}</p>`}</span></span>`).join('');
    return `<div class="cd-msg">${bad ? `<div class="cd-verdict bad">${text}</div>` : `<div class="cd-windnote">${icons}<span>${text}</span></div>`}</div>`;
}
function fmtHa(v) { return Math.round(v).toLocaleString('en-US'); }
function intAreas(a, targetPct) {
    const T = Math.round(a.total), F = Math.round(a.forest), P = Math.round(a.plantable);
    const U = Math.max(0, T - F - P);
    const TG = Math.round((targetPct / 100) * T);
    return { T, F, P, U, TG, need: Math.max(0, TG - F) };
}
function renderDesignPanel(message) {
    const el = document.getElementById('cell-design');
    const d = designState.data;
    // Same chevron step bar as the optimizer; only the baseline is built so far, the rest are placeholders.
    // The second step is Reforest, or Deforest when the cell is already above the optimum forest cover.
    const above = d ? ((reforestTarget() / 100) * designAreas(d, true).total - designAreas(d, true).forest) < 0 : false;
    const STEPS = ['Baseline', above ? 'Deforest' : 'Reforest', 'Shelter belts', 'Finalise'];
    const act = designState.step === 'edit' ? 3 : designState.step === 'shelter' ? 2 : designState.step === 'reforest' ? 1 : 0;
    const head = '<div id="cd-steps" class="yc-steps">' + STEPS.map((n, k) => `<button type="button" class="yc-step${k === act ? ' active' : k < act ? ' done' : ''}" data-step="${k}">${n}</button>`).join('') + '</div>';
    const bindSteps = () => el.querySelectorAll('.yc-step[data-step]').forEach((b) => b.addEventListener('click', () => {
        const k = Number(b.dataset.step);
        const want = ['baseline', 'reforest', 'shelter', 'edit'][k];
        if (want === designState.step) return;
        // Each step keeps its own layer toggles.
        designState.showBy[designState.step] = designState.show;
        designState.show = designState.showBy[want] || designShowDefaults(want);
        designState.step = want;
        renderDesignLayer();
        renderDesignPanel();
        if (want === 'reforest') ensureDesignYield();
        if (want === 'shelter' || want === 'edit') ensureShelter();
    }));
    if (!d) { el.innerHTML = head + `${loadingNote(message || 'Reading land cover…')}`; bindSteps(); return; }
    if (designState.step === 'reforest') { renderReforestPanel(el, head, message); bindSteps(); return; }
    if (designState.step === 'shelter') { renderShelterPanel(el, head, message); bindSteps(); return; }
    if (designState.step === 'edit') { renderEditPanel(el, head, message); bindSteps(); return; }
    const a = designAreas(d, designState.wetlandsExcluded);
    const target = reforestTarget();
    const ia = intAreas(a, target);
    const needHa = ia.need;
    const pctOf = (v) => `${Math.round((v / ia.T) * 100)}%`;
    // The swatch is the layer toggle: filled = shown on the map, hollow = hidden.
    const row = (key, swatch, label, v, tip) => `<div class="cd-row"${tip ? ` title="${tip}"` : ''}><button type="button" class="cd-sw cd-toggle${designState.show[key] ? ' on' : ''}" data-layer="${key}" style="--c:${swatch}" aria-label="Show ${key} on the map" aria-pressed="${designState.show[key]}"></button><span class="cd-lab">${label}</span><span class="cd-val">${fmtHa(v)} ha</span><span class="cd-pct">${pctOf(v)}</span></div>`;
    const rgb = (c) => `rgb(${c.join(',')})`;
    const excludedHa = ia.U;
    // Small pie of the three classes, beside the list.
    const slices = [['Forest', ia.F, DESIGN_COLOURS.forest], ['Plantable', ia.P, DESIGN_COLOURS.plantable], ['Unsuitable', excludedHa, DESIGN_COLOURS.unsuitable]].filter((x) => x[1] > 0);
    const sum = slices.reduce((t, x) => t + x[1], 0) || 1;
    let ang = -Math.PI / 2;
    const R = 40, C = 44;
    let plantStart = null, plantFrac = 0;
    const pie = slices.map(([name, v, col]) => {
        const frac = v / sum, tip = `<title>${name}: ${fmtHa(v)} ha (${Math.round(frac * 100)}%)</title>`;
        if (frac >= 0.9999) return `<circle cx="${C}" cy="${C}" r="${R}" fill="rgb(${col.join(',')})">${tip}</circle>`;
        const a0 = ang, a1 = ang + frac * 2 * Math.PI;
        ang = a1;
        if (name === 'Plantable') { plantStart = a0; plantFrac = frac; }
        const pt = (t) => `${(C + R * Math.cos(t)).toFixed(2)} ${(C + R * Math.sin(t)).toFixed(2)}`;
        return `<path d="M ${C} ${C} L ${pt(a0)} A ${R} ${R} 0 ${frac > 0.5 ? 1 : 0} 1 ${pt(a1)} Z" fill="rgb(${col.join(',')})" stroke="white" stroke-width="1.5">${tip}</path>`;
    }).join('');
    // The area that has to be planted, hatched inside the plantable wedge (capped at what is available).
    let needWedge = '';
    if (plantStart !== null && needHa > 0) {
        const nf = Math.min(plantFrac, needHa / sum);
        const a0 = plantStart, a1 = plantStart + nf * 2 * Math.PI;
        const pt = (t) => `${(C + R * Math.cos(t)).toFixed(2)} ${(C + R * Math.sin(t)).toFixed(2)}`;
        needWedge = `<path d="M ${C} ${C} L ${pt(a0)} A ${R} ${R} 0 ${nf > 0.5 ? 1 : 0} 1 ${pt(a1)} Z" fill="url(#${needHa > ia.P ? 'cd-hatch-short' : 'cd-hatch'})"><title>${needHa > ia.P ? `Not enough plantable land: ${fmtHa(needHa)} ha needed, ${fmtHa(ia.P)} ha available` : `To plant: ${fmtHa(needHa)} ha of the ${fmtHa(a.plantable)} ha plantable`}</title></path>`;
    }
    const defs = '<defs><pattern id="cd-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="#f4c430"/><rect width="1.3" height="6" fill="#2e6b4f" opacity="0.5"/></pattern><pattern id="cd-hatch-short" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="#f4c430"/><rect width="1.8" height="6" fill="#d32f2f" opacity="0.85"/></pattern></defs>';
    el.innerHTML = head
        + `<div class="cd-main"><svg class="cd-pie" viewBox="0 0 88 88" role="img" aria-label="Forest, plantable and unsuitable share of the cell">${defs}${pie}${needWedge}</svg><div class="cd-table">`
        + row('forest', rgb(DESIGN_COLOURS.forest), 'Forest', ia.F, 'Forest (NLCD classes 41, 42, 43)')
        + row('plantable', rgb(DESIGN_COLOURS.plantable), 'Plantable', ia.P, 'Cropland, pasture, grass, shrub and barren land (NLCD classes 31, 52, 71, 81, 82)')
        + row('excluded', rgb(DESIGN_COLOURS.unsuitable), 'Unsuitable', excludedHa, 'Land that cannot be reforested: open water, developed land (buildings, roads, urban areas) and wetlands (NLCD classes 11, 12, 21, 22, 23, 24, 90, 95)')
        + '</div></div>'
        // Reserved message line: empty normally, so the layout never jumps when the design runs short of land.
        + (needHa > ia.P ? `<div class="cd-verdict bad cd-short">Not enough plantable land: ${fmtHa(needHa)} ha needed, ${fmtHa(ia.P)} ha available</div>` : '') + (designStrip(`Go through the spatial design steps and click <span style="display:inline-flex;vertical-align:-3px">${RETURN_ICON}</span>`, [['Hatched area', `<p><b>What it is</b> The hatched part of the plantable land is the area that would need to be planted (${fmtHa(Math.min(needHa, ia.P))} ha) to reach the forest cover target.</p><p><b>Target</b> ${Math.round(target)}% forest cover, the optimum set in the natural vegetation cover optimizer.</p>`]]));
    el.querySelectorAll('.cd-toggle').forEach((b) => b.addEventListener('click', () => {
        designState.show[b.dataset.layer] = !designState.show[b.dataset.layer];
        renderDesignLayer();
        renderDesignPanel();
    }));
    bindSteps();
}

// Step 2: reforest the lowest-yield plantable land until the hectares needed are covered.
function renderShelterPanel(el, head, message) {
    const d = designState.data;
    const a = designAreas(d, true);
    const target = reforestTarget();
    if ((target / 100) * a.total - a.forest < 0) { el.innerHTML = head + '<div class="cd-note">This cell is above the optimum forest cover, so there is nothing to plant. Shelter belts for this case are still to come.</div>'; return; }
    if (!designState.yield || !designState.wind) { el.innerHTML = head + `${loadingNote(message || 'Reading NDVI and the prevailing wind…')}`; return; }
    const plant = designState.plant = computePlanting();
    const wind = designState.wind;
    const sh = designState.shelter = computeShelter(d, plant, wind.from);
    renderDesignLayer();
    const ia = intAreas(a, target);
    const short = plant.needHa > plant.plantableHa + 1e-6;
    const pct = (v) => `${Math.round((v / ia.T) * 100)}%`;
    const reforestHa = short ? ia.P : Math.min(ia.need, ia.P);
    const beltHa = Math.min(Math.round(sh.beltHa), Math.max(0, ia.P - reforestHa));
    const remaining = Math.max(0, ia.P - reforestHa - beltHa);
    const rgb = (c) => `rgb(${c.join(',')})`;
    const BELT = [255, 109, 0];
    const row = (key, swatch, label, valHtml, tip, cls = '') => `<div class="cd-row${cls}"${tip ? ` title="${tip}"` : ''}><button type="button" class="cd-sw cd-toggle${designState.show[key] ? ' on' : ''}" data-layer="${key}" style="--c:${swatch}" aria-label="Show ${key} on the map"></button><span class="cd-lab">${label}</span>${valHtml}</div>`;
    const num = (v) => `<span class="cd-val">${fmtHa(v)} ha</span><span class="cd-pct">${pct(v)}</span>`;
    const slices = [['Forest', ia.F, DESIGN_COLOURS.forest], ['Reforestation', reforestHa, DESIGN_COLOURS.planted], ['Shelter belts', beltHa, BELT], ['Plantable', remaining, DESIGN_COLOURS.plantable], ['Unsuitable', ia.U, DESIGN_COLOURS.unsuitable]].filter((x) => x[1] > 0);
    const sum = slices.reduce((t, x) => t + x[1], 0) || 1;
    let ang = -Math.PI / 2;
    const R = 40, C = 44, pt = (t) => `${(C + R * Math.cos(t)).toFixed(2)} ${(C + R * Math.sin(t)).toFixed(2)}`;
    const pie = slices.map(([name, v, col]) => {
        const f = v / sum, tip = `<title>${name}: ${fmtHa(v)} ha (${Math.round(f * 100)}%)</title>`;
        if (f >= 0.9999) return `<circle cx="${C}" cy="${C}" r="${R}" fill="${rgb(col)}">${tip}</circle>`;
        const a0 = ang, a1 = ang + f * 2 * Math.PI;
        ang = a1;
        return `<path d="M ${C} ${C} L ${pt(a0)} A ${R} ${R} 0 ${f > 0.5 ? 1 : 0} 1 ${pt(a1)} Z" fill="${rgb(col)}" stroke="white" stroke-width="1.5">${tip}</path>`;
    }).join('');
    const windText = wind.assumed
        ? `Wind data unavailable, assuming from the west`
        : `Prevailing wind from the ${compassName(wind.from)} (${Math.round(wind.from)}°)`;
    el.innerHTML = head
        + `<div class="cd-main"><svg class="cd-pie" viewBox="0 0 88 88" role="img" aria-label="Forest, reforestation, shelter belts, plantable land left and unsuitable land">${pie}</svg><div class="cd-table">`
        + row('forest', rgb(DESIGN_COLOURS.forest), 'Forest', num(ia.F), 'Existing forest')
        + row('plantable', rgb(DESIGN_COLOURS.plantable), 'Plantable', num(remaining), 'Plantable land left after the reforestation and the shelter belts')
        + row('excluded', rgb(DESIGN_COLOURS.unsuitable), 'Unsuitable', num(ia.U), 'Open water, developed land and wetlands: never planted')
        + row('planted', rgb(DESIGN_COLOURS.planted), 'Reforestation', num(reforestHa), 'Planted on the lowest-yield plantable land first')
        + row('belts', rgb(BELT), 'Shelter belts', num(beltHa), 'Rows of trees across the prevailing wind; the arrows show the wind direction', ' cd-row-sep')
        + '</div></div>'
        + designStrip(windText, [['Shelter belts', `<p><b>Belts</b> Rows of trees (orange lines) planted across the prevailing wind, ${Math.round(sh.spacing)} m apart, on plantable land only.</p><p><b>Arrows</b> They point downwind, showing the ground the belts shelter (up to about ${Math.round(sh.reach)} m).</p><p><b>Benefit</b> Less wind erosion and better water retention.</p>`]]);
    el.querySelectorAll('.cd-toggle').forEach((b) => b.addEventListener('click', () => {
        designState.show[b.dataset.layer] = !designState.show[b.dataset.layer];
        renderDesignLayer();
        renderDesignPanel();
    }));
}

function renderReforestPanel(el, head, message) {
    const d = designState.data;
    const a = designAreas(d, true);
    const target = reforestTarget();
    if ((target / 100) * a.total - a.forest < 0) { el.innerHTML = head + '<div class="cd-note">This cell is above the optimum forest cover, so it needs deforestation rather than planting. That step is still to come.</div>'; return; }
    if (!designState.yield) { el.innerHTML = head + `${loadingNote(message || 'Reading NDVI to find the lowest-yield land…')}`; return; }
    const plant = designState.plant = computePlanting();
    renderDesignLayer();
    const ia = intAreas(a, target);
    const short = plant.needHa > plant.plantableHa + 1e-6;
    const pct = (v) => `${Math.round((v / ia.T) * 100)}%`;
    const reforestHa = short ? ia.P : Math.min(ia.need, ia.P); // whole hectares, same figure as the "required" in the header
    const remaining = Math.max(0, ia.P - reforestHa);
    const rgb = (c) => `rgb(${c.join(',')})`;
    const row = (key, swatch, label, valHtml, tip) => `<div class="cd-row${key === 'yield' ? ' cd-row-sep' : ''}"${tip ? ` title="${tip}"` : ''}><button type="button" class="cd-sw cd-toggle${key === 'yield' ? ' grad' : ''}${designState.show[key] ? ' on' : ''}" data-layer="${key}" style="--c:${swatch};--g:linear-gradient(135deg, ${rgb(yieldRampColour(0))}, ${rgb(yieldRampColour(0.5))}, ${rgb(yieldRampColour(1))})" aria-label="Show ${key} on the map" aria-pressed="${designState.show[key]}"></button><span class="cd-lab">${label}</span>${valHtml}</div>`;
    const num = (v) => `<span class="cd-val">${fmtHa(v)} ha</span><span class="cd-pct">${pct(v)}</span>`;
    const grad = `<span class="cd-val"><span class="cd-grad" style="background:linear-gradient(90deg, ${rgb(yieldRampColour(0))}, ${rgb(yieldRampColour(0.5))}, ${rgb(yieldRampColour(1))})"></span></span><span class="cd-pct cd-ramp-note">low to high</span>`;
    // Pie: forest, proposed planting, plantable land left over, unsuitable.
    const slices = [['Forest', ia.F, DESIGN_COLOURS.forest], ['Reforestation', reforestHa, DESIGN_COLOURS.planted], ['Plantable', remaining, DESIGN_COLOURS.plantable], ['Unsuitable', ia.U, DESIGN_COLOURS.unsuitable]].filter((x) => x[1] > 0);
    const sum = slices.reduce((t, x) => t + x[1], 0) || 1;
    let ang = -Math.PI / 2;
    const R = 40, C = 44, pt = (t) => `${(C + R * Math.cos(t)).toFixed(2)} ${(C + R * Math.sin(t)).toFixed(2)}`;
    const pie = slices.map(([name, v, col]) => {
        const f = v / sum, tip = `<title>${name}: ${fmtHa(v)} ha (${Math.round(f * 100)}%)</title>`;
        if (f >= 0.9999) return `<circle cx="${C}" cy="${C}" r="${R}" fill="${rgb(col)}">${tip}</circle>`;
        const a0 = ang, a1 = ang + f * 2 * Math.PI;
        ang = a1;
        return `<path d="M ${C} ${C} L ${pt(a0)} A ${R} ${R} 0 ${f > 0.5 ? 1 : 0} 1 ${pt(a1)} Z" fill="${rgb(col)}" stroke="white" stroke-width="1.5">${tip}</path>`;
    }).join('');
    el.innerHTML = head
        + `<div class="cd-main"><svg class="cd-pie" viewBox="0 0 88 88" role="img" aria-label="Forest, proposed planting, plantable land left and unsuitable land">${pie}</svg><div class="cd-table">`
        + row('forest', rgb(DESIGN_COLOURS.forest), 'Forest', num(ia.F), 'Existing forest')
        + row('plantable', rgb(DESIGN_COLOURS.plantable), 'Plantable', num(remaining), 'Plantable left once the reforestation is taken out (cropland, pasture, grass, shrub and barren land)')
        + row('excluded', rgb(DESIGN_COLOURS.unsuitable), 'Unsuitable', num(ia.U), 'Open water, developed land and wetlands: never planted')
        + row('planted', rgb(DESIGN_COLOURS.planted), 'Reforestation', num(reforestHa), 'Planted on the lowest-yield plantable land first')
        + row('yield', rgb(yieldRampColour(0.5)), 'Average yield', grad, '')
        + '</div></div>'
        + (short ? `<div class="cd-verdict bad cd-short">Not enough plantable land: ${fmtHa(ia.need)} ha needed, ${fmtHa(ia.P)} ha available</div>` : '') + (designStrip('The proposed reforestation plan', [['Average yield', `<p><b>Source</b> For every clear (cloud-free) Sentinel-2 scene, the pixel's NDVI is taken, each year's peak is kept and the peaks are averaged over all the years in the record.</p><p><b>Scale</b> Averaged over each 30 m land-cover cell (3 \u00d7 3 of the 10 m pixels) and smoothed over about 60 m.</p><p><b>Colours</b> NDVI is a proxy for yield: red is low, green is high.</p><p><b>Planting</b> Reforestation goes on the lowest-yield land first.</p>`]]));
    el.querySelectorAll('.cd-toggle').forEach((b) => b.addEventListener('click', () => {
        designState.show[b.dataset.layer] = !designState.show[b.dataset.layer];
        renderDesignLayer();
        renderDesignPanel();
    }));
}

// Edit step: start from the reforestation blocks plus the shelter belts, then paint trees on or off by hand.
// Trees can only go on plantable land; existing forest and unsuitable land are never touched.
function renderEditPanel(el, head, message) {
    const d = designState.data;
    const a = designAreas(d, true);
    const target = reforestTarget();
    if ((target / 100) * a.total - a.forest < 0) { el.innerHTML = head + '<div class="cd-note">This cell is above the optimum forest cover, so there is nothing to plant or edit here.</div>'; return; }
    if (!designState.yield || !designState.wind) { el.innerHTML = head + `${loadingNote(message || 'Reading NDVI and the prevailing wind…')}`; return; }
    if (!designState.edit || designState.edit.target !== target) {
        const plant = designState.plant = computePlanting();
        const sh = designState.shelter = computeShelter(d, plant, designState.wind.from);
        const trees = new Uint8Array(d.classes.length);
        for (let k = 0; k < trees.length; k++) if (plant.planted[k] || sh.belts[k]) trees[k] = 1;
        designState.edit = { target, trees, start: trees.slice(), mode: designState.edit ? designState.edit.mode : 'add', brush: designState.edit ? designState.edit.brush : 1 };
        renderDesignLayer();
    }
    const ed = designState.edit, yd = designState.yield;
    let nTrees = 0, nPlantable = 0, prodTrees = 0, prodAll = 0;
    const prod = (k) => (Number.isFinite(yd.raw[k]) ? Math.max(0, ndviToTonnes(yd.raw[k])) * DESIGN_PIXEL_HA : 0);
    for (let k = 0; k < d.classes.length; k++) {
        if (d.classes[k] !== DC.PLANTABLE) continue;
        nPlantable++; prodAll += prod(k);
        if (ed.trees[k]) { nTrees++; prodTrees += prod(k); }
    }
    const ia = intAreas(a, target);
    const treeHa = Math.min(Math.round(nTrees * DESIGN_PIXEL_HA), ia.P);
    const remaining = Math.max(0, ia.P - treeHa);
    const pct = (v) => `${Math.round((v / ia.T) * 100)}%`;
    const cover = Math.round(((ia.F + treeHa) / ia.T) * 100);
    const lostPct = prodAll ? Math.round((prodTrees / prodAll) * 100) : 0;
    designState.plan = buildDesignGeoJSON({ cover, treeHa, lostPct, target });
    const rgb = (c) => `rgb(${c.join(',')})`;
    const row = (key, swatch, label, tip) => `<div class="cd-row"${tip ? ` title="${tip}"` : ''}><button type="button" class="cd-sw cd-toggle${designState.show[key] ? ' on' : ''}" data-layer="${key}" style="--c:${swatch}" aria-label="Show ${key} on the map" aria-pressed="${designState.show[key]}"></button><span class="cd-lab">${label}</span>`;
    const num = (v) => `<span class="cd-val">${fmtHa(v)} ha</span><span class="cd-pct">${pct(v)}</span></div>`;
    const slices = [['Forest', ia.F, DESIGN_COLOURS.forest], ['Trees', treeHa, DESIGN_COLOURS.planted], ['Plantable', remaining, DESIGN_COLOURS.plantable], ['Unsuitable', ia.U, DESIGN_COLOURS.unsuitable]].filter((x) => x[1] > 0);
    const sum = slices.reduce((t, x) => t + x[1], 0) || 1;
    let ang = -Math.PI / 2;
    const R = 40, C = 44, pt = (t) => `${(C + R * Math.cos(t)).toFixed(2)} ${(C + R * Math.sin(t)).toFixed(2)}`;
    const pie = slices.map(([name, v, col]) => {
        const f = v / sum, tip = `<title>${name}: ${fmtHa(v)} ha (${Math.round(f * 100)}%)</title>`;
        if (f >= 0.9999) return `<circle cx="${C}" cy="${C}" r="${R}" fill="${rgb(col)}">${tip}</circle>`;
        const a0 = ang, a1 = ang + f * 2 * Math.PI;
        ang = a1;
        return `<path d="M ${C} ${C} L ${pt(a0)} A ${R} ${R} 0 ${f > 0.5 ? 1 : 0} 1 ${pt(a1)} Z" fill="${rgb(col)}" stroke="white" stroke-width="1.5">${tip}</path>`;
    }).join('');
    const svg = (inner) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
    const ICON = {
        add: svg('<path d="M8 3v10M3 8h10"/>'),
        remove: svg('<path d="M3 8h10"/>'),
        0: svg('<circle cx="8" cy="8" r="3"/>'),
        1: svg('<circle cx="8" cy="8" r="2.5"/><circle cx="8" cy="8" r="5.5"/>'),
        2: svg('<circle cx="8" cy="8" r="1.8"/><circle cx="8" cy="8" r="4.6"/><circle cx="8" cy="8" r="7.2"/>'),
        export: svg('<path d="M8 2.5v8M4.8 7.6L8 10.8l3.2-3.2M3 13h10"/>'),
        reset: svg('<path d="M9.2 3.3l3.5 3.5a1 1 0 010 1.4L8.4 12.5H5.6L3.3 10.2a1 1 0 010-1.4l4.5-4.5a1 1 0 011.4 0z"/><path d="M5.6 6.9l4.1 4.1M7.5 13.5h6.5"/>'),
    };
    const seg = (attr, val, icon, on, tip) => `<button type="button" class="cd-seg ico${on ? ' on' : ''}" data-${attr}="${val}" title="${tip}" aria-label="${tip}">${ICON[icon]}</button>`;
    // Cost of planting, and benefit as the gain in production when forest cover moves from today's level to the final one
    // along the production curve of the optimizer (relative production; applied to the cropland's current yield).
    const cost = treeHa * CONSTANTS.plantingCost;
    const cover0 = (ia.F / ia.T) * 100;
    const gainPct = (idealProduction(cover) - idealProduction(cover0)) / idealProduction(cover0) * 100;
    const gainT = prodAll * gainPct / 100;
    const sgn = (v) => (v >= 0 ? '+' : '\u2212');
    const benefit = gainT * CONSTANTS.cropPrice;
    designState.result = { treeHa, cost, annual: benefit }; // read by the summary step
    const costBenefit = `<span class="cd-cbi"><span class="cd-cbl">Cost</span><b>${fmtMoney(cost)}</b><span class="cd-cbs">(${fmtHa(treeHa)} ha)</span></span><span class="cd-cbi"><span class="cd-cbl">Benefit</span><b>${fmtMoney(benefit)} a year</b><span class="cd-cbs">(${sgn(gainT)}${fmtHa(Math.abs(gainT))} t)</span></span>`;
    const tools = `<div class="cd-row cd-row-sep cd-tools">${seg('mode', 'add', 'add', ed.mode === 'add', 'Add trees')}${seg('mode', 'remove', 'remove', ed.mode === 'remove', 'Remove trees')}<span class="cd-tools-gap"></span>${seg('brush', '0', 0, ed.brush === 0, 'Small brush')}${seg('brush', '1', 1, ed.brush === 1, 'Medium brush')}${seg('brush', '2', 2, ed.brush === 2, 'Large brush')}<span class="cd-tools-gap"></span>${seg('reset', '1', 'reset', false, 'Rub out my edits: back to the reforestation and shelter belts plan')}</div>`;
    const help = `<p><b>Cost</b> About $${CONSTANTS.plantingCost.toLocaleString('en-US')} per hectare for seedlings, planting and early care, times the hectares of trees. This is an assumed figure; change it under Assumptions in your account.</p>`
        + `<p><b>Benefit</b> The gain in production as the cell's forest cover moves from ${Math.round(cover0)}% to ${cover}% along the production curve of the optimizer, applied to the cell's current cropland yield (shown in brackets in tonnes) and valued at an assumed $${CONSTANTS.cropPrice} per tonne.</p>`
        + `<p><b>Co-benefits</b> Vegetation on agricultural land also reduces erosion, improves water retention, supports pollination services and adds biodiversity. These are not counted in the figure.</p>`
        + `<p><b>Editing</b> Use the plus and minus buttons and the brush sizes to paint on the map, and the rubber to reset.</p>`;
    el.innerHTML = head
        + `<div class="cd-main"><svg class="cd-pie" viewBox="0 0 88 88" role="img" aria-label="Forest, trees, plantable land left and unsuitable land">${pie}</svg><div class="cd-table">`
        + row('forest', rgb(DESIGN_COLOURS.forest), 'Forest', 'Existing forest') + num(ia.F)
        + row('plantable', rgb(DESIGN_COLOURS.plantable), 'Plantable', 'Plantable land with no trees on it') + num(remaining)
        + row('excluded', rgb(DESIGN_COLOURS.unsuitable), 'Unsuitable', 'Open water, developed land and wetlands: never planted') + num(ia.U)
        + row('planted', rgb(DESIGN_COLOURS.planted), 'Trees', 'Reforestation, shelter belts and anything you have painted') + num(treeHa)
        + tools
        + '</div></div>'
        + designStrip(costBenefit, [['Finalise', help]]);
    el.querySelectorAll('.cd-toggle').forEach((b) => b.addEventListener('click', () => {
        designState.show[b.dataset.layer] = !designState.show[b.dataset.layer];
        renderDesignLayer();
        renderDesignPanel();
    }));
    el.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => { ed.mode = b.dataset.mode; renderDesignPanel(); }));
    el.querySelectorAll('[data-brush]').forEach((b) => b.addEventListener('click', () => { ed.brush = Number(b.dataset.brush); renderDesignPanel(); }));
    el.querySelector('[data-reset]').addEventListener('click', () => { ed.trees.set(ed.start); renderDesignLayer(); renderDesignPanel(); });
}

// Assumptions used across the app. The defaults are assumptions; the account panel (avatar, top right) lets each user change
// them, and the changes are kept for that user in every session (see the account section at the end of this file).
const CONSTANTS = {
    plantingCost: 2500, // US dollars per hectare: deciduous seedlings, planting and early care
    cropPrice: 250,     // US dollars per tonne, farm-gate, used to value the extra production
    ndviLow: 0.6, ndviHigh: 0.95, tLow: 1, tHigh: 5, // yield proxy (peak NDVI) to tonnes per hectare: a straight line between the two points
    defaultTarget: 40,  // forest cover target (%) the optimum starts from
};
function fmtMoney(v) { const a = Math.abs(v), sg = v < 0 ? '\u2212' : ''; return a >= 1e6 ? `${sg}$${(a / 1e6).toFixed(1)}M` : `${sg}$${Math.round(a / 1000)}k`; }

// Raster to vector for the designed trees: every connected block of tree pixels becomes one polygon (outer ring plus holes),
// traced along the pixel edges, then straightened with Douglas-Peucker. Coordinates are pixel-grid vertices (x right, y down).
function traceTreeBlocks(trees, W, H, tolerance) {
    const has = (i, j) => i >= 0 && j >= 0 && i < W && j < H && trees[j * W + i] === 1;
    const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1]; // heading +x, +y, -x, -y; a right turn is d + 1 (y is down)
    const V = W + 1;
    const out = new globalThis.Map(); // start vertex -> [edge ids]
    const edges = []; // [x0, y0, dir, used]
    const add = (x, y, d) => { const id = edges.length; edges.push([x, y, d, false]); const k = y * V + x; (out.get(k) || out.set(k, []).get(k)).push(id); };
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
        if (!has(i, j)) continue;
        if (!has(i, j - 1)) add(i, j, 0);         // top edge, heading +x, tree below (on the right)
        if (!has(i + 1, j)) add(i + 1, j, 1);     // right edge, heading +y, tree to the west
        if (!has(i, j + 1)) add(i + 1, j + 1, 2); // bottom edge, heading -x
        if (!has(i - 1, j)) add(i, j + 1, 3);     // left edge, heading -y
    }
    const rings = [];
    for (let e0 = 0; e0 < edges.length; e0++) {
        if (edges[e0][3]) continue;
        const pts = [];
        let e = e0;
        while (e !== undefined && !edges[e][3]) {
            const [x, y, d] = edges[e];
            edges[e][3] = true;
            pts.push([x, y, d]);
            const nx = x + DX[d], ny = y + DY[d];
            const cand = out.get(ny * V + nx) || [];
            let next;
            for (const turn of [1, 0, 3]) { // prefer a right turn so blocks touching only at a corner stay separate polygons
                next = cand.find((id) => !edges[id][3] && edges[id][2] === (d + turn) % 4);
                if (next !== undefined) break;
            }
            e = next;
        }
        // keep only the corners (where the heading changes): this alone removes every collinear point
        const corners = [];
        for (let k = 0; k < pts.length; k++) if (pts[k][2] !== pts[(k + pts.length - 1) % pts.length][2]) corners.push([pts[k][0], pts[k][1]]);
        if (corners.length >= 4) rings.push(corners);
    }
    const area2 = (r) => { let a = 0; for (let k = 0; k < r.length; k++) { const p = r[k], q = r[(k + 1) % r.length]; a += p[0] * q[1] - q[0] * p[1]; } return a; };
    const inside = (pt, r) => { let c = false; for (let a = 0, b = r.length - 1; a < r.length; b = a++) { const [xi, yi] = r[a], [xj, yj] = r[b]; if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c; } return c; };
    const info = rings.map((r) => ({ r, a: area2(r) }));
    // walking with the trees on the right makes outer rings the ones with positive signed area here (y down); holes are negative
    const outers = info.filter((x) => x.a > 0).map((x) => ({ outer: x.r, holes: [], a: x.a }));
    for (const h of info.filter((x) => x.a < 0)) {
        const probe = [(h.r[0][0] + h.r[1][0]) / 2 + 0.01, (h.r[0][1] + h.r[1][1]) / 2 + 0.01];
        // the hole is the smallest outer ring that contains it; its test point sits just inside the hole, so any ring around that point counts
        let best = null;
        for (const o of outers) if (o.a > Math.abs(h.a) && inside(probe, o.outer) && (!best || o.a < best.a)) best = o;
        if (best) best.holes.push(h);
    }
    const dp = (pts, tol) => { // Douglas-Peucker on an open polyline
        if (pts.length < 3) return pts;
        const [ax, ay] = pts[0], [bx, by] = pts[pts.length - 1];
        const L = Math.hypot(bx - ax, by - ay) || 1;
        let md = -1, mi = 0;
        for (let k = 1; k < pts.length - 1; k++) {
            const d = L === 1 && ax === bx && ay === by ? Math.hypot(pts[k][0] - ax, pts[k][1] - ay) : Math.abs((bx - ax) * (ay - pts[k][1]) - (ax - pts[k][0]) * (by - ay)) / L;
            if (d > md) { md = d; mi = k; }
        }
        if (md <= tol) return [pts[0], pts[pts.length - 1]];
        return dp(pts.slice(0, mi + 1), tol).slice(0, -1).concat(dp(pts.slice(mi), tol));
    };
    const simplify = (r) => {
        if (!tolerance) return r;
        // split the ring at the vertex farthest from vertex 0 so both halves are open polylines
        let fi = 1, fd = -1;
        for (let k = 1; k < r.length; k++) { const d = Math.hypot(r[k][0] - r[0][0], r[k][1] - r[0][1]); if (d > fd) { fd = d; fi = k; } }
        const a = dp(r.slice(0, fi + 1), tolerance), b = dp(r.slice(fi).concat([r[0]]), tolerance);
        const s = a.slice(0, -1).concat(b.slice(0, -1));
        return s.length >= 3 && Math.abs(area2(s)) > 0 ? s : r;
    };
    return outers.map((o) => ({
        pixels: (o.a - o.holes.reduce((t, h) => t + Math.abs(h.a), 0)) / 2,
        rings: [simplify(o.outer)].concat(o.holes.map((h) => simplify(h.r))),
    }));
}

// Tolerance (in pixels) for straightening the traced outlines; 0 keeps the exact pixel edges (only collinear points are dropped).
const PLAN_SIMPLIFY_PX = 0;
// The designed cell as GeoJSON: one polygon (with holes) per connected block of planted pixels, traced from the design raster,
// plus the cell outline carrying the summary. Kept as a snapshot when the Edit step is
// drawn, because leaving the design clears the working data.
function buildDesignGeoJSON({ cover, treeHa, lostPct, target }) {
    const d = designState.data, ed = designState.edit;
    const [minLon, minLat, maxLon, maxLat] = d.bbox;
    const dLon = (maxLon - minLon) / d.W, dLat = (maxLat - minLat) / d.H;
    const r6 = (v) => Math.round(v * 1e6) / 1e6;
    const toLonLat = (ring) => { const c = ring.map(([x, y]) => [r6(minLon + x * dLon), r6(maxLat - y * dLat)]); c.push(c[0]); return c; };
    const cell = cellState.summary && cellState.summary.cell;
    const cid = cell && cell.id || null;
    const blocks = traceTreeBlocks(ed.trees, d.W, d.H, PLAN_SIMPLIFY_PX);
    const features = blocks.map((b, n) => ({
        type: 'Feature',
        properties: { kind: 'trees', cell: cid, block: n + 1, area_ha: Math.round(b.pixels * DESIGN_PIXEL_HA * 100) / 100 },
        geometry: { type: 'Polygon', coordinates: b.rings.map(toLonLat) },
    }));
    features.push({ type: 'Feature', properties: { kind: 'cell', cell: cid, tree_ha: treeHa, forest_cover_pct: cover, target_pct: Math.round(target), plantable_yield_given_up_pct: lostPct, pixel_m: 30, land_cover_source: d.landCover && d.landCover.source, land_cover_year: d.landCover && d.landCover.year }, geometry: { type: 'Polygon', coordinates: [cellState.ring] } });
    return { gj: { type: 'FeatureCollection', features }, name: `design_${cid || 'cell'}.geojson` };
}
// Downloads the last designed cell (the geospatial plan); false if no cell has been designed yet.
function downloadPlanGeoJSON() {
    const p = designState.plan;
    if (!p) return false;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(p.gj)], { type: 'application/geo+json' }));
    a.download = p.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return true;
}

// Painting on the map while the Edit step is open (drag-pan is suspended; hold the pointer down and move).
{
    const mapEl = map.getTargetElement();
    let painting = false, last = null, queued = false;
    const editing = () => designState.step === 'edit' && designState.edit && designState.data;
    const cellAt = (ev) => {
        const d = designState.data;
        const [lon, lat] = map.getCoordinateFromPixel(map.getEventPixel(ev));
        const [minLon, minLat, maxLon, maxLat] = d.bbox;
        const i = Math.floor(((lon - minLon) / (maxLon - minLon)) * d.W), j = Math.floor(((maxLat - lat) / (maxLat - minLat)) * d.H);
        return [i, j];
    };
    const stamp = (ci, cj) => {
        const d = designState.data, ed = designState.edit, r = ed.brush + 0.5;
        let changed = false;
        for (let j = Math.floor(cj - r); j <= Math.ceil(cj + r); j++) for (let i = Math.floor(ci - r); i <= Math.ceil(ci + r); i++) {
            if (i < 0 || j < 0 || i >= d.W || j >= d.H || (i - ci) ** 2 + (j - cj) ** 2 > r * r) continue;
            const k = j * d.W + i;
            if (ed.mode === 'add' ? (d.classes[k] === DC.PLANTABLE && !ed.trees[k]) : ed.trees[k]) { ed.trees[k] = ed.mode === 'add' ? 1 : 0; changed = true; }
        }
        return changed;
    };
    const paint = (ev) => {
        const [i, j] = cellAt(ev);
        let changed = false;
        const [pi, pj] = last || [i, j], n = Math.max(Math.abs(i - pi), Math.abs(j - pj), 1);
        for (let s = 1; s <= n; s++) changed = stamp(Math.round(pi + ((i - pi) * s) / n), Math.round(pj + ((j - pj) * s) / n)) || changed;
        last = [i, j];
        if (changed && !queued) { queued = true; requestAnimationFrame(() => { queued = false; if (editing()) { renderDesignLayer(); renderDesignPanel(); } }); }
    };
    window.addEventListener('pointerdown', (ev) => {
        if (!editing() || ev.button !== 0 || !ev.target.closest || !ev.target.closest('.ol-viewport') || ev.target.closest('.ol-control')) return;
        ev.stopPropagation(); ev.preventDefault();
        painting = true; last = null;
        paint(ev);
    }, true);
    window.addEventListener('pointermove', (ev) => { if (painting) { ev.stopPropagation(); paint(ev); } }, true);
    window.addEventListener('pointerup', () => { painting = false; last = null; }, true);
    const syncCursor = () => { mapEl.style.cursor = editing() ? 'crosshair' : ''; };
    setInterval(syncCursor, 300);
}

// While designing a cell, everything outside it is dimmed by the same "Dim outside farm" setting
// that fades the NDVI outside a selected farm (default 10%).
const designScrimSource = new VectorSource();
const designScrimLayer = new VectorLayer({
    source: designScrimSource,
    zIndex: OVERLAY_Z_INDEX + 0.1,
    style: () => new Style({ fill: new Fill({ color: `rgba(0, 0, 0, ${outsideDim})` }) }),
});
map.addLayer(designScrimLayer);
function setDesignScrim(ring) {
    designScrimSource.clear();
    // No darkening outside the cell any more: the base map has the same transparency everywhere.
    if (false && ring) designScrimSource.addFeature(new Feature(new Polygon([[[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]], ring])));
}

async function enterCellDesign() {
    await ensureCubes();
    const token = ++designState.token;
    setDesignScrim(cellState.ring);
    designState.data = null; designState.step = 'baseline'; designState.yield = null; designState.plant = null; designState.wind = null; designState.shelter = null; designState.edit = null; designState.showBy = {}; designState.show = designShowDefaults('baseline');
    renderDesignLayer();
    document.getElementById('ndvi-panel').classList.add('design-mode');
    renderDesignPanel();
    try {
        const data = await loadCellLandCover(cellState.ring);
        if (token !== designState.token) return;
        designState.data = data;
        renderDesignLayer();
        renderDesignPanel();
        if (cellState.summary) renderCellSummary(cellState.summary.cell, cellState.summary.forest);
    } catch (e) {
        console.error('Cell land cover failed:', e);
        if (token === designState.token) renderDesignPanel(`Could not read land cover: ${e && e.message || e}`);
    }
}
// The design hides the farm boundaries; they come back when it is left, so farms can be clicked again.
function restoreFarmsAfterDesign() {
    if (!designState.farmsHidden) return;
    designState.farmsHidden = false;
    const t = document.getElementById('farms-toggle');
    if (!t.checked) { t.checked = true; t.dispatchEvent(new Event('change')); }
}
function leaveCellDesign() {
    designState.token++;
    restoreFarmsAfterDesign();
    setDesignScrim(null);
    const had = !!designState.data;
    designState.data = null; designState.step = 'baseline'; designState.yield = null; designState.plant = null; designState.wind = null; designState.shelter = null; designState.edit = null; designState.showBy = {}; designState.show = designShowDefaults('baseline');
    renderDesignLayer();
    document.getElementById('ndvi-panel').classList.remove('design-mode');
    if (had && cellState.summary) renderCellSummary(cellState.summary.cell, cellState.summary.forest);
}
// The target is an input of the design: keep the read-outs in step with it.
// Redraw once the target stops changing (e.g. at the end of a drag on the optimum chart) rather than on every step.
let designTargetTimer = null;
document.getElementById('reforest-target').addEventListener('input', () => {
    if (!designState.data) return;
    clearTimeout(designTargetTimer);
    designTargetTimer = setTimeout(() => { if (designState.data) renderDesignPanel(); }, 150);
});

document.getElementById('cell-zoom-button').addEventListener('click', () => {
    if (!cellState.ring) return;
    cellState.zoomed = true; // drop the yellow wash now we're in the cell
    const farmsToggle = document.getElementById('farms-toggle'); // farm boundaries just get in the way of the design
    if (farmsToggle.checked) { farmsToggle.checked = false; farmsToggle.dispatchEvent(new Event('change')); designState.farmsHidden = true; }
    cellHighlightLayer.changed();
    agentSetRadio('cell-layer-none'); // the cell colourings (forest cover, reforestation target) are switched off for the design
    enterCellDesign();
    // Fill the free space to the right of the panel with the cell, ready for the next step
    // (the spatial reforestation design for it).
    const panel = document.getElementById('ndvi-panel').getBoundingClientRect();
    map.getView().fit(new Polygon([cellState.ring]).getExtent(), {
        padding: [50, 50, 50, Math.round(Math.min(panel.right + 40, window.innerWidth * 0.55))], maxZoom: 17, duration: 500,
    });
});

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
            (f) => (farmMatchesCrop(f) && f.getGeometry().intersectsCoordinate(coordinate) ? f : undefined));
    };
    map.on('singleclick', (event) => {
        const field = fieldAt(event.coordinate);
        if (field) selectFarmField(field);
        else if (gridSizeMeters) selectGridCell(event.coordinate);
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
        designScrimLayer.changed();
    });
    document.getElementById('ndvi-settings-layers').addEventListener('input', (event) => {
        const pct = Number(event.target.value);
        document.getElementById('ndvi-settings-layers-value').textContent = pct;
        designLayerOpacity = 1 - pct / 100;
        if (designState.layer) designState.layer.setOpacity(designLayerOpacity);
        if (shelterVecLayer) shelterVecLayer.setOpacity(designLayerOpacity);
    });
    document.getElementById('basemap-opacity').addEventListener('input', (event) => {
        basemapOpacity = Number(event.target.value) / 100;
        document.getElementById('basemap-opacity-value').textContent = event.target.value;
        applyBasemapOpacity();
    });
    document.getElementById('basemap-toggle').addEventListener('change', (event) => { basemapOn = event.target.checked; applyBasemapOpacity(); });
    // Clicking a slider's value resets it to its default (the markup's value attribute).
    for (const [sliderId, valueId] of [['ndvi-settings-cloud', 'ndvi-settings-cloud-value'], ['ndvi-settings-dim', 'ndvi-settings-dim-value'], ['ndvi-settings-layers', 'ndvi-settings-layers-value']]) {
        const slider = document.getElementById(sliderId), valueEl = document.getElementById(valueId);
        valueEl.classList.add('reset-value');
        valueEl.title = 'Click to reset to the default';
        valueEl.addEventListener('click', (ev) => {
            ev.preventDefault(); ev.stopPropagation();
            slider.value = slider.defaultValue;
            slider.dispatchEvent(new Event('input', { bubbles: true }));
            slider.dispatchEvent(new Event('change', { bubbles: true }));
        });
    }
    // The same for the Layers panel's opacity sliders: click the percentage to put the slider back to its default.
    for (const id of ['basemap', 'farms', 'grid', 'nlcd', 'cube']) {
        const slider = document.getElementById(`${id}-opacity`), valueEl = document.getElementById(`${id}-opacity-value`);
        if (!slider || !valueEl) continue;
        valueEl.classList.add('reset-value');
        valueEl.title = 'Click to reset to the default';
        valueEl.addEventListener('click', (ev) => {
            ev.preventDefault(); ev.stopPropagation();
            slider.value = slider.defaultValue;
            slider.dispatchEvent(new Event('input', { bubbles: true }));
            slider.dispatchEvent(new Event('change', { bubbles: true }));
        });
    }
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
    // Year colour scheme: a dropdown of the ramps plus a strip previewing the chosen one.
    const rampSelect = document.getElementById('ndvi-settings-year-ramp');
    // The ramps plus "By NDVI value" (each point coloured by its own NDVI, which used to be
    // the separate Line color setting).
    rampSelect.innerHTML = Object.entries(YEAR_RAMPS).map(([key, r]) => `<option value="${key}">${r.label}</option>`).join('')
        + '<option value="ndvi">By NDVI value</option>';
    rampSelect.value = chartConfig.colorMode === 'ndvi' ? 'ndvi' : chartConfig.yearRamp;
    // The native <select> popup is placed by the browser and, near the bottom of the window,
    // opens clipped so the later options need scrolling. This is a small custom menu in its
    // place (the select stays as the state holder): it opens upward or downward, wherever all
    // the options fit.
    const rampButton = document.createElement('button');
    rampButton.type = 'button'; rampButton.id = 'ndvi-ramp-button';
    rampSelect.after(rampButton);
    rampSelect.hidden = true;
    const rampMenu = document.createElement('div');
    rampMenu.id = 'ndvi-ramp-menu'; rampMenu.hidden = true; rampMenu.setAttribute('role', 'listbox');
    document.body.appendChild(rampMenu);
    const syncRampButton = () => { rampButton.textContent = rampSelect.options[rampSelect.selectedIndex].text; };
    const closeRampMenu = () => { rampMenu.hidden = true; };
    rampButton.addEventListener('click', (event) => {
        event.stopPropagation();
        if (!rampMenu.hidden) { closeRampMenu(); return; }
        rampMenu.innerHTML = [...rampSelect.options].map((o) =>
            `<div class="ramp-item${o.value === rampSelect.value ? ' sel' : ''}" role="option" data-value="${o.value}">${o.text}</div>`).join('');
        rampMenu.hidden = false;
        const b = rampButton.getBoundingClientRect(), mh = rampMenu.offsetHeight;
        const below = window.innerHeight - b.bottom - 8, above = b.top - 8;
        rampMenu.style.left = `${b.left}px`;
        rampMenu.style.minWidth = `${b.width}px`;
        rampMenu.style.top = `${mh <= below || below >= above ? b.bottom + 2 : b.top - mh - 2}px`;
    });
    rampMenu.addEventListener('click', (event) => {
        const item = event.target.closest('.ramp-item');
        if (!item) return;
        rampSelect.value = item.dataset.value;
        rampSelect.dispatchEvent(new Event('change'));
        closeRampMenu();
    });
    document.addEventListener('click', closeRampMenu);
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeRampMenu(); });
    syncRampButton();
    rampSelect.addEventListener('change', syncRampButton);
    rampSelect.addEventListener('change', () => {
        if (rampSelect.value === 'ndvi') {
            chartConfig.colorMode = 'ndvi';
        } else {
            chartConfig.colorMode = 'year';
            chartConfig.yearRamp = rampSelect.value;
        }
        applyViewMode(); // redraws the chart and legend with the new colours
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
    // Small pop-up with the date and NDVI value of the hovered time-series point.    // Pointing at a marker shows its date and value in the line above the chart (a pop-up would cover the other markers).
    const HINT = 'Click a marker to load that date\'s imagery';
    const setHint = (text) => { const el = document.querySelector('#ndvi-panel-body .ndvi-chart-hint span'); if (el) el.textContent = text; };
    document.getElementById('ndvi-panel-body').addEventListener('mouseover', (event) => {
        const el = event.target.closest('.ndvi-marker, .ndvi-marker-hit');
        const d = el && currentAnalysis && currentAnalysis.observations[Number(el.dataset.index)];
        if (!d || !Number.isFinite(d.ndvi)) { setHint(HINT); return; }
        setHint(`${d.date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })} \u00b7 NDVI ${d.ndvi.toFixed(3)}`);
    });
    document.getElementById('ndvi-panel-body').addEventListener('mouseout', (event) => {
        if (event.target.closest('.ndvi-marker, .ndvi-marker-hit')) setHint(HINT);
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
// one is chosen), y = the field's yield proxy (peak NDVI).
const ycState = { points: [], cells: 0, skipped: 0, pending: 0, run: 0, failedAreas: 0, lastError: '' };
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

// ---- Background precomputation ---------------------------------------------------
// Everything the chart needs is computed in the background once the NDVI cube is in:
// all farm fields are read, their yield proxies computed, then each field's grid-cell
// forest cover worked out for every grid choice (BLM sections, 1 km, 2 km). The chart
// itself only reads these results.
const precompute = { text: '', promise: null, forest: null };
const forestByGrid = {}; // grid size (m) -> { values: Map(farmKey -> forest share | null), failedAreas, lastError, cells }

async function waitForYields() {
    while (farmSource.getFeatures().some((f) => f.get('yieldValue') === undefined)) {
        const all = farmSource.getFeatures();
        precompute.text = `Calculating yield proxies\u2026 ${all.filter((f) => f.get('yieldValue') !== undefined).length} of ${all.length} farms`;
        await new Promise((r) => setTimeout(r, 300));
    }
}

function ringAreaHa(ring, toUtm) {
    const p = ring.map((c) => toUtm.forward(c));
    let a = 0;
    for (let i = 0; i < p.length - 1; i++) a += p[i][0] * p[i + 1][1] - p[i + 1][0] * p[i][1];
    return Math.abs(a) / 2 / 1e4;
}

async function ensureFarmForest(size) {
    const entry = forestByGrid[size] ??= { values: new globalThis.Map(), cellOfFarm: new globalThis.Map(), cellHa: new globalThis.Map(), failedAreas: 0, lastError: '', cells: 0 };
    const farms = farmSource.getFeatures().filter((f) => typeof f.get('yieldValue') === 'number' && !entry.values.has(farmKey(f)));
    if (!farms.length) return entry;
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
    let done = 0;
    for (const b of bins.values()) {
        precompute.text = `Reading forest cover\u2026 ${done} of ${farms.length} farms`;
        try {
            const cellRings = new globalThis.Map(); // cell key -> ring
            const cellOf = new globalThis.Map();    // farm item -> cell key
            if (size === SECTION_M) {
                const pad = 0.02;
                const rings = await fetchSurveySections([b.w - pad, b.s - pad, b.e + pad, b.n + pad]);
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
                        cellRings.set(key, [[c, r], [c + 1, r], [c + 1, r + 1], [c, r + 1], [c, r]].map(([cx, cy]) => toUtm.inverse([cx * size, cy * size])));
                    }
                    cellOf.set(item, key);
                }
            }
            const keys = [...cellRings.keys()];
            const fractions = keys.length ? await forestFractionsForCells(keys.map((k) => cellRings.get(k))) : [];
            const frac = new globalThis.Map(keys.map((k, i) => [k, fractions[i]]));
            entry.cells += keys.length;
            for (const item of b.farms) {
                const v = frac.get(cellOf.get(item));
                entry.values.set(farmKey(item.f), v === undefined ? null : v);
                const ck = cellOf.get(item);
                if (ck !== undefined) { // remember which grid cell (and how big) each farm sits in, for the production chart
                    const ring = cellRings.get(ck);
                    const gid = size === SECTION_M ? String(ring.id || ring[0].join(',')) : ck;
                    entry.cellOfFarm.set(farmKey(item.f), gid);
                    if (!entry.cellHa.has(gid)) entry.cellHa.set(gid, size === SECTION_M ? ringAreaHa(ring, toUtm) : size * size / 1e4);
                }
            }
        } catch (err) {
            console.error('Forest cover precompute: area failed', err);
            entry.failedAreas++; entry.lastError = String(err && err.message || err);
            // not stored, so a later call retries these fields
        }
        done += b.farms.length;
    }
    return entry;
}

// Whole pipeline, run once per session (restarted if it failed or sign-out cleared the fields).
function precomputeAll() {
    if (!precompute.promise) {
        precompute.promise = (async () => {
            precompute.text = 'Loading all farms\u2026';
            await loadAllFarms();
            await computeYieldForLoadedFields(null);
            await waitForYields();
            // Yields are ready: the chart can open now; it shows its progress while forest cover finishes.
            document.getElementById('yield-chart-button').disabled = false;
            // Forest cover (slow, external land-cover and survey services) carries on in the background: the
            // setup dialog must not wait for it, or one stalled request leaves the app stuck on "100%".
            precompute.forest = (async () => {
                await ensureFarmForest(gridSizeMeters || SECTION_M); // only the grid size that was chosen
            })().catch((e) => console.error('Forest cover precompute failed:', e)).finally(() => { precompute.text = ''; });
        })().catch((e) => { precompute.promise = null; precompute.text = ''; throw e; });
    }
    return precompute.promise;
}

// Reads forest cover for any farm that has a yield but no forest cover yet, without waiting for the chart to be opened.
// Queued behind any read already running so two passes never fetch the same farms twice.
function prefetchForestCover() {
    precomputeAll().then(() => {
        const prev = precompute.forest;
        precompute.forest = (async () => {
            if (prev) await prev;
            await ensureFarmForest(gridSizeMeters || SECTION_M); // only the grid size that was chosen
        })().catch((e) => console.error('Forest cover precompute failed:', e)).finally(() => { precompute.text = ''; ycRedrawIfOpen(); });
    }).catch((e) => console.error('Forest cover precompute failed:', e));
}

// Indicative conversion of the yield proxy (peak NDVI) to tonnes per hectare: a straight line between two points
// (by default NDVI 0.60 = 1 t/ha to NDVI 0.95 = 5 t/ha). Not calibrated; replace with ground data later.
function ndviToTonnes(ndvi) {
    // Growing-season metrics: in proportion to the metric, the average farm being 3 t/ha (a placeholder, used where tonnes are needed).
    if (isIndexMetric()) return yieldScale.mean > 0 ? (3 * ndvi) / yieldScale.mean : 0;
    const { ndviLow, ndviHigh, tLow, tHigh } = CONSTANTS;
    // The area metric is not an NDVI: stretch its range among the fields onto the same NDVI range first.
    if (yieldSourceMode === 'satellite' && yieldMetricKey === 'area' && yieldScale.hi > yieldScale.lo) ndvi = ndviLow + (ndvi - yieldScale.lo) / (yieldScale.hi - yieldScale.lo) * (ndviHigh - ndviLow);
    return tLow + (tHigh - tLow) * (ndvi - ndviLow) / (ndviHigh - ndviLow);
}

// A farm's yield proxy in t/ha: a measured yield already is; a satellite value is converted.
function tonnesPerHa(v) { return yieldSourceMode === 'measured' ? v : ndviToTonnes(v); }
// What the yield and production charts plot: t/ha and t/km2, or for the growing-season metrics a productivity index.
function chartYield(v) { return isIndexMetric() ? (100 * v) / yieldScale.mean : tonnesPerHa(v); }
const productionFactor = () => (isIndexMetric() ? 1 : 100); // t/ha x 100 ha/km2; an index stays an index

function yieldForestPoints(size) {
    const entry = forestByGrid[size];
    const points = [];
    let skipped = 0;
    for (const f of farmSource.getFeatures()) {
        if (!farmMatchesCrop(f)) continue;
        const v = f.get('yieldValue');
        if (typeof v !== 'number') continue;
        const forest = entry && entry.values.get(farmKey(f));
        if (forest === undefined || forest === null) { skipped++; continue; }
        points.push({ forest, ndvi: v, value: chartYield(v), name: f.get('FARM_NAME'), id: f.get('FIELD_ID'), feature: f, features: [f] });
    }
    Object.assign(ycState, {
        points, skipped, cells: entry ? new Set(points.map((p) => entry.cellOfFarm.get(farmKey(p.feature)))).size : 0,
        failedAreas: entry ? entry.failedAreas : 0, lastError: entry ? entry.lastError : '',
    });
}

// Total-production view: one point per grid cell. Production index = the cell's mean yield proxy
// converted to t/ha, x 100 ha/km2 x the non-forest share. Unit: t/km2 (cell size cancels out).
// The farms of the chosen crop grouped by the grid cell they sit in, with each cell's area-weighted mean yield proxy.
function cellGroups(size) {
    const entry = forestByGrid[size];
    const groups = new globalThis.Map();
    for (const f of farmSource.getFeatures()) {
        if (!farmMatchesCrop(f)) continue;
        const v = f.get('yieldValue');
        if (typeof v !== 'number' || !entry) continue;
        const forest = entry.values.get(farmKey(f)), gid = entry.cellOfFarm.get(farmKey(f));
        if (typeof forest !== 'number' || gid === undefined) continue;
        const g = groups.get(gid) || { gid, forest, ha: entry.cellHa.get(gid), sumW: 0, sumWV: 0, features: [] };
        const w = Number(f.get('ACRES')) > 0 ? Number(f.get('ACRES')) : 1;
        g.sumW += w; g.sumWV += w * v; g.features.push(f);
        groups.set(gid, g);
    }
    return groups;
}
// The one yield-versus-natural-cover relationship: a straight line (least squares) through the grid cells' mean yields, t/ha
// against cover as a 0-1 share. Returns [intercept, slope, 0]. The yield chart draws the line; the production chart draws the same
// line times 100 x (1 - cover), which is where its curve comes from, so the two always agree.
function yieldCurveFit(size) {
    const cells = [...cellGroups(size).values()];
    if (cells.length < 3) return null;
    const xs = cells.map((g) => g.forest), ys = cells.map((g) => chartYield(g.sumWV / g.sumW));
    const n = xs.length, mx = xs.reduce((a, v) => a + v, 0) / n, my = ys.reduce((a, v) => a + v, 0) / n;
    let sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) { sxx += (xs[i] - mx) ** 2; sxy += (xs[i] - mx) * (ys[i] - my); }
    if (!(sxx > 0)) return null;
    const slope = sxy / sxx;
    return [my - slope * mx, slope, 0];
}
function productionPoints(size) {
    const groups = cellGroups(size);
    // Tonnes per km2 (1 km2 = 100 ha), so cells of different size (BLM sections are about 2.6 km2)
    // are directly comparable: mean yield (t/ha) x 100 x non-forest share.
    ycState.points = [...groups.values()].map((g) => ({
        forest: g.forest, ndvi: g.sumWV / g.sumW, value: chartYield(g.sumWV / g.sumW) * productionFactor() * (1 - g.forest),
        name: `Cell ${String(g.gid).slice(-5)}`, id: `${g.features.length} farm${g.features.length === 1 ? '' : 's'}`,
        feature: g.features[0], features: g.features, ha: g.ha,
    }));
    ycState.skipped = 0; ycState.cells = groups.size;
}
function refreshYieldChartPoints() {
    const size = gridSizeMeters || SECTION_M;
    if (ycState.mode === 'yield') yieldForestPoints(size); else productionPoints(size); // the optimum view fades out the production points
    if (ycState.mode === 'optimum') ycState.hit = [];
}

// Transition between the production scatter and the optimum view: first the points fade away,
// then the axes and trend line cross-fade into the idealised curve (and the reverse going back).
let ycAnim = null;
function ycTransition(toOptimum) {
    if (ycAnim) ycAnim.cancelled = true;
    const anim = ycAnim = { cancelled: false };
    ycState.hit = []; ycState.hover = null; ycTip.hidden = true;
    drawYieldChart(); // updates the title, buttons and note (frames are drawn below)
    const A = document.createElement('canvas'), B = document.createElement('canvas');
    const t0 = performance.now(), dur = 500, split = 0.4;
    const frame = (now) => {
        if (anim.cancelled) return;
        const p = Math.min(1, (now - t0) / dur);
        const q = toOptimum ? p : 1 - p; // 0 = scatter, 1 = optimum view
        const pointAlpha = 1 - Math.min(1, q / split);
        const optAlpha = q < split ? 0 : (q - split) / (1 - split);
        drawPointsChart(A, pointAlpha);
        drawOptimumChart(B);
        const ctx = ycCanvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ycCanvas.width = A.width; ycCanvas.height = A.height;
        ctx.globalAlpha = 1 - optAlpha; ctx.drawImage(A, 0, 0);
        ctx.globalAlpha = optAlpha; ctx.drawImage(B, 0, 0);
        ctx.globalAlpha = 1;
        if (p < 1) requestAnimationFrame(frame);
        else { ycAnim = null; drawYieldChart(); }
    };
    requestAnimationFrame(frame);
}

// Third step: an idealised total-production curve (illustrative data, NE USA wheat) with its
// optimum natural vegetation cover marked. The real workflow will derive this from the fitted data.
// The optimum is whatever the Optimum box in the optimizer dialog says.
function optimumPct() { return Math.min(95, Math.max(5, reforestTarget())); }
function idealProduction(x) { // relative production (0-100) at x % natural vegetation
    const o = optimumPct();
    if (x <= o) return 40 + 60 * (1 - ((o - x) / o) ** 2);
    return 100 * (1 - ((x - o) / (100 - o)) ** 1.6);
}
// The marker for the farm being pointed at: a coloured dot laid over the canvas.
const ycPulse = document.createElement('div');
ycPulse.id = 'yc-pulse'; ycPulse.hidden = true;
function ycShowPulse(x, y) {
    if (!ycPulse.parentElement) ycCanvas.parentElement.appendChild(ycPulse);
    ycPulse.style.left = `${ycCanvas.offsetLeft + x}px`;
    ycPulse.style.top = `${ycCanvas.offsetTop + y}px`;
    ycPulse.hidden = false;
}
function drawOptimumChart(cv = ycCanvas) {
    const dpr = window.devicePixelRatio || 1;
    const cssW = ycCanvas.clientWidth, cssH = ycCanvas.clientHeight;
    cv.width = cssW * dpr; cv.height = cssH * dpr;
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    if (cv === ycCanvas) ycState.hit = [];
    const OPTIMUM_PCT = optimumPct();
    const L = 54, R = 18, T = 12, B = 46;
    const px = (x) => L + (x / 100) * (cssW - L - R);
    const py = (y) => T + (1 - y / 125) * (cssH - T - B);
    ctx.font = '10px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillStyle = '#666'; ctx.strokeStyle = '#e6e6e6'; ctx.lineWidth = 1;
    for (let x = 0; x <= 100; x += 20) {
        ctx.beginPath(); ctx.moveTo(px(x), T); ctx.lineTo(px(x), cssH - B); ctx.stroke();
        ctx.textAlign = 'center'; ctx.fillText(`${x}%`, px(x), cssH - B + 15);
    }
    for (let y = 0; y <= 100; y += 25) {
        ctx.beginPath(); ctx.moveTo(L, py(y)); ctx.lineTo(cssW - R, py(y)); ctx.stroke();
        ctx.textAlign = 'right'; ctx.fillText(String(y), L - 6, py(y) + 4);
    }
    ctx.fillStyle = '#333'; ctx.textAlign = 'center';
    ctx.fillText('Natural vegetation cover (%)', L + (cssW - L - R) / 2, cssH - 13);
    ctx.save(); ctx.translate(11, T + (cssH - T - B) / 2); ctx.rotate(-Math.PI / 2);
    ctx.fillText('Total production (relative)', 0, 0); ctx.restore();
    // Zones either side of the optimum, in the same colours as the reforestation layer on the map:
    // left = reforest (green), right = deforest (orange).
    const GREEN = '#2e6b4f';
    const zx = px(OPTIMUM_PCT), zt = py(125), zb = py(0);
    ctx.fillStyle = 'rgba(35, 139, 69, 0.10)'; ctx.fillRect(px(0), zt, zx - px(0), zb - zt);
    ctx.fillStyle = 'rgba(217, 72, 1, 0.09)'; ctx.fillRect(zx, zt, px(100) - zx, zb - zt);
    ctx.font = '500 10px -apple-system, BlinkMacSystemFont, sans-serif'; ctx.textAlign = 'center';
    if (zx - px(0) > 70) { ctx.fillStyle = '#1e7a3c'; ctx.fillText('Reforest', (px(0) + zx) / 2, zb - 7); }
    if (px(100) - zx > 80) { ctx.fillStyle = '#b8470f'; ctx.fillText('Deforest', (zx + px(100)) / 2, zb - 7); }
    ctx.strokeStyle = GREEN; ctx.lineWidth = 1.2; ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let x = 0; x <= 100; x += 1) { const X = px(x), Y = py(idealProduction(x)); if (x === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y); }
    ctx.stroke();
    // The optimum: a faint dotted guide down to the axis, a ringed marker on the peak, and a small pill label above it.
    const ox = px(OPTIMUM_PCT), oy = py(100);
    ctx.strokeStyle = 'rgba(46, 107, 79, 0.45)'; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
    ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(ox, cssH - B); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = 'white'; ctx.strokeStyle = GREEN; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.arc(ox, oy, ycState.optDrag ? 4.5 : 3.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    // Small arrows either side of the marker: it can be dragged left and right.
    ctx.fillStyle = GREEN;
    for (const d of [-1, 1]) {
        const bx = ox + d * 9, tipx = ox + d * 14;
        ctx.beginPath(); ctx.moveTo(tipx, oy); ctx.lineTo(bx, oy - 3.5); ctx.lineTo(bx, oy + 3.5); ctx.closePath(); ctx.fill();
    }
    // Plain, muted label (no pill) so it doesn't compete with the curve.
    ctx.font = '500 10px -apple-system, BlinkMacSystemFont, sans-serif';
    const text = `Optimum ${OPTIMUM_PCT}%`, tw = ctx.measureText(text).width;
    const lx = Math.min(Math.max(ox, L + tw / 2), cssW - R - tw / 2);
    ctx.fillStyle = '#4d7a63'; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(text, lx, oy - 10);
    if (cv === ycCanvas) ycState.optHandle = { x: ox, y: oy, L, w: cssW - L - R };
    // The farm hovered on the map: on the curve at the natural vegetation cover of its grid cell.
    const farm = cv === ycCanvas ? ycState.mapFarm : null;
    const forest = farm ? forestByGrid[gridSizeMeters || SECTION_M]?.values.get(farmKey(farm)) : undefined;
    if (typeof forest === 'number') {
        const pct = forest * 100, fx = px(pct), fy = py(idealProduction(pct));
        ctx.strokeStyle = 'rgba(44, 74, 110, 0.5)'; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
        ctx.beginPath(); ctx.moveTo(fx, fy); ctx.lineTo(fx, cssH - B); ctx.stroke(); ctx.setLineDash([]);
        ycShowPulse(fx, fy);
        const label = `This farm: ${Math.round(pct)}% veg.`;
        ctx.font = '600 10px -apple-system, BlinkMacSystemFont, sans-serif'; ctx.textAlign = 'center';
        const half = ctx.measureText(label).width / 2;
        const tx = Math.min(Math.max(fx, L + half + 2), cssW - R - half);
        ctx.strokeStyle = 'white'; ctx.lineWidth = 3; ctx.strokeText(label, tx, fy + 20);
        ctx.fillStyle = '#2c4a6e'; ctx.fillText(label, tx, fy + 20);
    }
    ctx.textBaseline = 'alphabetic';
    if (cv !== ycCanvas) return;
    ycNote.textContent = `Idealised curve for NE USA wheat (illustrative data)`;
    ycNote.title = 'Illustrative only: in the workflow this optimum is derived from the fitted total production vs natural vegetation cover data. The optimum is the value in the Optimum box.';
}

function drawYieldChart() {
    ycPulse.hidden = true; // whichever chart draws next puts it back
    const opt = ycState.mode === 'optimum';
    document.getElementById('yield-chart-crop-name').textContent = farmCropFilter || 'All crops';
    document.getElementById('yield-chart-opt').style.visibility = opt ? 'visible' : 'hidden'; // a modelling input, only relevant on the optimum step (hidden, not removed, so the layout doesn't shift)
    const order = ['yield', 'production', 'optimum'], cur = order.indexOf(ycState.mode);
    document.querySelectorAll('#yield-chart-steps .yc-step').forEach((b) => {
        const k = order.indexOf(b.dataset.mode);
        b.classList.toggle('active', k === cur);
        b.classList.toggle('done', k < cur);
    });
    document.querySelectorAll('#yield-chart-steps .yc-link').forEach((l, k) => l.classList.toggle('done', k < cur)); // link k joins step k and k+1
    if (ycAnim) return; // the transition draws its own frames
    if (opt) { updateYieldStats(); drawOptimumChart(); } else drawPointsChart(ycCanvas, 1);
}

// The stats line (farms with yield data, grid cells) and its tooltip; shared by the yield, production and optimum tabs.
function updateYieldStats() {
    const pts = ycState.points, prod = ycState.mode !== 'yield';
    const label = gridSizeMeters === 1000 ? '1 km' : gridSizeMeters === 2000 ? '2 km' : 'BLM section';
    const allLoaded = filteredFarms();
    const outsideN = allLoaded.filter((f) => f.get('yieldOutside')).length;
    const loaded = allLoaded.filter((f) => !f.get('yieldOutside')); // farms with NDVI pixels under them
    const noYield = loaded.filter((f) => f.get('yieldValue') === null).length;
    document.getElementById('yc-stat-farms').textContent = `${pts.reduce((a, p) => a + p.features.length, 0)} of ${filteredFarms().length || totalFarmsInFile || loaded.length}`; // of the farms of the chosen crop
    document.getElementById('yc-stat-cells').textContent = String(ycState.cells) + (ycState.failedAreas ? ' (some areas failed)' : '');
    ycNote.textContent = '';
    // Detail stays out of the way, in the tooltip.
    document.getElementById('yield-chart-stats').title = [
        `${label} cells`,
        totalFarmsInFile ? `${loaded.length} of the ${totalFarmsInFile} farms in the file lie inside the NDVI cube` : '',
        isIndexMetric() ? 'Productivity index: 100 is the average farm, in proportion to the metric. Not calibrated to tonnes.' : prod ? 'Total production per km\u00b2 = mean yield (t/ha) \u00d7 100 ha/km\u00b2 \u00d7 (1 \u2212 natural vegetation share). Per km\u00b2 so BLM sections (about 2.6 km\u00b2) and 1 km / 2 km cells are comparable.' : '',
        isIndexMetric() ? '' : yieldSourceMode === 'measured' ? `Yield is measured (${measuredField}), converted to metric tonnes per hectare.` : yieldMetricKey === 'area' ? `Yield t/ha is indicative: ${yieldMetricDef().chip} (the lowest farm value = ${CONSTANTS.tLow} t/ha, the highest = ${CONSTANTS.tHigh} t/ha, not calibrated).` : `Yield t/ha is indicative: ${yieldMetricDef().chip} ${CONSTANTS.ndviLow.toFixed(2)} = ${CONSTANTS.tLow} t/ha, ${CONSTANTS.ndviHigh.toFixed(2)} = ${CONSTANTS.tHigh} t/ha (not calibrated).`,
        noYield ? (yieldSourceMode === 'measured' ? `${noYield} farms have no measured yield and are not counted` : `${noYield} farms inside the cube have no usable NDVI (every scene cloud-masked at the current cloud threshold)`) : '',
        outsideN ? `${outsideN} loaded farms lie outside the NDVI cube and are not counted` : '',
        ycState.skipped ? `${ycState.skipped} skipped (no cell or land-cover data)` : '',
        ycState.failedAreas ? `${ycState.failedAreas} area(s) failed: ${ycState.lastError}` : '',
        ycState.pending ? `${ycState.pending} loaded farms have no yield yet` : '',
    ].filter(Boolean).join('\n');
}

// Yield-vs-forest or total-production scatter (also the first half of the transition to the optimum view).
function drawPointsChart(cv, pointAlpha) {
    const prod = ycState.mode !== 'yield';
    const dpr = window.devicePixelRatio || 1;
    const cssW = ycCanvas.clientWidth, cssH = ycCanvas.clientHeight;
    cv.width = cssW * dpr; cv.height = cssH * dpr;
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const L = 54, R = 18, T = 10, B = 46;
    const pts = ycState.points.map((p) => ({ ...p, y: p.value, x: p.forest * 100 }));
    const niceStep = (raw) => { const mag = 10 ** Math.floor(Math.log10(raw)); return [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw - 1e-12); };
    let y0 = 0, y1 = 1, step = 0.2;
    if (pts.length) {
        const ys = pts.map((p) => p.y), lo = Math.min(...ys), hi = Math.max(...ys);
        if (prod) { step = niceStep(hi / 4 || 1); y1 = Math.ceil(hi / step) * step || step; }
        else {
            const span = Math.max(hi - lo, 0.4);
            step = niceStep(span / 4);
            y0 = Math.max(0, Math.floor((lo - span * 0.1) / step) * step);
            y1 = Math.ceil((hi + span * 0.1) / step) * step;
        }
    }
    const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
    const px = (x) => L + (x / 100) * (cssW - L - R);
    const py = (y) => T + (1 - (y - y0) / (y1 - y0)) * (cssH - T - B);
    ctx.font = '10px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillStyle = '#666'; ctx.strokeStyle = '#e6e6e6'; ctx.lineWidth = 1;
    for (let x = 0; x <= 100; x += 20) {
        ctx.beginPath(); ctx.moveTo(px(x), T); ctx.lineTo(px(x), cssH - B); ctx.stroke();
        ctx.textAlign = 'center'; ctx.fillText(`${x}%`, px(x), cssH - B + 15);
    }
    for (let y = Math.ceil(y0 / step - 1e-9) * step; y <= y1 + 1e-9; y += step) {
        ctx.beginPath(); ctx.moveTo(L, py(y)); ctx.lineTo(cssW - R, py(y)); ctx.stroke();
        ctx.textAlign = 'right'; ctx.fillText(y.toFixed(decimals), L - 6, py(y) + 4);
    }
    ctx.fillStyle = '#333'; ctx.textAlign = 'center';
    ctx.fillText('Natural vegetation cover (%)', L + (cssW - L - R) / 2, cssH - 13);
    ctx.save(); ctx.translate(11, T + (cssH - T - B) / 2); ctx.rotate(-Math.PI / 2);
    ctx.fillText(isIndexMetric() ? (prod ? 'Production index' : 'Productivity index') : prod ? 'Total production (t/km\u00b2)' : 'Yield (t/ha)', 0, 0); ctx.restore();
    ctx.fillStyle = 'rgba(44, 74, 110, 0.45)';
    const hit = pts.map((p) => ({ cx: px(p.x), cy: py(p.y), p }));
    if (cv === ycCanvas) ycState.hit = hit;
    ctx.save(); ctx.globalAlpha = pointAlpha;
    for (const p of pts) { ctx.beginPath(); ctx.arc(px(p.x), py(p.y), 3, 0, Math.PI * 2); ctx.fill(); }
    let ringedPoint = null;
    const sel = selectedFarmFeature && ycState.hit.find((h) => h.p.features.includes(selectedFarmFeature));
    if (sel && (!ycState.hover || ycState.hover.features !== sel.p.features)) {
        ctx.fillStyle = '#d9541e'; ctx.strokeStyle = 'white'; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(sel.cx, sel.cy, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }
    if (ycState.hover) {
        const hv = ycState.hit.find((h) => h.p.features === ycState.hover.features);
        if (hv) ringedPoint = hv;
    }
    ctx.restore();
    // One relationship for both charts: a straight line through the grid cells' mean yields. The yield chart draws the line;
    // the production chart draws it times 100 x (1 - natural cover), which bends it into a curve.
    if (pts.length >= 3) {
        const fit = yieldCurveFit(gridSizeMeters || SECTION_M);
        if (fit) {
            const xa = Math.min(...pts.map((p) => p.x)), xb = Math.max(...pts.map((p) => p.x));
            ctx.strokeStyle = '#d9541e'; ctx.lineWidth = 1.3;
            ctx.beginPath();
            for (let k = 0; k <= 60; k++) {
                const x = xa + (xb - xa) * k / 60, u = x / 100;
                const yv = fit[0] + fit[1] * u + fit[2] * u * u;
                const X = px(x), Y = py(prod ? yv * productionFactor() * (1 - u) : yv);
                if (k) ctx.lineTo(X, Y); else ctx.moveTo(X, Y);
            }
            ctx.stroke();
        }
    }
    if (ringedPoint && cv === ycCanvas) ycShowPulse(ringedPoint.cx, ringedPoint.cy);
    if (cv !== ycCanvas) return;
    updateYieldStats();
}

// Crop filter selector (left panel): lists the main crop types found in the loaded fields.
function fillYieldChartCrops() {
    const sel = document.getElementById('farm-crop-filter');
    const crops = [...new Set(farmSource.getFeatures().map(farmMainCrop).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b));
    sel.innerHTML = '<option value="">All crops</option>' + crops.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    sel.value = crops.includes(farmCropFilter) ? farmCropFilter : '';
}
{
    let t = null;
    farmSource.on('addfeature', () => { clearTimeout(t); t = setTimeout(fillYieldChartCrops, 200); });
    document.getElementById('farm-crop-filter').addEventListener('change', (e) => {
        farmCropFilter = e.target.value;
        if (selectedFarmFeature && !farmMatchesCrop(selectedFarmFeature)) clearSelection();
        updateYieldDomain();
        farmLayer.changed();
        if (!ycDialog.hidden) {
            refreshYieldChartPoints();
            ycState.hover = null;
            drawYieldChart();
        }
    });
}

async function openYieldChart() {
    await ensureCubes();
    ycDialog.hidden = false;
    ycDialog.classList.add('loading'); // just the progress text until the data is ready
    ycState.mode = 'yield'; // the tool opens on its Yield tab
    ycState.mapFarm = null;
    fillYieldChartCrops();
    const run = ++ycState.run;
    ycState.points = []; ycState.cells = 0; ycState.skipped = 0; ycState.failedAreas = 0; ycState.lastError = '';
    drawYieldChart();
    // Normally everything is already computed; if the background work is still going,
    // show its progress and fill the chart in when it finishes.
    ycNote.textContent = precompute.text || 'Preparing\u2026';
    const ticker = setInterval(() => { if (precompute.text && run === ycState.run) ycNote.textContent = precompute.text; }, 300);
    try {
        await precomputeAll();
        if (precompute.forest) await precompute.forest; // the background forest-cover reading (progress shows in the note)
        const size = gridSizeMeters || SECTION_M;
        await ensureFarmForest(size); // no-op once precomputed; retries any area that failed
        if (run !== ycState.run) return;
        fillYieldChartCrops();
        refreshYieldChartPoints();
        ycState.pending = filteredFarms().filter((f) => f.get('yieldValue') === undefined).length;
        ycDialog.classList.remove('loading');
        drawYieldChart();
    } catch (e) {
        console.error('Yield chart failed:', e);
        if (run === ycState.run) ycNote.textContent = `Could not build the chart: ${e && e.message || e}`;
    } finally {
        clearInterval(ticker);
    }
}
const ycTip = document.getElementById('yield-chart-tip');
function ycPointAt(event) {
    const rect = ycCanvas.getBoundingClientRect();
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    let best = null, bestD = 8; // px
    for (const h of ycState.hit || []) {
        const d = Math.hypot(h.cx - x, h.cy - y);
        if (d <= bestD) { best = h; bestD = d; }
    }
    return best;
}
// Highlight one chart point (h = a hit from ycState.hit, or null) and show its tooltip.
function ycApplyHover(h, showTip = true) {
    const prev = ycState.hover;
    ycState.hover = h ? h.p : null;
    ycCanvas.style.cursor = h && showTip ? 'pointer' : '';
    if (h && showTip) {
        const { name, id, value, forest } = h.p;
        const val = isIndexMetric() ? `${ycState.mode === 'production' ? 'Production' : 'Productivity'} index ${Math.round(value)}` : ycState.mode === 'production' ? `${Math.round(value)} t/km\u00b2` : `${value.toFixed(2)} t/ha`;
        // Title largest; the ID line and the value line share one smaller size (muted vs normal colour).
        ycTip.innerHTML = `<div style="font-size:13px">${escapeHtml(String(name || 'Unnamed farm'))}</div>`
            + (id ? `<div style="font-weight:400;font-size:11px;color:#888;margin-top:3px">${escapeHtml(String(id))}</div>` : '')
            + `<div style="font-weight:400;font-size:11px;color:#444;margin-top:6px">${val} \u00b7 ${Math.round(forest * 100)}% veg.</div>`;
        ycTip.hidden = false;
        // Docked in the plot's top right corner, where farms rarely fall, so it doesn't cover the other points; in the bottom
        // right instead if the pointed-at point is under it.
        const tw = ycTip.offsetWidth, th = ycTip.offsetHeight;
        const x = ycCanvas.clientWidth - 18 - tw; // 18 and 46 are the plot's right and bottom margins
        const y = h.cx > x - 8 && h.cy < 10 + th + 8 ? ycCanvas.clientHeight - 46 - th - 4 : 10;
        ycTip.style.left = `${ycCanvas.offsetLeft + x}px`;
        ycTip.style.top = `${ycCanvas.offsetTop + y}px`;
    } else {
        ycTip.hidden = true;
    }
    if ((h && h.p) !== prev) drawYieldChart();
}
ycCanvas.addEventListener('mousemove', (event) => ycApplyHover(ycPointAt(event)));
ycCanvas.addEventListener('mouseleave', () => {
    ycTip.hidden = true;
    if (ycState.hover) { ycState.hover = null; drawYieldChart(); }
});
// Clicking a point zooms the map to that field and opens it (the chart stays open, off to the side).
ycCanvas.addEventListener('click', (event) => {
    const h = ycPointAt(event);
    if (!h) return;
    if (ycDialog.classList.contains('agent-tool')) {
        // Inside the agent's tool: just zoom to the farm, in the free space left of the tool, without opening its panel.
        const dlg = ycDialog.getBoundingClientRect();
        map.getView().fit(h.p.feature.getGeometry().getExtent(), { padding: [50, Math.round(window.innerWidth - dlg.left + 40), 50, 50], maxZoom: 17, duration: 500 });
        return;
    }
    selectFarmField(h.p.feature); // open the field's panel first, so its width is known
    // Centre the field in the free space between the panel's right edge and the right edge of the map.
    const panel = document.getElementById('ndvi-panel').getBoundingClientRect();
    map.getView().fit(h.p.feature.getGeometry().getExtent(), {
        padding: [50, 50, 50, Math.round(Math.min(panel.right + 40, window.innerWidth * 0.55))], maxZoom: 17, duration: 500,
    });
});
// Drag the optimum marker along the curve to set the optimum natural vegetation cover.
function ycOptPos(event) {
    const rect = ycCanvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}
function ycOverOptHandle(event) {
    const hd = ycState.optHandle;
    if (ycState.mode !== 'optimum' || !hd) return false;
    const m = ycOptPos(event);
    return Math.hypot(m.x - hd.x, m.y - hd.y) <= 11 || (Math.abs(m.x - hd.x) <= 18 && Math.abs(m.y - hd.y) <= 6) || (Math.abs(m.x - hd.x) <= 9 && m.y > hd.y && m.y < ycCanvas.clientHeight - 46);
}
let ycOptRaf = 0;
function ycSetOptimumFromEvent(event) {
    const hd = ycState.optHandle;
    const pct = Math.round(Math.min(95, Math.max(5, ((ycOptPos(event).x - hd.L) / hd.w) * 100)));
    const input = document.getElementById('reforest-target');
    if (String(pct) === input.value) return;
    input.value = pct;
    if (ycOptRaf) return;
    ycOptRaf = requestAnimationFrame(() => { ycOptRaf = 0; input.dispatchEvent(new Event('input')); });
}
ycCanvas.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || !ycOverOptHandle(event)) return;
    event.preventDefault();
    ycState.optDrag = true;
    ycCanvas.style.cursor = 'grabbing';
    ycSetOptimumFromEvent(event);
    const move = (e) => ycSetOptimumFromEvent(e);
    const up = () => {
        ycState.optDrag = false;
        window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
        ycCanvas.style.cursor = '';
        drawYieldChart();
    };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
});
ycCanvas.addEventListener('mousemove', (event) => {
    if (ycState.optDrag) return;
    if (ycState.mode === 'optimum') ycCanvas.style.cursor = ycOverOptHandle(event) ? 'grab' : '';
});
const ycButton = document.getElementById('yield-chart-button');
// The button toggles the optimizer on and off; it looks pressed while the dialog is open.
ycButton.addEventListener('click', () => {
    if (!ycDialog.hidden) { ycDialog.hidden = true; ycState.run++; } else openYieldChart();
});
new MutationObserver(() => ycButton.classList.toggle('on', !ycDialog.hidden)).observe(ycDialog, { attributes: true, attributeFilter: ['hidden'] });
// Step bar: 1 yield (t/ha), 2 total production (t/km2), 3 optimum natural vegetation cover.
document.getElementById('yield-chart-steps').addEventListener('click', (e) => {
    const b = e.target.closest('.yc-step');
    if (!b || b.dataset.mode === ycState.mode) return;
    if (ycAnim) { ycAnim.cancelled = true; ycAnim = null; }
    const to = b.dataset.mode;
    ycState.mode = to;
    ycState.hover = null; ycTip.hidden = true;
    refreshYieldChartPoints();
    drawYieldChart(); // switch instantly, no fade between the points and the optimum curve
});
document.getElementById('yield-chart-close').addEventListener('click', () => { ycDialog.hidden = true; ycState.run++; });
ycDialog.addEventListener('click', (e) => { if (e.target === ycDialog) { ycDialog.hidden = true; ycState.run++; } });
window.addEventListener('resize', () => { if (!ycDialog.hidden) drawYieldChart(); });
// Resize the optimum vegetation cover box by dragging its bottom-left corner (it is anchored top right, so it grows left and down).
{
    const handle = document.getElementById('yc-resize'), card = ycDialog.querySelector('.info-card');
    let drag = null, raf = 0;
    handle.addEventListener('pointerdown', (e) => {
        drag = { x: e.clientX, y: e.clientY, w: card.offsetWidth, h: ycCanvas.clientHeight };
        handle.setPointerCapture(e.pointerId);
        e.preventDefault();
    });
    handle.addEventListener('pointermove', (e) => {
        if (!drag) return;
        card.style.width = Math.max(340, Math.min(window.innerWidth - 40, drag.w + (drag.x - e.clientX))) + 'px';
        ycCanvas.style.height = Math.max(214, Math.min(window.innerHeight - 260, drag.h + (e.clientY - drag.y))) + 'px';
        if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (!ycDialog.hidden) drawYieldChart(); });
    });
    const end = () => { drag = null; };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
}
// The satellite yield assessment and spatial design panel (anchored top left) has two ways to resize:
// its bottom-right corner makes it bigger, the chart and the design content scaling with its width;
// its right edge makes only the farm's NDVI chart wider (same height and text size, more room for the time series).
{
    const panel = document.getElementById('ndvi-panel');
    const dragToResize = (handle, widenChartOnly) => {
        let drag = null, raf = 0;
        handle.addEventListener('pointerdown', (e) => {
            const svg = widenChartOnly && document.getElementById('ndvi-chart');
            // screen pixels per chart unit, which stays the same while the chart widens
            drag = { x: e.clientX, w: panel.offsetWidth, scale: svg ? svg.getBoundingClientRect().width / CHART_WIDTH : 0 };
            handle.setPointerCapture(e.pointerId);
            e.preventDefault();
        });
        handle.addEventListener('pointermove', (e) => {
            if (!drag) return;
            panel.style.width = Math.max(380, Math.min(window.innerWidth - 40, drag.w + (e.clientX - drag.x))) + 'px';
            if (!drag.scale || raf) return;
            raf = requestAnimationFrame(() => {
                raf = 0;
                const wrap = document.querySelector('#ndvi-panel-body .ndvi-chart-svg-wrap');
                if (!wrap || !drag?.scale) return;
                CHART_WIDTH = wrap.getBoundingClientRect().width / drag.scale;
                CHART_PLOT_WIDTH = CHART_WIDTH - CHART_MARGIN.left - CHART_MARGIN.right;
                applyViewMode();
            });
        });
        const end = () => { drag = null; };
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
    };
    dragToResize(document.getElementById('np-resize'), false);
    dragToResize(document.getElementById('np-resize-x'), true);
}

// Hovering a farm boundary on the map highlights where it sits in the chart (when it is open): its point on the yield tab,
// its grid cell's point on the production tab, and its cell's vegetation cover on the optimum curve.
function ycHoverFarm(feature) {
    const changed = feature !== ycState.mapFarm;
    ycState.mapFarm = feature;
    if (ycState.mode === 'optimum') { if (changed && !ycAnim) drawYieldChart(); return; }
    ycApplyHover(feature ? (ycState.hit || []).find((h) => h.p.features.includes(feature)) || null : null, false); // highlight only, no label
}
map.on('pointermove', (event) => {
    if (event.dragging || ycDialog.hidden) return;
    const feature = map.forEachFeatureAtPixel(event.pixel, (f) => f, { layerFilter: (l) => l === farmLayer });
    ycHoverFarm(feature || null);
});
map.getViewport().addEventListener('mouseout', () => { if (!ycDialog.hidden && (ycState.mapFarm || ycState.hover)) ycHoverFarm(null); });

// The yield proxy's value in the hover tooltip, while the farms are coloured by it.
function yieldTipLine(feature) {
    const v = feature.get('yieldValue');
    if (!yieldState.on || typeof v !== 'number') return '';
    let text;
    if (yieldSourceMode === 'measured') text = `Measured yield: <b>${v.toFixed(2)} t/ha</b>`;
    else text = `${yieldMetricDef().label}: <b>${metricText(v)}${metricUnit() ? ` ${metricUnit()}` : ''}</b>`;
    return `<div class="tip-sub">${text}</div>`;
}
// Small summary tooltip when hovering a farm boundary on the map.
const farmTip = document.getElementById('farm-hover-tip');
map.on('pointermove', (event) => {
    if (event.dragging) { farmTip.hidden = true; return; }
    const feature = map.forEachFeatureAtPixel(event.pixel, (f) => f, { layerFilter: (l) => l === farmLayer });
    map.getTargetElement().style.cursor = feature ? 'pointer' : '';
    if (!feature) { farmTip.hidden = true; return; }
    const crop = feature.get('CROP');
    farmTip.innerHTML = `<div class="tip-name">${escapeHtml(String(feature.get('FARM_NAME') || 'Farm'))}</div>`
        + (crop ? `<div class="tip-sub">${escapeHtml(String(crop))}</div>` : '')
        + yieldTipLine(feature)
        + '<div class="hint">Click to open</div>';
    farmTip.style.left = `${event.originalEvent.clientX + 14}px`;
    farmTip.style.top = `${event.originalEvent.clientY + 14}px`;
    farmTip.hidden = false;
});
map.getViewport().addEventListener('mouseout', () => { farmTip.hidden = true; });


// ---------------------------------------------------------------------------
// Agent: a conversation that walks the user through the analysis. The agent asks one thing at a
// time, the user picks a suggested reply (or types), and the map follows. For now the turns are
// scripted; each turn is {work, prepare(): {html, replies}, apply(reply)} so a real agent can take over later.
// ---------------------------------------------------------------------------
const agentUi = {
    panel: document.getElementById('agent-panel'),
    thread: document.getElementById('agent-thread'),
    replies: document.getElementById('agent-replies'),
    past: document.getElementById('agent-past'),
    free: document.getElementById('agent-free'),
};
const agentState = { i: 0, hist: [], busy: false, sites: null, waiting: false, token: 0, yieldMetric: null };

function agentSetCheck(id, on) {
    const el = document.getElementById(id);
    if (!el || el.disabled || el.checked === on) return;
    el.checked = on;
    el.dispatchEvent(new Event('change', { bubbles: true }));
}
function agentSetRadio(id) {
    const el = document.getElementById(id);
    if (!el || el.disabled || el.checked) return;
    el.checked = true;
    el.dispatchEvent(new Event('change', { bubbles: true }));
}
function agentSetGrid(i) { gridSlider.value = String(i); applyGridSlider(); }
function agentMatchingFarms() { return farmSource.getFeatures().filter((f) => farmMatchesCrop(f)); }
function agentHa(features) { return features.reduce((t, f) => t + (fieldAreaHa(f) || 0), 0); }
function agentSummariseSites() {
    const features = farmSource.getFeatures();
    const byCrop = {};
    for (const f of features) { const c = farmMainCrop(f) || 'Unknown'; byCrop[c] = (byCrop[c] || 0) + (fieldAreaHa(f) || 0); }
    const crops = Object.entries(byCrop).sort((a, b) => b[1] - a[1]);
    return { n: features.length, ha: agentHa(features), crops };
}
// While the agent works on an answer the box keeps the size it had, and the spare space shows a tractor at work.
// The first-time set-up box shows a tractor driving along a road that lengthens behind it. The agent's work label
// ("Finding your farms") stays a plain spinner line in the thread.
const AGENT_TRACTOR = `<div class="ag-gulls"><div class="ag-gull" style="left:-32px;top:4px;animation-delay:0s"><svg viewBox="0 0 10 4" width="9" height="4" fill="none" stroke="#b0b0b0" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"><path d="M0.5 3 Q2.5 0.4 5 3 Q7.5 0.4 9.5 3"/></svg></div><div class="ag-gull" style="left:-43px;top:9px;animation-delay:-0.9s"><svg viewBox="0 0 10 4" width="9" height="4" fill="none" stroke="#b0b0b0" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"><path d="M0.5 3 Q2.5 0.4 5 3 Q7.5 0.4 9.5 3"/></svg></div><div class="ag-gull" style="left:-56px;top:1px;animation-delay:-1.7s"><svg viewBox="0 0 10 4" width="9" height="4" fill="none" stroke="#b0b0b0" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"><path d="M0.5 3 Q2.5 0.4 5 3 Q7.5 0.4 9.5 3"/></svg></div></div><div class="ag-road"></div><div class="ag-tractor" aria-hidden="true">
<svg viewBox="1 3.4 22 16.8" width="26" height="20" fill="#888"><path d="M19.5 12c.93 0 1.78.28 2.5.76V8c0-1.1-.9-2-2-2h-6.29l-1.06-1.06 1.41-1.41-.71-.71-3.53 3.53.71.71 1.41-1.41L13 6.71V9c0 1.1-.9 2-2 2h-.54c.95 1.06 1.54 2.46 1.54 4 0 .34-.04.67-.09 1h3.14c.25-2.25 2.14-4 4.45-4"/><path d="M19.5 13c-1.93 0-3.5 1.57-3.5 3.5s1.57 3.5 3.5 3.5 3.5-1.57 3.5-3.5-1.57-3.5-3.5-3.5m0 5c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5M4 9h5c0-1.1-.9-2-2-2H4c-.55 0-1 .45-1 1s.45 1 1 1m5.83 4.82-.18-.47.93-.35c-.46-1.06-1.28-1.91-2.31-2.43l-.4.89-.46-.21.4-.9C7.26 10.13 6.64 10 6 10c-.53 0-1.04.11-1.52.26l.34.91-.47.18-.35-.93c-1.06.46-1.91 1.28-2.43 2.31l.89.4-.21.46-.9-.4C1.13 13.74 1 14.36 1 15c0 .53.11 1.04.26 1.52l.91-.34.18.47-.93.35c.46 1.06 1.28 1.91 2.31 2.43l.4-.89.46.21-.4.9c.55.22 1.17.35 1.81.35.53 0 1.04-.11 1.52-.26l-.34-.91.47-.18.35.93c1.06-.46 1.91-1.28 2.43-2.31l-.89-.4.21-.46.9.4c.22-.55.35-1.17.35-1.81 0-.53-.11-1.04-.26-1.52zm-2.68 3.95c-1.53.63-3.29-.09-3.92-1.62-.63-1.53.09-3.29 1.62-3.92 1.53-.63 3.29.09 3.92 1.62.64 1.53-.09 3.29-1.62 3.92"/></svg></div>`;
const agentWork = (label) => label ? `<div class="ag-work"><i></i>${label}\u2026</div>` : '';
function agentUnlock() {
    const b = document.getElementById('agent-body');
    b.style.minHeight = ''; // no default height: the box fits what is in it
    b.classList.remove('locked');
    agentState.locked = false;
}
function agentSay(html) {
    agentUi.thread.innerHTML = `<div class="ag-msg">${html}</div>`;
}
function agentRender(q) {
    agentUnlock();
    agentUi.thread.innerHTML = `<div class="ag-msg">${q.html}</div>`;
    agentUi.replies.innerHTML = (q.replies || []).map((r, k) => `<button type="button" data-k="${k}">${escapeHtml(r)}</button>`).join('');
    agentUi.replies.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => agentAnswer(q.replies[Number(b.dataset.k)], q)));
    agentUi.panel.classList.toggle('final', !!q.final); // the summary is the end of the process: the decision chips give way to a recap
    agentUi.past.innerHTML = agentState.hist.length && !q.final
        ? 'Decisions so far ' + agentState.hist.map((h, k) => h.tool
            ? `<button type="button" class="chip tool" data-tool="${h.tool}" data-k="${k}" title="Open this tool again">${AGENT_TOOL_ICON}${escapeHtml(h.reply)}</button>`
            : `<button type="button" class="chip" data-k="${k}" title="Go back to this question">${escapeHtml(h.reply)}</button>`).join('')
        : '';
}
// The agent works through tools, like Claude does: each tool call is shown as a card with its inputs and result,
// and the tool itself can be opened to adjust it by hand.
const AGENT_TOOL_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.2-.6-.6-2.2z"/></svg>';
function agentToolCard(id, name, status, rows, button) {
    const st = status === 'running' ? '<span class="ag-tool-st"><i></i>Running</span>' : status === 'wait' ? '<span class="ag-tool-st wait">Waiting</span>' : '<span class="ag-tool-st">&#10003; Done</span>';
    return `<div class="ag-tool" data-tool="${id}"><div class="ag-tool-h">${AGENT_TOOL_ICON}<span>Tool</span><b>${name}</b>${st}</div>`
        + `<div class="ag-tool-b">${rows.map(([k, v]) => `<div><span>${k}</span>${v}</div>`).join('')}</div>`
        + (button ? `<button type="button" class="ag-tool-open" data-tool="${id}">${button}</button>` : '') + '</div>';
}
function agentGridName() { return gridSizeMeters === SECTION_M ? 'BLM cells' : gridSizeMeters ? `${gridSizeMeters / 1000} km cells` : 'no grid'; }
function optimumToolCard(status) {
    return agentToolCard('optimum', 'Optimum vegetation cover', status,
        [['Input', `${farmCropFilter ? escapeHtml(farmCropFilter) : 'All crops'}, ${agentGridName()}, yield as ${agentState.yieldMetric || 'peak NDVI'}`],
         ['Result', status === 'running' ? 'Fitting total production against forest cover…' : status === 'wait' ? 'The share of forest that gives the highest total production' : `Optimum <b>${optimumPct()}%</b> forest cover`]],
        status === 'running' ? '' : 'Open tool');
}
function designToolCard() {
    const panel = document.getElementById('ndvi-panel');
    const designing = panel.classList.contains('design-mode');
    const cellOpen = panel.classList.contains('cell-mode') && !designing;
    const status = designing ? 'done' : cellOpen ? 'done' : 'wait';
    return agentToolCard('design', 'Spatial design', status,
        [['Input', `A grid cell, target ${optimumPct()}% forest`],
         ['Result', designing ? 'Designing in the panel at the top left' : cellOpen ? 'Cell selected, ready to design' : 'Click a cell on the map']],
        designing ? '' : cellOpen ? 'Start design' : '');
}
function yieldToolCard() {
    const f = selectedFarmFeature && !document.getElementById('ndvi-panel').classList.contains('cell-mode') ? selectedFarmFeature : null;
    const picked = agentState.yieldMetric;
    return agentToolCard('yield', 'Satellite yield assessment', picked ? 'done' : f ? 'running' : 'wait',
        [['Input', 'Satellite NDVI through the growing seasons, 2017 to 2026'],
         ['Result', picked ? `Metric used as the yield proxy: <b>${picked}</b>` : 'The metric that will be used as the yield proxy']],
        '');
}
// While the satellite yield tool is running (a farm is open in its panel) the agent shrinks to a slim bar and waits;
// Which agent tool, if any, is open on the map. Each shows the tool icon and name in a grey band at its top and a
// common footer: "Return to agent" (leave without deciding) and a button that makes the tool's decision.
function agentToolIn(panelOrDialog) {
    const turn = AGENT_TURNS[agentState.i];
    if (!turn || agentState.busy) return null;
    const handoffAt = AGENT_TURNS.findIndex((t) => t.id === 'handoff');
    if (panelOrDialog === 'dialog') {
        return !ycDialog.hidden && agentState.i >= AGENT_TURNS.findIndex((t) => t.id === 'optimum') ? 'optimum' : null;
    }
    const panel = document.getElementById('ndvi-panel');
    if (panel.classList.contains('design-mode')) return agentState.i >= handoffAt ? 'design' : null;
    const farmOpen = !!selectedFarmFeature && !panel.classList.contains('cell-mode');
    return (turn.id === 'yieldtool' || agentState.reopenYield) && farmOpen ? 'yield' : null;
}
// Each tool has a message for the footer (with an information icon) and a longer explanation behind the icon.
// The metrics the satellite yield assessment can offer as the proxy for yield (peak NDVI is the one built so far).

// Every tool's footer ends the same way: what to do, "and then click" and the return icon (the button at the top right of the tool).
const retMsg = (what) => `${what} and then click <span style="display:inline-flex;vertical-align:-3px">${RETURN_ICON}</span>`;
const AGENT_TOOL_DEFS = {
    yield: { name: 'Satellite yield assessment', get msg() { return retMsg('Select the yield proxy'); },
        info: '<p><b>What it does</b> Shows the satellite record (RGB and NDVI) of the farm you click, through the growing seasons.</p><p><b>Your choice</b> Choose the metric that will be used as the yield proxy by clicking its name above the yield value (peak NDVI, average annual peak, or average annual area under the NDVI curve), then return to the agent with the return icon at the top right.</p><p><b>Navigation</b> Click a marker on the chart to see the imagery for that date, then use the <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg> and <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg> arrow keys to move backwards and forwards in time.</p>' },
    optimum: { name: 'Optimum vegetation cover', get msg() { return retMsg('Identify the optimum'); },
        get info() { return '<p><b>What it does</b> Helps identify the optimum vegetation cover to achieve the highest total production per grid cell, based on the yield assessments for all farms.</p><p><b>How are the values calculated?</b> Yield is ' + (yieldSourceMode === 'measured' ? 'the measured yield of each farm (the ' + escapeHtml(String(measuredField)) + ' column), converted to metric tonnes per hectare' : yieldMetricDef().how + ', scaled to an indicative t/ha') + '. Natural vegetation cover is the share of each grid cell that is forest (NLCD 2024). Total production per cell is its mean yield times the share left as cropland.</p><p><b>Your choice</b> Change the target and watch the values update, then return to the agent with the return icon at the top right.</p>'; } },
    design: { name: 'Spatial design', get msg() { return retMsg('Finish the design'); }, info: '' },
};
const RETURN_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 10 4 15 9 20"/><path d="M20 4v7a4 4 0 0 1-4 4H4"/></svg>';
function agentToolBand(id) { return `${AGENT_TOOL_ICON}<span>Tool &middot; ${AGENT_TOOL_DEFS[id].name}</span><button type="button" class="tool-return" title="Return to agent" aria-label="Return to agent">${RETURN_ICON}</button>`; }
function agentToolFoot(id) { const d = AGENT_TOOL_DEFS[id]; return `<span class="tf-help" tabindex="0">i<span class="tf-tip"><b>${d.name}</b>${d.info}</span></span><span>${d.msg}</span>`; }
function syncToolRunning() {
    const pTool = agentToolIn('panel'), dTool = agentToolIn('dialog');
    const panel = document.getElementById('ndvi-panel');
    panel.classList.toggle('agent-tool', !!pTool);
    ycDialog.classList.toggle('agent-tool', !!dTool);
    agentState.panelTool = pTool; agentState.dialogTool = dTool;
    if (pTool) {
        document.getElementById('tool-band').innerHTML = agentToolBand(pTool);
        document.getElementById('tool-foot').innerHTML = agentToolFoot(pTool);
    }
    if (dTool) {
        document.getElementById('yc-tool-band').innerHTML = agentToolBand(dTool);
        document.getElementById('yc-tool-foot').innerHTML = agentToolFoot(dTool);
    }
    const active = dTool || pTool;
    agentUi.panel.classList.toggle('tool-running', !!active);
    if (active) { document.getElementById('agent-run-name').textContent = AGENT_TOOL_DEFS[active].name; document.getElementById('agent-running').dataset.tool = active; }
    const running = pTool === 'yield';
    if (running && !agentState.toolWasRunning) {
        // Entering the yield tool: the cell colourings are not needed, so hide them (and they stay hidden when the
        // agent carries on), and zoom to the grid cell that encloses the farm.
        agentSetRadio('cell-layer-none');
        agentZoomToFarmCell(selectedFarmFeature);
    }
    agentState.toolWasRunning = running;
}
// Decision: the tool's result is accepted and the agent moves on (or, when the tool was opened again from "Decisions so
// far", the decision is updated and the agent stays where it is). Return: the tool is left and the agent asks again.
const AGENT_TOOL_TURN = { yield: 'yieldtool', optimum: 'optimum', design: 'handoff' };
function agentToolDecide(id) {
    if (agentState.busy) return;
    let reply = '';
    if (id === 'yield') {
        clearSelection(); // the tool is finished: close its panel; the metric picked in it is the proxy for yield
        agentState.yieldMetric = yieldMetricDef().chip;
        agentSetCheck('yield-toggle', true);
        reply = `Yield proxy: ${yieldMetricDef().chip}`;
    } else if (id === 'optimum') {
        document.getElementById('yield-chart-close').click();
        agentSetCheck('yield-toggle', false); // back from the tool: the farm boundaries lose their yield colours
        if (AGENT_TURNS[agentState.i].id === AGENT_TOOL_TURN[id]) agentSetRadio('reforest-toggle');
        reply = `${optimumPct()}% target`;
    } else if (id === 'design') {
        clearGridCell(true);
        reply = 'Cell designed';
    }
    agentState.reopenYield = false;
    const own = AGENT_TURNS[agentState.i].id === AGENT_TOOL_TURN[id];
    if (own) agentState.hist.push({ id: AGENT_TOOL_TURN[id], reply, tool: id });
    else { const h = agentState.hist.find((x) => x.id === AGENT_TOOL_TURN[id]); if (h) h.reply = reply; }
    syncToolRunning();
    // Reopened later (from the design panel's target): just close it and carry on where the agent was.
    if (id === 'optimum' && !own && agentState.i > AGENT_TURNS.findIndex((t) => t.id === 'optimum')) return;
    agentShow(own ? agentState.i + 1 : agentState.i);
}
function agentToolReturn(id) {
    if (agentState.busy) return;
    agentState.reopenYield = false;
    if (id === 'yield') clearSelection();
    else if (id === 'optimum') { document.getElementById('yield-chart-close').click(); agentSetCheck('yield-toggle', false); }
    else if (id === 'design') clearGridCell(true);
    syncToolRunning();
    agentShow(agentState.i);
}
// Open a tool again from its chip in "Decisions so far".
function agentReopenTool(id) {
    if (id === 'optimum') {
        openYieldChart(); // opens on the Yield tab
    } else {
        if (id === 'yield') { clearGridCell(true); restoreFarmsAfterDesign(); }
        agentState.reopenYield = id === 'yield';
        agentUi.thread.innerHTML = `<div class="ag-msg">${id === 'yield' ? 'Click a farm to look at its satellite record again.' : 'Click a grid cell, then start its spatial design again.'}</div>`;
        agentUi.replies.innerHTML = '';
    }
}
// The return icon at the top right of a tool accepts what the tool has produced and hands control back to the agent.
document.getElementById('tool-band').addEventListener('click', (e) => { if (e.target.closest('.tool-return')) agentToolDecide(agentState.panelTool); });
document.getElementById('yc-tool-band').addEventListener('click', (e) => { if (e.target.closest('.tool-return')) agentToolDecide(agentState.dialogTool); });
new MutationObserver(syncToolRunning).observe(ycDialog, { attributes: true, attributeFilter: ['hidden'] });
function agentZoomToFarmCell(farm) {
    const center = getCenter(farm.getGeometry().getExtent());
    const cell = gridSizeMeters ? gridCellAt(center) : null;
    const extent = cell ? new Polygon([cell.ring]).getExtent() : farm.getGeometry().getExtent();
    const panel = document.getElementById('ndvi-panel').getBoundingClientRect();
    map.getView().fit(extent, { padding: [50, 50, 120, Math.round(Math.min(panel.right + 40, window.innerWidth * 0.55))], maxZoom: 17, duration: 500 });
}
function refreshToolCards() {
    const d = agentUi.thread.querySelector('.ag-tool[data-tool="design"]');
    if (d) d.outerHTML = designToolCard();
    const y = agentUi.thread.querySelector('.ag-tool[data-tool="yield"]');
    if (y) y.outerHTML = yieldToolCard();
    syncToolRunning();
}
new MutationObserver(refreshToolCards).observe(document.getElementById('ndvi-panel'), { attributes: true, attributeFilter: ['class', 'style'] });
agentUi.thread.addEventListener('click', (event) => {
    const b = event.target.closest('.ag-tool-open');
    if (!b) return;
    if (b.dataset.tool === 'optimum') {
        openYieldChart(); // opens on the Yield tab
    } else if (b.dataset.tool === 'design') {
        document.getElementById('cell-zoom-button').click();
    }
});
// Company-wide strategy (rough, until the roll-out to every cell is built): each cell is taken on its own and planted up to the
// optimum forest cover if it is below it. Cost = trees x planting cost; the yearly benefit uses the same production curve as the
// spatial design. Benefits build up over RAMP years as the trees mature; nothing is discounted.
const STRATEGY = { years: 25, ramp: 10 };
function strategyEstimate() {
    productionPoints(gridSizeMeters || SECTION_M);
    const target = optimumPct();
    const rel = (x) => Math.max(1, idealProduction(x));
    let cells = 0, treeHa = 0, cost = 0, annual = 0;
    const all = ycState.points.filter((p) => p.ha > 0);
    for (const p of all) {
        if (p.forest * 100 >= target) continue; // already at or above the optimum: left as it is
        const need = (target / 100 - p.forest) * p.ha;
        const prod = tonnesPerHa(p.ndvi) * p.ha * (1 - p.forest);
        annual += (rel(target) - rel(p.forest * 100)) / rel(p.forest * 100) * prod * CONSTANTS.cropPrice;
        treeHa += need; cost += need * CONSTANTS.plantingCost; cells++;
    }
    const net = [-cost];
    let cum = 0, payback = null;
    for (let t = 1; t <= STRATEGY.years; t++) {
        cum += annual * Math.min(1, t / STRATEGY.ramp);
        net.push(cum - cost);
        if (payback === null && cum >= cost) payback = t;
    }
    return { cells, total: all.length, treeHa, cost, annual, net, payback, benefit: cum };
}
// Natural capital benefits that are not quantified yet, shown as icons (24 px stroke icons).
const NATURAL_CAPITAL = [
    ['Nature positive', '<path d="M5 21c0-9 5-15 15-16 0 10-6 15-15 16z"/><path d="M5 21c3-5 6-8 10-10"/>'],
    ['Pollination', '<circle cx="12" cy="12" r="2.5"/><path d="M12 9.5c-2-3-1-6 0-7 1 1 2 4 0 7zM12 14.5c2 3 1 6 0 7-1-1-2-4 0-7zM9.5 12c-3 2-6 1-7 0 1-1 4-2 7 0zM14.5 12c3-2 6-1 7 0-1 1-4 2-7 0z"/>'],
    ['Water security', '<path d="M12 3c4 5 6 8 6 11a6 6 0 0 1-12 0c0-3 2-6 6-11z"/>'],
    ['Food security', '<path d="M12 21V8"/><path d="M12 8c-3 0-4-2-4-4 3 0 4 2 4 4zM12 8c3 0 4-2 4-4-3 0-4 2-4 4zM12 13c-3 0-4-2-4-4 3 0 4 2 4 4zM12 13c3 0 4-2 4-4-3 0-4 2-4 4zM12 18c-3 0-4-2-4-4 3 0 4 2 4 4zM12 18c3 0 4-2 4-4-3 0-4 2-4 4z"/>'],
    ['Climate', '<path d="M7 18a4 4 0 0 1-.5-8A5.5 5.5 0 0 1 17 8.5 4.5 4.5 0 0 1 17 18H7z"/>'],
    ['Soil health', '<path d="M12 21v-7"/><path d="M12 14c-3 0-5-2-5-5 3 0 5 2 5 5zM12 14c3 0 5-2 5-5-3 0-5 2-5 5z"/><path d="M4 21h16"/>'],
];
// The summary step: a financial summary, natural capital (not quantified yet) and the publish-and-share link, as plain sections.
document.addEventListener('click', (ev) => {
    const b = ev.target.closest && ev.target.closest('[data-plan-download]');
    if (!b) return;
    const note = b.closest('.ag-sec').querySelector('[data-plan-note]');
    const ok = downloadPlanGeoJSON();
    if (note) { note.hidden = ok; note.textContent = ok ? '' : 'There is no spatial design to download yet. Design a cell first.'; }
});
// The summary banner and a plain-words recap of everything decided on the way here.
function agentRecap() {
    const b = (t) => `<b>${t}</b>`;
    const st = agentState.sites;
    const nCrop = farmCropFilter ? filteredFarms().length : 0;
    const farms = farmCropFilter ? `${b(nCrop.toLocaleString('en-US') + ' ' + escapeHtml(farmCropFilter.toLowerCase()) + ' farms')} that supply the ${MILL_NAME} mill`
        : st ? `${b(st.n.toLocaleString('en-US') + ' farms')} that supply the ${MILL_NAME} mill` : `the farms that supply the ${MILL_NAME} mill`;
    const crop = farmCropFilter ? '' : `, with ${b('all crops')}`;
    const yieldBy = yieldSourceMode === 'measured' ? `${b('measured yield')} (the ${escapeHtml(String(measuredField))} column, in metric tonnes per hectare)` : `the ${b('satellite yield assessment')} (${escapeHtml(yieldMetricDef().chip)})`;
    const cells = cellGroups(gridSizeMeters || SECTION_M).size;
    const grid = gridSizeMeters === SECTION_M || !gridSizeMeters ? 'BLM squares' : `${gridSizeMeters / 1000} km squares`;
    const design = designState.plan ? `I then designed the planting for one of the ${cells ? b(cells) + ' ' : ''}grid cells` : 'No grid cell has been designed yet';
    return `<div class="ag-banner"><b>Summary</b><button type="button" data-summary-back title="Go back to the previous step">&lsaquo; Back</button></div>`
        + `<p class="ag-recap">I used ${farms}${crop}, grouped into ${b(grid)}, and measured yield with ${yieldBy}. `
        + `The optimum forest cover came out at ${b(optimumPct() + '%')}. ${design}.</p>`;
}
document.addEventListener('click', (ev) => {
    if (!(ev.target.closest && ev.target.closest('[data-summary-back]')) || agentState.busy) return;
    const k = agentState.hist.findIndex((h) => h.id === 'rollout'); // the step where Summary was chosen
    if (k >= 0) agentState.hist = agentState.hist.slice(0, k);
    agentShow(AGENT_TURNS.findIndex((t) => t.id === 'rollout'));
});
const ICON_PDF = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3v4a1 1 0 0 0 1 1h4"/><path d="M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2z"/><path d="M9 17v-4h1.2a1.2 1.2 0 0 1 0 2.4H9"/><path d="M13.5 17v-4h1a1.5 1.5 0 0 1 1.5 1.5v1a1.5 1.5 0 0 1-1.5 1.5z"/></svg>';
const ICON_MAP = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7l6-3 6 3 6-3v13l-6 3-6-3-6 3z"/><path d="M9 4v13"/><path d="M15 7v13"/></svg>';
// The Restor logo already in the sign-in screen, scaled for the summary footer.
function restorLogoSvg(w = 38, h = 23) {
    const src = document.querySelector('#login-gate .gate-logo');
    if (!src) return '';
    const c = src.cloneNode(true);
    c.setAttribute('width', String(w)); c.setAttribute('height', String(h)); c.setAttribute('class', 'ag-logo');
    return c.outerHTML;
}
// The full report as a PDF: the summary is laid out in a hidden frame and the browser's own print dialog ("Save as PDF") opens.
function downloadReportPDF() {
    const recap = document.querySelector('.ag-recap'), secs = [...document.querySelectorAll('#agent-thread .ag-sec')];
    if (!recap || !secs.length) return;
    const body = secs.map((sec) => { const c = sec.cloneNode(true); c.querySelectorAll('.ag-actions, [data-plan-note]').forEach((n) => n.remove()); return c.outerHTML; }).join('');
    const css = 'body{font:13px/1.55 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#333;margin:32px;max-width:680px}h1{font-size:20px;margin:0 0 2px;color:#1f4d38}.d{color:#888;font-size:12px;margin-bottom:16px}'
        + '.ag-sec{padding:14px 0;border-top:1px solid #e4e4e4}.ag-sec-h{margin-bottom:8px;color:#666;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em}'
        + '.ag-stats{display:grid;grid-template-columns:1fr 1fr;gap:12px 24px}.ag-stat span{display:block;color:#999;font-size:10px;text-transform:uppercase;letter-spacing:.04em}.ag-stat b{font-size:18px;color:#222}.ag-stat i{display:block;font-size:11px;font-style:normal;color:#999}'
        + '.ag-nc{display:grid;grid-template-columns:1fr 1fr;gap:4px 24px}.ag-nc>div{display:flex;align-items:center;gap:8px}.ag-nc svg{color:#2e6b4f}.ag-sec-n{margin-top:8px;font-size:12px;color:#999}'
        + '.ag-logo{height:34px;width:auto;color:#2c4a6e;margin-top:18px;display:block}p{margin:0 0 8px}';
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${MILL_NAME} restoration summary</title><style>${css}</style></head><body>`
        + `<h1>Restoration strategy summary</h1><div class="d">${MILL_NAME}, ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}</div>`
        + `<p>${recap.innerHTML}</p>${body}${restorLogoSvg()}</body></html>`;
    const fr = document.createElement('iframe');
    fr.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden';
    fr.onload = () => { fr.contentWindow.focus(); fr.contentWindow.print(); setTimeout(() => fr.remove(), 60000); };
    fr.srcdoc = html;
    document.body.appendChild(fr);
}
document.addEventListener('click', (ev) => { if (ev.target.closest && ev.target.closest('[data-report-pdf]')) downloadReportPDF(); });
function strategyCard(e) {
    const stat = (k, v, sub) => `<div class="ag-stat"><span>${k}</span><b>${v}</b>${sub ? `<i>${sub}</i>` : ''}</div>`;
    const roi = e.cost > 0 ? `${Math.round((e.benefit - e.cost) / e.cost * 100).toLocaleString('en-US')}%` : 'n/a';
    return `<div class="ag-sec"><div class="ag-sec-h">Financial summary</div><div class="ag-stats">`
        + stat('Area to restore', `${fmtHa(e.treeHa)} ha`, designState.plan ? 'designed cell' : '') + stat('Investment', fmtMoney(e.cost))
        + stat('Benefit a year', fmtMoney(e.annual), 'once trees mature') + stat(`ROI, ${STRATEGY.years} years`, roi)
        + '</div></div>'
        + '<div class="ag-sec"><div class="ag-sec-h">Ecosystem services</div><div class="ag-nc">'
        + NATURAL_CAPITAL.map(([name, svg]) => `<div><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${svg}</svg>${name}</div>`).join('')
        + '</div><div class="ag-sec-n">Not yet quantified. We\'re working on ways to measure and value them.</div></div>'
        + '<div class="ag-sec"><div class="ag-sec-h">Publish and share</div><div class="ag-sec-p">Publish and share your restoration projects on restor.eco. Sharing on Restor exposes you to funding and allows you to track your restoration progress.</div>'
        + `<div class="ag-actions"><div class="ag-acts-l">`
        + `<button type="button" class="ag-ib" data-report-pdf title="Download the full report (PDF)" aria-label="Download the full report as a PDF">${ICON_PDF}</button>`
        + `<button type="button" class="ag-ib" data-plan-download title="Download the geospatial plan (GeoJSON)" aria-label="Download the geospatial plan as GeoJSON">${ICON_MAP}</button></div>`
        + `<a class="ag-logolink" href="https://restor.eco" target="_blank" rel="noopener" title="Open restor.eco" aria-label="Open restor.eco">${restorLogoSvg(50, 30)}<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7"/><path d="M8 7h9v9"/></svg></a></div>`
        + '<div class="ag-sec-n" data-plan-note hidden></div></div>';
}
const AGENT_TURNS = [
    {
        id: 'sites', work: 'Finding your farms',
        async prepare() {
            if (!current_user && !agentState.demo) { agentState.waiting = true; return { html: `Hi. Sign in (top right) and I will find the farms that supply the ${MILL_NAME} mill.`, replies: [] }; }
            agentState.waiting = false;
            if (!agentState.sites) {
                agentUi.thread.innerHTML = agentWork('Finding your farms');
                await loadEveryFarm();
                await new Promise((r) => setTimeout(r, 300));
                agentState.sites = agentSummariseSites();
            }
            const st = agentState.sites;
            const top = st.crops.slice(0, 3).map(([c, ha]) => `${escapeHtml(c.toLowerCase())}`).join(', ') + (st.crops.length > 3 ? ` and ${st.crops.length - 3} other crop${st.crops.length - 3 > 1 ? 's' : ''}` : '');
            return { html: `Hi. I found <b>${st.n.toLocaleString('en-US')} farms</b> supplying the ${MILL_NAME} mill, about <b>${fmtHa(st.ha)} ha</b>${top ? ` of ${top}` : ''}. Shall I analyse these, or do you want to bring your own?`,
                replies: ['Use these farms', 'Upload my own'] };
        },
        async apply(reply) {
            agentSetCheck('farms-toggle', true);
            if (reply === 'Upload my own') { agentState.note = 'Uploading your own farms is not built yet, so we will stay with the mill farms.'; }
        },
    },
    {
        id: 'crop', work: 'Filtering the farms',
        skip: () => !agentState.sites || agentState.sites.crops.length < 2,
        async prepare() {
            const note = agentState.note ? agentState.note + ' ' : '';
            agentState.note = '';
            const all = agentState.sites.crops.map(([c]) => c);
            const more = agentState.cropMore;
            const crops = more ? all : all.slice(0, 3);
            return { html: `${note}${more ? `The farms grow ${all.length} crops. Pick one.` : 'Which crop should I focus on?'}`,
                replies: ['All crops', ...crops, ...(!more && all.length > 3 ? ['More crops\u2026'] : [])] };
        },
        async apply(reply) {
            if (reply === 'More crops\u2026') { agentState.cropMore = true; return 'stay'; }
            agentState.cropMore = false;
            fillYieldChartCrops();
            const sel = document.getElementById('farm-crop-filter');
            sel.value = reply === 'All crops' ? '' : reply;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
        },
    },
    {
        id: 'grid', work: 'Building the grid',
        async prepare() {
            const note = agentState.note ? agentState.note + ' ' : '';
            agentState.note = '';
            const fs = agentMatchingFarms();
            return { html: `${note}${fs.length ? `That is <b>${fs.length.toLocaleString('en-US')} farms</b>, ${fmtHa(agentHa(fs))} ha. ` : ''}They are in the US, so I will divide them into <b>BLM grid cells</b>, about one mile square. Outside the US I would use 1 km cells.`,
                replies: ['Go with BLM cells', 'Use 1 km cells instead'] };
        },
        async apply(reply) {
            // Choosing the grid goes to a fixed view over the NDVI data cube, close enough for the cells to be drawn.
            map.getView().animate({ center: [-83.679787, 43.327316], zoom: 14.22, duration: 600 });
            await new Promise((r) => setTimeout(r, 650));
            agentSetGrid(reply === 'Use 1 km cells instead' ? 1 : 3);
        },
    },
    {
        id: 'landcover', work: 'Measuring land cover',
        async prepare() {
            return { html: 'For each cell I measure how much is forest, using <b>NLCD 2024</b> land cover at 30 m. Do you want to see it?',
                replies: ['Show forest cover', 'Show land cover', 'Carry on'] };
        },
        async apply(reply) {
            if (reply === 'Show forest cover') agentSetRadio('forest-cells-toggle');
            if (reply === 'Show land cover') agentSetCheck('nlcd-toggle', true);
        },
    },
    {
        id: 'yield', work: 'Choosing the yield method',
        async prepare() {
            return { html: 'There are two ways to estimate crop yield. The first is to use <b>measured yield data</b>. The second is to use <b>satellite data</b>. Which would you like to use?',
                replies: ['Use measured yield data', 'Use satellite data'] };
        },
        async apply(reply) {
            const measured = reply === 'Use measured yield data';
            agentState.yieldSource = measured ? 'measured' : 'satellite';
            if (!measured && yieldSourceMode === 'measured') { setYieldSource('satellite'); agentState.yieldMetric = null; }
        },
    },
    {
        // Measured yield: the agent looks through the farm file for columns that could hold the yield and offers them as choices.
        id: 'yieldfield', work: 'Reading the farm file',
        skip: () => agentState.yieldSource !== 'measured',
        async prepare() {
            const cands = measuredYieldCandidates();
            agentState.yieldCandidates = cands.map((c) => c.name);
            if (!cands.length) return { html: 'I looked through the columns of your farm file and could not find one that looks like a yield. I can use the satellite data instead.', replies: ['Use satellite data'] };
            const list = cands.map((c) => `<b>${escapeHtml(c.name)}</b> (${c.n} farm${c.n === 1 ? '' : 's'} with a value)`).join(', ');
            return { html: `I looked through the columns of your farm file and found ${cands.length === 1 ? 'one that could be' : 'these that could be'} the yield: ${list}. Which one holds the yield?`, replies: cands.map((c) => c.name) };
        },
        async apply(reply) {
            if (reply === 'Use satellite data') { agentState.yieldSource = 'satellite'; return; }
            setYieldSource('measured', reply);
            agentSetCheck('yield-toggle', true);
            agentSetCheck('farms-toggle', true);
            agentState.yieldMetric = `measured yield (${reply})`;
            const sm = measuredSummary();
            const units = Object.entries(sm.byUnit).map(([u, n]) => `${n} in ${u}`).join(' and ');
            agentState.note = `I put all ${sm.n} ${farmCropFilter ? escapeHtml(farmCropFilter) + ' ' : ''}yields on one scale, <b>metric tonnes per hectare</b> (${units}). They average ${sm.mean.toFixed(1)} t/ha, from ${sm.lo.toFixed(1)} to ${sm.hi.toFixed(1)}. Farms with no yield are left out.`;
        },
    },
    {
        id: 'yieldtool', work: '',
        skip: () => agentState.yieldSource === 'measured',
        async prepare() {
            const note = agentState.note ? agentState.note + ' ' : '';
            agentState.note = '';
            agentState.yieldMetric = null;
            agentState.hist = agentState.hist.filter((h) => h.id !== 'yieldmetric');
            agentSetCheck('farms-toggle', true);
            return { html: `${note}For this I will use the <b>Satellite yield assessment</b> tool. Click a farm on the map to look through its satellite record and decide which metric is the best proxy for yield.</div>${yieldToolCard()}<div class="ag-msg" style="display:none">`, replies: [] };
        },
        async apply() {},
    },
    {
        // After the tool: the agent asks which of the metrics the satellite record offers should stand in for yield.
        id: 'yieldmetric', work: 'Applying the metric',
        skip: () => true, // the metric is now chosen inside the satellite yield assessment tool
        async prepare() {
            return { html: 'Which metric should I use as the proxy for crop yield?', replies: YIELD_METRIC_DEFS.map((m) => m.label) };
        },
        async apply(reply) {
            const m = YIELD_METRIC_DEFS.find((x) => x.label === reply) || YIELD_METRIC_DEFS[0];
            agentState.yieldMetric = m.chip;
            agentSetCheck('yield-toggle', true);
        },
    },
    {
        id: 'optimum', work: '',
        async prepare() {
            const note = agentState.note ? agentState.note + ' ' : '';
            agentState.note = '';
            return { html: `${note}Next I will use the <b>Optimum vegetation cover</b> tool to help identify the optimum vegetation cover to achieve the highest total production per grid cell. Open the tool, set the value, then return to me.</div>${optimumToolCard('wait')}<div class="ag-msg" style="display:none">`, replies: [] };
        },
        async apply() {},
    },
    {
        id: 'handoff', work: '',
        async prepare() {
            return { html: `The cells are now coloured by how much forest they need to reach the target: <b>green cells need more forest</b>, orange ones have too much. For each cell I will use the <b>Spatial Design</b> tool, which places the trees and shelter belts. Click a cell to start.</div>${designToolCard()}`, replies: [] };
        },
        async apply() {},
    },
    {
        id: 'rollout', work: '',
        async prepare() {
            return { html: 'That cell is designed. <b>Rolling out the design to every other cell</b> is still to come, and it needs more work: a cell cannot be designed in isolation, because the neighbouring cells\' designs, connectivity and contiguous blocks all matter. For now we will skip the overall design and move to the summary.', replies: ['Summary'] };
        },
        async apply() {},
    },
    {
        id: 'strategy', work: 'Working out the strategy',
        async prepare() {
            const r = designState.result || { treeHa: 0, cost: 0, annual: 0 }; // the cell that was designed (not an estimate for every cell)
            let cum = 0;
            for (let t = 1; t <= STRATEGY.years; t++) cum += r.annual * Math.min(1, t / STRATEGY.ramp);
            return { html: agentRecap() + strategyCard({ ...r, benefit: cum }), replies: [], final: true };
        },
        async apply() {},
    },
];
async function agentShow(i) {
    const token = ++agentState.token;
    while (i < AGENT_TURNS.length - 1 && AGENT_TURNS[i].skip && AGENT_TURNS[i].skip()) i++;
    if (agentState.toolWasRunning) agentState.toolWasRunning = false;
    agentState.i = i;
    agentUi.panel.classList.remove('tool-running');
    document.getElementById('ndvi-panel').classList.remove('agent-tool');
    ycDialog.classList.remove('agent-tool');
    agentUi.replies.innerHTML = '';
    let q;
    try { q = await AGENT_TURNS[i].prepare(); }
    catch (e) { console.error('Agent turn failed:', e); q = { html: 'I could not load your farms just now. Check that you are signed in and try again.', replies: ['Try again'], retry: true }; }
    if (token !== agentState.token) return;
    agentRender(q);
    syncToolRunning();
}
async function agentAnswer(reply, q) {
    if (agentState.busy) return;
    if (q && q.retry) { agentShow(agentState.i); return; }
    agentState.busy = true;
    const turn = AGENT_TURNS[agentState.i];
    agentState.hist.push({ id: turn.id, reply });
    agentUi.replies.innerHTML = '';
    agentUi.thread.innerHTML = `<div class="ag-msg me"><span>${escapeHtml(reply)}</span></div>` + agentWork(turn.work || '');
    let outcome;
    try { outcome = await turn.apply(reply); } catch (e) { console.error('Agent step failed:', e); }
    await new Promise((r) => setTimeout(r, 500));
    agentState.busy = false;
    if (outcome === 'stay') { agentState.hist.pop(); agentShow(agentState.i); } // e.g. "show me the chart": ask the same question again
    else agentShow(agentState.i + 1);
}
agentUi.past.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip || agentState.busy) return;
    const k = Number(chip.dataset.k);
    const h = agentState.hist[k];
    if (h.tool) { agentReopenTool(h.tool); return; } // a tool's decision opens that tool again
    agentState.hist = agentState.hist.slice(0, k);
    agentShow(AGENT_TURNS.findIndex((t) => t.id === h.id));
}, true);
document.getElementById('agent-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = agentUi.free.value.trim();
    if (!text || agentState.busy) return;
    agentUi.free.value = '';
    const buttons = [...agentUi.replies.querySelectorAll('button')];
    const hit = buttons.find((b) => text.toLowerCase().includes(b.textContent.toLowerCase()) || b.textContent.toLowerCase().includes(text.toLowerCase()));
    if (hit) hit.click();
    else if (buttons.length) {
        const keep = agentUi.thread.innerHTML;
        agentUi.thread.innerHTML = keep + '<div class="ag-msg">I can only act on the suggested replies for now. Pick one of them.</div>';
    }
});
// The layers box shows the crop choice only while farm boundaries are on, and the forest-only and opacity
// controls only while the land cover layer is on.
function syncLayersBox() {
    document.getElementById('lb-nlcd').hidden = nlcdFallback;
    document.getElementById('lb-esri').hidden = !nlcdFallback;
}
['farms-toggle', 'nlcd-toggle'].forEach((id) => document.getElementById(id).addEventListener('change', syncLayersBox));
syncLayersBox();
// Layers with items beneath them have an expand/collapse arrow; everything starts collapsed each time the panel opens.
function collapseLayerSections() {
    for (const sec of document.querySelectorAll('#grid-selector .lb-section.open')) { sec.classList.remove('open'); const b = sec.querySelector('.lb-exp'); if (b) { b.setAttribute('aria-expanded', 'false'); b.title = 'Show the items beneath this layer'; } }
}
document.getElementById('grid-selector').addEventListener('click', (ev) => {
    const b = ev.target.closest && ev.target.closest('.lb-exp');
    if (!b) return;
    const open = b.closest('.lb-section').classList.toggle('open');
    b.setAttribute('aria-expanded', String(open));
    b.title = open ? 'Hide the items beneath this layer' : 'Show the items beneath this layer';
});

// ---- Data table for a vector layer (farms first; other layers can reuse openDataTable) ----------------------------------------
// Docked panel across the bottom of the map: sortable columns, a search box, a column chooser, and a link to the map (clicking a
// row zooms to that feature and clicking a feature on the map selects its row). Columns that could identify a person are off by default.
const tableState = { open: false, layer: null, sort: null, dir: 1, search: '', hidden: null, selected: null, rows: [] };
const tableHighlightSource = new VectorSource();
map.addLayer(new VectorLayer({ source: tableHighlightSource, zIndex: OVERLAY_Z_INDEX + 5, style: [
    new Style({ stroke: new Stroke({ color: 'rgba(0,0,0,0.6)', width: 5 }) }), new Style({ stroke: new Stroke({ color: '#ffffff', width: 2.5 }) })] }));
const TABLE_EXCLUDED = new Set(['FIELD_NUM', 'GEOM_SRC', 'DIST_M', 'LAT', 'LON', 'SRC_FOLDER', 'SRC_FILE', 'YIELD_CHECK']); // never shown in the table
const TABLE_SENSITIVE = /name|email|phone|owner|farmer|contact|address/i;
const TABLE_LAYERS = { farms: { title: 'Farms', source: () => farmSource, rows: () => filteredFarms(), layer: () => farmLayer } };
function tableColumns(feats) {
    const seen = new globalThis.Map();
    for (const f of feats) for (const [k, v] of Object.entries(f.getProperties())) {
        if (k === 'geometry' || APP_FEATURE_PROPS.has(k) || TABLE_EXCLUDED.has(k) || v === undefined || typeof v === 'object' && v !== null) continue;
        const c = seen.get(k) || { name: k, numeric: true, n: 0 };
        if (v !== null && v !== '') { c.n++; if (!(typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v))))) c.numeric = false; } // numbers stored as text ("76.4") still count as numbers
        seen.set(k, c);
    }
    return [...seen.values()].filter((c) => c.n > 0);
}
function tableCell(v, numeric) {
    if (v === null || v === undefined || v === '') return '';
    if (numeric && (typeof v === 'number' || (typeof v === 'string' && isFinite(Number(v))))) { v = Number(v); return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100); }
    return escapeHtml(String(v));
}
function renderDataTable() {
    const panel = document.getElementById('table-panel'), def = TABLE_LAYERS[tableState.layer];
    if (!tableState.open || !def) { panel.hidden = true; return; }
    const feats = def.rows();
    const cols = tableColumns(feats);
    if (!tableState.hidden) tableState.hidden = new Set(cols.filter((c) => TABLE_SENSITIVE.test(c.name)).map((c) => c.name));
    const shown = cols.filter((c) => !tableState.hidden.has(c.name));
    const q = tableState.search.trim().toLowerCase();
    let rows = feats.map((f) => ({ f, p: f.getProperties() }));
    if (q) rows = rows.filter(({ p }) => shown.some((c) => String(p[c.name] ?? '').toLowerCase().includes(q)));
    if (tableState.sort) {
        // Default rule for every column: values that are numbers (or numbers stored as text) sort by number, anything else sorts as text; blanks go last.
        const k = tableState.sort, isNum = (v) => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v)));
        rows.sort((a, b) => {
            const x = a.p[k], y = b.p[k];
            if (x == null || x === '') return (y == null || y === '') ? 0 : 1;
            if (y == null || y === '') return -1;
            if (isNum(x) && isNum(y)) return (Number(x) - Number(y)) * tableState.dir;
            if (isNum(x) !== isNum(y)) return isNum(x) ? -1 : 1; // numbers before text, whichever way it is sorted
            return String(x).localeCompare(String(y), undefined, { numeric: true }) * tableState.dir;
        });
    }
    tableState.rows = rows;
    const keep = panel.querySelector('.tp-scroll');
    const scroll = keep ? [keep.scrollTop, keep.scrollLeft] : [0, 0];
    const keepSearch = document.activeElement && document.activeElement.classList.contains('tp-search');
    panel.innerHTML = `<div class="tp-grip" data-tp-grip></div><div class="tp-head"><span class="tp-title">${def.title}</span><span class="tp-count">${rows.length.toLocaleString('en-US')}${q || rows.length !== feats.length ? ' of ' + feats.length.toLocaleString('en-US') : ''} rows</span>`
        + `<input type="search" class="tp-search" placeholder="Search" aria-label="Search the table" value="${escapeHtml(tableState.search)}"><button type="button" class="tp-btn" data-tp-cols>Columns</button><button type="button" class="tp-x" data-tp-close title="Close" aria-label="Close the table">&times;</button>`
        + `<div class="tp-cols" hidden>${cols.map((c) => `<label><input type="checkbox" data-tp-col="${escapeHtml(c.name)}"${tableState.hidden.has(c.name) ? '' : ' checked'}> ${escapeHtml(c.name)}</label>`).join('')}</div></div>`
        + `<div class="tp-scroll"><table><thead><tr>${shown.map((c) => `<th class="${c.numeric ? 'num' : ''}" data-tp-sort="${escapeHtml(c.name)}">${escapeHtml(c.name)}${tableState.sort === c.name ? (tableState.dir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr></thead><tbody>`
        + rows.map(({ f, p }, i) => `<tr data-tp-row="${i}"${f === tableState.selected ? ' class="sel"' : ''}>${shown.map((c) => `<td class="${c.numeric ? 'num' : ''}">${tableCell(p[c.name], c.numeric)}</td>`).join('')}</tr>`).join('')
        + '</tbody></table></div>';
    panel.hidden = false;
    const sc = panel.querySelector('.tp-scroll'); sc.scrollTop = scroll[0]; sc.scrollLeft = scroll[1];
    if (keepSearch) { const si = panel.querySelector('.tp-search'); si.focus(); si.setSelectionRange(si.value.length, si.value.length); }
}
function openDataTable(layerKey) {
    tableState.layer = layerKey; tableState.open = true; tableState.sort = null; tableState.search = ''; tableState.hidden = null; tableState.selected = null;
    document.getElementById('farms-table-button').classList.add('on');
    renderDataTable();
}
function closeDataTable() {
    tableState.open = false; tableState.selected = null; tableHighlightSource.clear();
    document.getElementById('farms-table-button').classList.remove('on');
    renderDataTable();
}
function tableSelect(f, zoom) {
    tableState.selected = f; tableHighlightSource.clear();
    if (f) { tableHighlightSource.addFeature(new Feature(f.getGeometry().clone())); if (zoom) map.getView().fit(f.getGeometry().getExtent(), { padding: [60, 60, 340, 400], duration: 400, maxZoom: 17 }); }
    const panel = document.getElementById('table-panel');
    panel.querySelectorAll('tr.sel').forEach((r) => r.classList.remove('sel'));
    const i = tableState.rows.findIndex((r) => r.f === f), row = i >= 0 && panel.querySelector(`tr[data-tp-row="${i}"]`);
    if (row) { row.classList.add('sel'); if (!zoom) row.scrollIntoView({ block: 'nearest' }); }
}
{
    const panel = document.getElementById('table-panel');
    document.getElementById('farms-table-button').addEventListener('click', () => {
        if (tableState.open) closeDataTable(); else { openDataTable('farms'); setLayersPanel(false); } // the Layers panel steps aside so the table has the room
    });
    panel.addEventListener('click', (ev) => {
        const t = ev.target;
        if (t.closest('[data-tp-close]')) return closeDataTable();
        if (t.closest('[data-tp-cols]')) { const c = panel.querySelector('.tp-cols'); c.hidden = !c.hidden; return; }
        const th = t.closest('[data-tp-sort]');
        if (th) { const k = th.dataset.tpSort; if (tableState.sort === k) tableState.dir = -tableState.dir; else { tableState.sort = k; tableState.dir = 1; } return renderDataTable(); }
        const tr = t.closest('[data-tp-row]');
        if (tr) tableSelect(tableState.rows[Number(tr.dataset.tpRow)].f, true);
    });
    panel.addEventListener('change', (ev) => {
        const c = ev.target.closest && ev.target.closest('[data-tp-col]');
        if (!c) return;
        if (c.checked) tableState.hidden.delete(c.dataset.tpCol); else tableState.hidden.add(c.dataset.tpCol);
        renderDataTable();
        panel.querySelector('.tp-cols').hidden = false;
    });
    panel.addEventListener('input', (ev) => { if (ev.target.classList.contains('tp-search')) { tableState.search = ev.target.value; renderDataTable(); } });
    panel.addEventListener('pointerdown', (ev) => { // drag the top edge to resize
        if (!ev.target.closest('[data-tp-grip]')) return;
        const startY = ev.clientY, startH = panel.offsetHeight;
        const move = (e) => { panel.style.height = Math.max(140, Math.min(window.innerHeight - 120, startH + startY - e.clientY)) + 'px'; };
        const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
        window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    });
    map.on('singleclick', (ev) => { // a farm clicked on the map selects its row
        if (!tableState.open) return;
        const f = map.forEachFeatureAtPixel(ev.pixel, (feat) => (tableState.rows.some((r) => r.f === feat) ? feat : undefined), { layerFilter: (l) => l === farmLayer });
        if (f) tableSelect(f, false);
    });
    let tt = null;
    const refresh = () => { clearTimeout(tt); tt = setTimeout(() => { if (tableState.open) renderDataTable(); }, 300); };
    farmSource.on('addfeature', refresh);
    document.getElementById('farm-crop-filter').addEventListener('change', refresh);
}
// The Layers panel opens from a button in the map controls (bottom right) and closes again with the button, Esc, a click on the map.
document.body.appendChild(document.getElementById('grid-selector'));
const layersBtnEl = document.createElement('div');
layersBtnEl.className = 'ol-control ol-layers-btn';
layersBtnEl.innerHTML = '<button type="button" title="Layers" aria-label="Layers" aria-expanded="false"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 12.5l9 5 9-5"/><path d="M3 17l9 5 9-5"/></svg></button>';
map.addControl(new Control({ element: layersBtnEl }));
function setLayersPanel(open) {
    const panel = document.getElementById('grid-selector');
    if (open && !panel.classList.contains('open')) collapseLayerSections();
    panel.classList.toggle('open', open);
    document.body.classList.toggle('layers-open', open);
    layersBtnEl.classList.toggle('on', open);
    layersBtnEl.querySelector('button').setAttribute('aria-expanded', String(open));
    layersBtnEl.querySelector('button').style.color = open ? 'white' : '';
}
layersBtnEl.querySelector('button').addEventListener('click', () => setLayersPanel(!document.getElementById('grid-selector').classList.contains('open')));
document.getElementById('lb-close').addEventListener('click', () => setLayersPanel(false));
window.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && document.getElementById('grid-selector').classList.contains('open')) setLayersPanel(false); });
map.on('click', () => { if (document.getElementById('grid-selector').classList.contains('open')) setLayersPanel(false); });
document.getElementById('agent-collapse').addEventListener('click', (event) => {
    const c = agentUi.panel.classList.toggle('collapsed');
    event.currentTarget.innerHTML = c ? '+' : '&minus;';
});
window.addEventListener('sotw-auth', () => { if (current_user && agentState.waiting && !agentState.busy) agentShow(agentState.i); });
agentShow(0);
// Jump straight to a step: ?step=<id> in the address, or agentJump('<id>') from the console. Every earlier step is run with
// its usual answer, so the map and the choices are set up as if you had clicked through. Step ids: sites, crop, grid,
// landcover, yield, yieldfield, yieldtool, yieldmetric, optimum, handoff, rollout, strategy.
const AGENT_DEFAULT_REPLIES = { sites: 'Use these farms', crop: 'All crops', grid: 'Go with BLM cells', landcover: 'Carry on', yield: 'Use satellite data', yieldfield: 'YIELD', yieldmetric: 'Peak NDVI' };
async function agentJump(id) {
    const target = AGENT_TURNS.findIndex((t) => t.id === id);
    if (target < 0) { console.warn('Unknown step:', id, 'Steps:', AGENT_TURNS.map((t) => t.id).join(', ')); return; }
    agentState.busy = true;
    try {
        while (!current_user) await new Promise((r) => window.addEventListener('sotw-auth', r, { once: true }));
        agentState.hist = [];
        for (let i = 0; i < target; i++) {
            const turn = AGENT_TURNS[i];
            agentState.i = i;
            if (turn.skip && turn.skip()) continue;
            const q = await turn.prepare();
            if (turn.id === 'yieldtool') { agentState.hist.push({ id: turn.id, reply: 'Satellite yield assessment', tool: 'yield' }); continue; }
            const replies = (q && q.replies) || [];
            const reply = replies.includes(AGENT_DEFAULT_REPLIES[turn.id]) ? AGENT_DEFAULT_REPLIES[turn.id] : replies[0];
            if (!reply) continue;
            await turn.apply(reply);
            agentState.hist.push({ id: turn.id, reply });
        }
    } catch (e) { console.error('Jump failed:', e); }
    agentState.busy = false;
    agentShow(target);
}
window.agentJump = agentJump;
{ const step = new URLSearchParams(window.location.search).get('step'); if (step) agentJump(step); }

// ---- Opening screen -------------------------------------------------------------------------------------------------------------
// Opens on a lookalike of the Restor site (the network of sites in yellow, one "Restor Intelligence" button). While that screen
// is up the tool finds the farms and loads the satellite data, so the button opens the agent on its first message with nothing left
// to wait for (the early steps are then clicked through by hand). 
let demoSavedView = null, demoHiddenLayers = [];
function demoShowLanding() {
    const box = document.getElementById('demo-landing');
    if (!box.querySelector('.dl-logo svg')) box.querySelector('.dl-logo').innerHTML = restorLogoSvg(54, 32);
    document.getElementById('dl-count').textContent = farmSource.getFeatures().length.toLocaleString();
    // only the base map and the site outlines stay on show behind the landing screen
    demoHiddenLayers = map.getLayers().getArray().filter((l) => l !== farmLayer && (l.getZIndex() || 0) >= OVERLAY_Z_INDEX && l.getVisible());
    demoHiddenLayers.forEach((l) => l.setVisible(false));
    const view = map.getView();
    demoSavedView = { center: view.getCenter(), zoom: view.getZoom() };
    // frame the main cluster of sites: the middle 80% on each axis, so a few far-off outliers do not zoom the map right out
    const pts = farmSource.getFeatures().map((f) => { const e = f.getGeometry().getExtent(); return [(e[0] + e[2]) / 2, (e[1] + e[3]) / 2]; });
    if (pts.length) {
        const cut = (k) => { const v = pts.map((p) => p[k]).sort((x, y) => x - y); return [v[Math.floor(v.length * 0.1)], v[Math.min(v.length - 1, Math.ceil(v.length * 0.9) - 1)]]; };
        const [x0, x1] = cut(0), [y0, y1] = cut(1);
        view.fit([x0, y0, x1, y1], { padding: [100, 60, 60, 340], duration: 0 });
    }
    demoState.landing = true; farmLayer.changed();
    document.body.classList.add('demo-landing');
    box.hidden = false;
    const btn = document.getElementById('demo-start');
    btn.disabled = false; box.classList.remove('loading');
}
function demoStart() {
    const box = document.getElementById('demo-landing');
    demoState.landing = false;
    demoHiddenLayers.forEach((l) => l.setVisible(true)); demoHiddenLayers = [];
    farmLayer.changed();
    box.hidden = true;
    const badge = document.getElementById('demo-badge');
    badge.querySelector('img').src = `${import.meta.env.BASE_URL}restor-intelligence.jpg`; // the official Restor Intelligence logo
    badge.hidden = false;
    document.body.classList.add('demo-badge-on');
    document.body.classList.remove('demo-landing');
    // the map stays on the framed overview of all the sites (it does not fly back to the tool's usual starting view)
}
document.getElementById('demo-start').addEventListener('click', demoStart);
async function demoInit() {
    const box = document.getElementById('demo-landing');
    while (!current_user) await new Promise((r) => window.addEventListener('sotw-auth', r, { once: true })); // the sign-in button stays available until then
    document.body.classList.add('demo-landing');
    demoState.landing = true; farmLayer.changed();
    box.classList.add('loading'); box.hidden = false;
    document.getElementById('demo-start').disabled = true;
    // the agent starts at its first message as usual; wait here until it has found the farms, so there is no "Finding your farms" wait on video
    for (let i = 0; i < 180 && !(agentState.sites && !agentState.busy); i++) await new Promise((r) => setTimeout(r, 500));
    try { await ensureCubes(); } catch (e) { console.warn('Demo: satellite data not preloaded', e); }
    demoShowLanding();
}
demoInit();
if (IS_LOCAL_DEV) window.__demo = { show: demoShowLanding, start: demoStart };
if (IS_LOCAL_DEV) {
    // Test hook (localhost only): pretend a few sites are loaded so the conversation can be tried without signing in.
    window.__agent = { map, state: agentState, turns: AGENT_TURNS, show: agentShow, async cube() { return cubeBoundsLonLat(await loadNdviData()); }, demo() {
        const crops = ['WHEAT', 'BARLEY', 'WHEAT', 'OATS', 'WHEAT', 'BARLEY'];
        crops.forEach((crop, k) => {
            const lon = -119.2 + k * 0.05, lat = 46.2 + (k % 2) * 0.04;
            const f = new Feature({ geometry: new Polygon([[[lon, lat], [lon + 0.03, lat], [lon + 0.03, lat + 0.02], [lon, lat + 0.02], [lon, lat]]]), CROP: crop, ACRES: 250 + k * 40, FIELD_ID: `demo${k}` });
            farmSource.addFeature(f);
        });
        agentState.demo = true;
        agentState.sites = agentSummariseSites();
        agentShow(0);
    } };
}


// ---------------------------------------------------------------------------
// Tool windows can be dragged by their title bar (or the grey tool band).
// ---------------------------------------------------------------------------
function makeDraggable(win, handleSelectors) {
    const handles = handleSelectors.map((q) => win.querySelector(q)).filter(Boolean);
    handles.forEach((h) => { h.style.cursor = 'move'; });
    let drag = null;
    const onDown = (event) => {
        if (event.button !== 0 || event.target.closest('button, input, select, a, label')) return;
        const rect = win.getBoundingClientRect(), parent = (win.offsetParent || document.body).getBoundingClientRect();
        drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top, ox: parent.left, oy: parent.top, w: rect.width, h: rect.height };
        win.style.right = 'auto'; win.style.bottom = 'auto';
        win.style.left = `${rect.left - parent.left}px`; win.style.top = `${rect.top - parent.top}px`;
        document.body.style.userSelect = 'none';
        event.preventDefault();
        event.stopPropagation();
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
    };
    const onMove = (event) => {
        if (!drag) return;
        const x = Math.min(Math.max(event.clientX - drag.dx, 0), window.innerWidth - 80);
        const y = Math.min(Math.max(event.clientY - drag.dy, 0), window.innerHeight - 40);
        win.style.left = `${x - drag.ox}px`;
        win.style.top = `${y - drag.oy}px`;
        event.stopPropagation();
    };
    const onUp = () => {
        drag = null;
        document.body.style.userSelect = '';
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
    };
    handles.forEach((h) => h.addEventListener('pointerdown', onDown));
}
makeDraggable(document.getElementById('ndvi-panel'), ['#tool-band', '#ndvi-panel-header']);
makeDraggable(document.getElementById('yield-chart-dialog'), ['#yc-tool-band', '#yield-chart-header']);


// ---------------------------------------------------------------------------
// Account panel (avatar, top right): profile and the constants used across the app. Kept per user in this browser's
// localStorage, so they apply in every session.
// ---------------------------------------------------------------------------
const CONSTANT_DEFS = [
    { group: 'Costs and prices', obj: CONSTANTS, prop: 'plantingCost', label: 'Planting cost', unit: '$ / ha', min: 0, step: 50, tip: 'Seedlings, planting and early care, per hectare of trees. Used for the cost in the cost-benefit line. US NRCS tree and shrub establishment scenarios (practice 612) put hand planting with tree protection at about $1,300 per acre (about $3,200 per hectare); larger mechanical plantings cost less.' },
    { group: 'Costs and prices', obj: CONSTANTS, prop: 'cropPrice', label: 'Crop price', unit: '$ / t', min: 0, step: 5, tip: 'Farm-gate price used to value the extra production. Typical US grain prices are $180 to $280 per tonne.' },
];
CONSTANT_DEFS.forEach((d) => { d.def = d.obj[d.prop]; });
const account = { profile: { name: '', org: '', role: '' } };
const accountKey = () => `sotw-account:${current_user ? current_user.uid : ''}`;
function saveAccount() {
    if (!current_user) return;
    const constants = {};
    for (const d of CONSTANT_DEFS) if (d.obj[d.prop] !== d.def) constants[d.prop] = d.obj[d.prop];
    try { localStorage.setItem(accountKey(), JSON.stringify({ profile: account.profile, constants })); } catch (e) { /* storage full or blocked */ }
}
function applyConstantsChanged() {
    const t = document.getElementById('reforest-target');
    if (t && String(t.value) !== String(CONSTANTS.defaultTarget) && !account.targetTouched) { t.value = CONSTANTS.defaultTarget; t.dispatchEvent(new Event('input', { bubbles: true })); }
    try { if (designState.data && designState.edit) renderDesignPanel(); } catch (e) { /* design panel not open */ }
    try { const dlg = document.getElementById('yield-chart-dialog'); if (dlg && !dlg.hidden) drawYieldChart(); } catch (e) { /* chart not open */ }
}
function loadAccount() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(accountKey()) || '{}'); } catch (e) { /* ignore a damaged entry */ }
    for (const d of CONSTANT_DEFS) { const v = saved.constants && saved.constants[d.prop]; d.obj[d.prop] = Number.isFinite(v) ? v : d.def; }
    account.profile = { name: '', org: '', role: '', ...(saved.profile || {}) };
    applyConstantsChanged();
    renderAccountPanel();
}
function resetAccount() {
    for (const d of CONSTANT_DEFS) d.obj[d.prop] = d.def;
    account.profile = { name: '', org: '', role: '' };
    applyConstantsChanged();
}
const accountPanel = document.getElementById('account-panel');
function renderAccountPanel() {
    if (!current_user) { accountPanel.innerHTML = ''; return; }
    const u = current_user, p = account.profile;
    const tab = account.tab || 'profile';
    const field = (id, label, value, ph, ro) => `<label class="ac-field"><span>${label}</span><input type="text" id="${id}" value="${escapeHtml(value)}" placeholder="${ph}"${ro ? ' readonly' : ''}></label>`;
    const rows = CONSTANT_DEFS.map((d, i) => `<label class="ac-const" title="${escapeHtml(d.tip)}"><span>${d.label}</span><input type="number" data-c="${i}" value="${d.obj[d.prop]}" min="${d.min ?? ''}" max="${d.max ?? ''}" step="${d.step}"><em>${d.unit}</em></label>`).join('');
    // Both tabs are always in the panel, stacked in one grid cell, so the box keeps the height of the taller one.
    const profilePane = `<div class="ac-me">${u.photoURL ? `<img src="${u.photoURL}" alt="" referrerpolicy="no-referrer">` : ''}<div><b>${escapeHtml(p.name || u.displayName || '')}</b><div>${escapeHtml(u.email || '')}</div></div></div>
        ${field('ac-name', 'Name', p.name || u.displayName || '', 'Your name')}
        ${field('ac-email', 'Email', u.email || '', '', true)}
        ${field('ac-org', 'Organization', p.org, 'e.g. Restor')}`;
    const assumptionsPane = `<div class="ac-note">The figures the analysis uses for costs and benefits, in every session. Hover a label for what it means. Saved in this browser.</div>${rows}
        <button type="button" id="ac-reset" class="ac-btn">Reset to defaults</button>`;
    accountPanel.innerHTML = `<div class="ac-head"><span>Your account</span><button type="button" id="account-close" aria-label="Close">&times;</button></div>
      <div class="ac-tabs"><button type="button" data-tab="profile" class="${tab === 'profile' ? 'on' : ''}">Profile</button><button type="button" data-tab="assumptions" class="${tab === 'assumptions' ? 'on' : ''}">Assumptions</button></div>
      <div class="ac-body"><div class="ac-panes"><div class="ac-pane${tab === 'profile' ? ' on' : ''}">${profilePane}</div><div class="ac-pane${tab === 'assumptions' ? ' on' : ''}">${assumptionsPane}</div></div><button type="button" id="ac-signout" class="ac-btn ac-out">Sign out</button></div>`;
    accountPanel.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => { account.tab = b.dataset.tab; accountPanel.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('on', x === b)); accountPanel.querySelectorAll('.ac-pane').forEach((p, i) => p.classList.toggle('on', (i === 0) === (b.dataset.tab === 'profile'))); }));
    document.getElementById('account-close').addEventListener('click', () => { accountPanel.hidden = true; });
    for (const [id, key] of [['ac-name', 'name'], ['ac-org', 'org']]) {
        const el = document.getElementById(id);
        if (el) el.addEventListener('input', (e) => { account.profile[key] = e.target.value; saveAccount(); });
    }
    accountPanel.querySelectorAll('[data-c]').forEach((inp) => inp.addEventListener('input', () => {
        const d = CONSTANT_DEFS[Number(inp.dataset.c)], v = parseFloat(inp.value);
        if (!Number.isFinite(v) || v < (d.min ?? -Infinity) || v > (d.max ?? Infinity)) return; // ignore a half-typed or out-of-range number
        d.obj[d.prop] = v;
        saveAccount();
        applyConstantsChanged();
    }));
    const reset = document.getElementById('ac-reset');
    if (reset) reset.addEventListener('click', () => {
        for (const d of CONSTANT_DEFS) d.obj[d.prop] = d.def;
        saveAccount(); applyConstantsChanged(); renderAccountPanel();
    });
    document.getElementById('ac-signout').addEventListener('click', async () => {
        accountPanel.hidden = true;
        await signOut(auth);
        current_user = null;
        updateLoginButton();
    });
}
function toggleAccountPanel() {
    if (!current_user) return;
    if (accountPanel.hidden) renderAccountPanel();
    accountPanel.hidden = !accountPanel.hidden;
}
document.addEventListener('pointerdown', (e) => {
    if (!accountPanel.hidden && !accountPanel.contains(e.target) && !document.getElementById('login-button').contains(e.target)) accountPanel.hidden = true;
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') accountPanel.hidden = true; });
window.addEventListener('sotw-auth', () => {
    if (current_user) loadAccount(); else { accountPanel.hidden = true; resetAccount(); renderAccountPanel(); }
});
