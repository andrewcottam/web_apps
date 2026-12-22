# Crop Fingerprints

A debugging tool for working out how to classify crops from NDVI time series. Click a pixel to compare its Sentinel-2 NDVI curve with the crop the USDA recorded there in each year.

Live: https://andrewcottam.github.io/web_apps/restor-intelligence/crop-fingerprints/

## 📑 Table of Contents

- [Using it](#using-it)
- [Data](#data)
- [How the estimates work](#how-the-estimates-work)
- [Running locally](#running-locally)
- [Deploying](#deploying)

## Using it

- **Layers (button above the zoom controls, bottom right):** the demo's Layers panel, with the base map, the satellite data extent, NDVI and crop type. Each has an opacity slider. Under crop type you can untick individual crops; developed, woody wetlands, forest and open water start unticked. The layer switched on last is drawn on top.
- **Click a pixel:** opens the chart window from the Restor Intelligence satellite yield assessment, with the crop, peak and estimated harvest for the highlighted year. Drag it by its title bar; resize it from the right edge, bottom edge or corner. The pixel is kept in the URL.
- **Chart:** click a marker to map that date. ← → step through dates, or through crop years when the crop layer is on top. With no date picked, ↑ ↓ highlight a year.
- **Settings (cog):** stacked by year or continuous timeline, year colours (including by crop type), NDVI or true-colour imagery, max cloud threshold and the advanced options.
- **Views (selector in the pixel window):** *Chart* overlays the years, with each year's crop beside it and a banner underneath for the selected marker's year. Click a crop name there to show only that crop's years, and again to show all. *Seasons* draws one bar per year from green-up to harvest. *Rotation* shows a row per crop against the years, with a pixel summary: crop counts and how regular the rotation is (the share of years matching the crop N years earlier, for the best N from 1 to 6, against the share expected by chance). *By crop* overlays the curves of the years (from 2017) a crop was grown, then shows the whole rotation from 2008. Click a year in any view to map its crop.

The chart window and the styles are generated from `../src` (`src/yield_panel.js` and the first style block of `src/index.html`), and `src/layers.js` follows the demo's Layers panel. They are copies, so later changes to the demo are not picked up automatically.

## Data

Both cubes are public zarr stores in `gs://restor-datacube`, covering one area each. The default is `star-of-the-west` in Michigan; open another with `?site=slug`. Both load fully on start (the NDVI cube takes about 1.2 GB of memory) and are kept in the browser's IndexedDB.

| Cube | Folder | Resolution | Covers |
| --- | --- | --- | --- |
| NDVI | `sentinel2_ndvi/` | 10 m | May 2017 to November 2026 (default area) |
| Crop type ([USDA Cropland Data Layer](https://nassgeodata.gmu.edu/CropScape/)) | `crops/` | 30 m | 2008 to 2025 |

The `build-aoi-datacubes` Claude skill ([.claude/skills](../../.claude/skills/build-aoi-datacubes/SKILL.md)) builds the cubes for a new US area. Notes on the crop cube:

- The crop classes are recovered from the colours of the USDA's map images, so classes that share a colour are merged: all developed classes show as "Developed" and all forest types as "Forest".
- The years 2024 and 2025 agree less well with USDA point values than earlier years, mostly at field edges.

## How the estimates work

The curve for each year is smoothed with a 3-point median. The peak is the highest value from March to November. Green-up and harvest are where the curve crosses half way between the year's low (10th percentile) and its peak, before and after it. These are rules of thumb to test against, not measurements.

## Running locally

```bash
cd src
npm install
npm start
```

Open http://localhost:5173/web_apps/restor-intelligence/crop-fingerprints/. The bucket only accepts ports 5173 and 5177. No sign-in is needed.

## Deploying

```bash
cd src
npm run build
```

Commit the built files with the source and push to `gh-pages`.
