// GENERATED from ../../src/main.js (the Restor Intelligence satellite yield assessment panel), so that the chart and its
// settings window look and behave exactly as they do there. The app-specific parts are supplied by main.js through `host`.
export const host = {};
const renderNdviRaster = (...a) => host.renderNdviRaster(...a);
const renderRgbRaster = (...a) => host.renderRgbRaster(...a);
const loadRgbData = () => host.loadRgbData();
const ensureProjectionRegistered = (crs) => host.ensureProjectionRegistered(crs);
const findNearestDateIndex = (...a) => host.findNearestDateIndex(...a);
const hideNdviLegend = () => host.hideNdviLegend();
const drawSeasonOverlay = (year) => host.onHighlight(year); // the yield tool shades a season here

function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const NDVI_PALETTE = [
    [165, 0, 38], [215, 48, 39], [244, 109, 67], [253, 174, 97], [254, 224, 139],
    [255, 255, 191], [217, 239, 139], [166, 217, 106], [102, 189, 99], [26, 152, 80], [0, 104, 55],
];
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
    crop: { label: 'Crop type', crop: true }, // Crop Fingerprints only: each year in its crop's colour
};
let yearColorCount = 1; // number of years in the chart being drawn
let yearList = []; // and which years they are
function rampColor(stops, t) {
    const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
    const n = stops.length - 1, x = Math.min(n - 1e-9, Math.max(0, t * n)), i = Math.floor(x), f = x - i;
    const a = hex(stops[i]), b = hex(stops[i + 1]);
    return `rgb(${a.map((v, k) => Math.round(v + (b[k] - v) * f)).join(',')})`;
}
function yearColor(index, count = yearColorCount) {
    const ramp = YEAR_RAMPS[chartConfig.yearRamp] || YEAR_RAMPS.original;
    if (ramp.crop) return host.cropColour(yearList[index]);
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
let CHART_HEIGHT = 275; // 10% larger than the original 420x250; grows when the panel is dragged taller
let CHART_WIDTH = 462; // in chart units; grows when the panel is dragged wider (see np-resize)
const CHART_MARGIN = { top: 14, right: 12, bottom: 34, left: 34 };
let CHART_PLOT_WIDTH = CHART_WIDTH - CHART_MARGIN.left - CHART_MARGIN.right;
let CHART_PLOT_HEIGHT = CHART_HEIGHT - CHART_MARGIN.top - CHART_MARGIN.bottom;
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
    yearList = years;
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

function clearYearHover() {
    host.onHighlight(null);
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


export function bindPanel() {
    // Clicking a slider's value resets it to its default (the markup's value attribute).
    for (const [sliderId, valueId] of [['ndvi-settings-cloud', 'ndvi-settings-cloud-value']]) {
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
}

// Called once the panel exists.
export function bindWindow() {
// The satellite yield assessment and spatial design panel (anchored top left) has three ways to resize:
// its bottom-right corner makes it bigger, the chart and the design content scaling with its width;
// its right edge makes only the farm's NDVI chart wider, and its bottom edge only taller (same text size either way).
{
    const panel = document.getElementById('ndvi-panel');
    const dragToResize = (handle, mode) => { // mode: 'scale', 'wider' or 'taller'
        let drag = null, raf = 0;
        handle.addEventListener('pointerdown', (e) => {
            const box = mode !== 'scale' && document.getElementById('ndvi-chart')?.getBoundingClientRect();
            // screen pixels per chart unit, which stays the same while the chart is stretched
            drag = { x: e.clientX, y: e.clientY, w: panel.offsetWidth, scale: box ? box.width / CHART_WIDTH : 0, chartHeight: CHART_HEIGHT,
                // the tallest the chart can get while the panel stays inside the window
                maxGrow: window.innerHeight - 8 - panel.getBoundingClientRect().bottom };
            handle.setPointerCapture(e.pointerId);
            e.preventDefault();
        });
        handle.addEventListener('pointermove', (e) => {
            if (!drag) return;
            drag.dy = Math.min(drag.maxGrow, e.clientY - drag.y);
            if (mode !== 'taller') panel.style.width = Math.max(380, Math.min(window.innerWidth - 40, drag.w + (e.clientX - drag.x))) + 'px';
            if (!drag.scale || raf) return;
            raf = requestAnimationFrame(() => {
                raf = 0;
                const wrap = document.querySelector('#ndvi-panel-body .ndvi-chart-svg-wrap');
                if (!wrap || !drag?.scale) return;
                if (mode === 'taller') {
                    CHART_HEIGHT = Math.max(180, drag.chartHeight + drag.dy / drag.scale);
                    CHART_PLOT_HEIGHT = CHART_HEIGHT - CHART_MARGIN.top - CHART_MARGIN.bottom;
                } else {
                    CHART_WIDTH = wrap.getBoundingClientRect().width / drag.scale;
                    CHART_PLOT_WIDTH = CHART_WIDTH - CHART_MARGIN.left - CHART_MARGIN.right;
                }
                applyViewMode();
            });
        });
        const end = () => { drag = null; };
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
    };
    dragToResize(document.getElementById('np-resize'), 'scale');
    dragToResize(document.getElementById('np-resize-x'), 'wider');
    dragToResize(document.getElementById('np-resize-y'), 'taller');
}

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
return makeDraggable;
}



export { escapeHtml, chartConfig, ndviToColor, renderNdviChart, selectObservation, setYearHovered, applyRestingHighlight };
export const selection = () => selectedIndex;
export const analysis = () => currentAnalysis;
