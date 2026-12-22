// Base map, map buttons and the Layers panel behaviour, as in the Restor Intelligence demo (../../src/main.js).
import Control from 'ol/control/Control';
import TileLayer from 'ol/layer/Tile';
import XYZ from 'ol/source/XYZ';
import { apply } from 'ol-mapbox-style';

const OVERLAY_Z_INDEX = 10; // every layer below this is base map
const STYLE = 'https://api.maptiler.com/maps/satellite/style.json?key=67VOA297U9cciigsJVvm';
const OSM = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const MAPTILER = `&copy; <a href="https://www.maptiler.com/copyright/">MapTiler</a> ${OSM}`;
const BASEMAPS = {
    satellite: { name: 'Satellite imagery' },
    osm: { name: 'OpenStreetMap', url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: OSM, maxZoom: 19 },
    light: { name: 'Light', url: 'https://api.maptiler.com/maps/dataviz-light/256/{z}/{x}/{y}.png?key=67VOA297U9cciigsJVvm', attr: MAPTILER, maxZoom: 20 },
    dark: { name: 'Dark', url: 'https://api.maptiler.com/maps/dataviz-dark/256/{z}/{x}/{y}.png?key=67VOA297U9cciigsJVvm', attr: MAPTILER, maxZoom: 20 },
    topo: { name: 'Topographic', url: 'https://{a-c}.tile.opentopomap.org/{z}/{x}/{y}.png', attr: `Map data ${OSM}, SRTM | Style &copy; <a href="https://opentopomap.org">OpenTopoMap</a>`, maxZoom: 17 },
};

const button = (className, title, icon, onClick) => {
    const element = document.createElement('div');
    element.className = `ol-control ${className}`;
    element.innerHTML = `<button type="button" title="${title}" aria-label="${title}">${icon}</button>`;
    element.querySelector('button').addEventListener('click', onClick);
    return element;
};

export function initLayersPanel(map, zoomToData) {
    // ---- Base map
    let opacity = 1, on = true, styleLayers = [];
    const applyOpacity = () => map.getLayers().forEach((l) => { if ((l.getZIndex() || 0) < OVERLAY_Z_INDEX) l.setOpacity(on ? opacity : 0); });
    const tiles = {};
    for (const [key, b] of Object.entries(BASEMAPS)) {
        if (!b.url) continue;
        tiles[key] = new TileLayer({ visible: false, zIndex: 0, source: new XYZ({ url: b.url, attributions: b.attr, maxZoom: b.maxZoom, crossOrigin: 'anonymous' }) });
        map.addLayer(tiles[key]);
    }
    document.getElementById('lb-basemap').innerHTML = `<select id="basemap-choice" aria-label="Base map">${Object.entries(BASEMAPS).map(([k, b]) => `<option value="${k}">${b.name}</option>`).join('')}</select>`;
    const choice = document.getElementById('basemap-choice');
    const choose = () => {
        for (const [k, l] of Object.entries(tiles)) l.setVisible(k === choice.value);
        for (const l of styleLayers) l.setVisible(choice.value === 'satellite');
    };
    choice.addEventListener('change', choose);
    apply(map, STYLE).then(() => {
        styleLayers = map.getLayers().getArray().filter((l) => (l.getZIndex() || 0) < OVERLAY_Z_INDEX && !Object.values(tiles).includes(l));
        choose();
        applyOpacity();
    }).catch((e) => console.error('Basemap failed to load:', e));
    document.getElementById('basemap-toggle').addEventListener('change', (e) => { on = e.target.checked; applyOpacity(); });
    document.getElementById('basemap-opacity').addEventListener('input', (e) => {
        opacity = e.target.value / 100;
        document.getElementById('basemap-opacity-value').textContent = e.target.value;
        applyOpacity();
    });
    // The style's layers can reset their own opacity as the zoom changes.
    map.on('moveend', () => { if (opacity !== 1 || !on) applyOpacity(); });

    // ---- Map buttons (bottom right)
    map.addControl(new Control({ element: button('ol-zoom-farms', 'Zoom to the data area', '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg>', zoomToData) }));
    const panel = document.getElementById('grid-selector');
    const collapse = () => panel.querySelectorAll('.lb-section.open').forEach((s) => { s.classList.remove('open'); s.querySelector('.lb-exp').setAttribute('aria-expanded', 'false'); });
    let layersButton;
    const setOpen = (open) => {
        if (open && !panel.classList.contains('open')) collapse();
        panel.classList.toggle('open', open);
        document.body.classList.toggle('layers-open', open);
        layersButton.classList.toggle('on', open);
        layersButton.querySelector('button').setAttribute('aria-expanded', String(open));
        layersButton.querySelector('button').style.color = open ? 'white' : '';
    };
    layersButton = button('ol-layers-btn', 'Layers', '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 12.5l9 5 9-5"/><path d="M3 17l9 5 9-5"/></svg>', () => setOpen(!panel.classList.contains('open')));
    map.addControl(new Control({ element: layersButton }));
    document.getElementById('lb-close').addEventListener('click', () => setOpen(false));
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panel.classList.contains('open')) setOpen(false); });
    map.on('click', () => { if (panel.classList.contains('open')) setOpen(false); });
    panel.addEventListener('click', (e) => {
        const b = e.target.closest('.lb-exp');
        if (!b) return;
        const open = b.closest('.lb-section').classList.toggle('open');
        b.setAttribute('aria-expanded', String(open));
        b.title = open ? 'Hide the items beneath this layer' : 'Show the items beneath this layer';
    });
}
