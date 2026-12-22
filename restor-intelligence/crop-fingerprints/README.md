# Crop Fingerprints

A debugging tool for working out how to classify crops from NDVI time series. Click a pixel to compare its Sentinel-2 NDVI curve with the crop the USDA recorded there in each year.

Live (once pushed): https://andrewcottam.github.io/web_apps/restor-intelligence/crop-fingerprints/

## 📑 Table of Contents

- [Using it](#using-it)
- [Data](#data)
- [How the estimates work](#how-the-estimates-work)
- [Running locally](#running-locally)
- [Deploying](#deploying)

## Using it

- **Map:** switch between NDVI, crop type or neither. ← → step through dates (NDVI) or years (crop type).
- **Click a pixel:** shows its NDVI series, its crop rotation and a table by year. The pixel is kept in the URL.
- **Chart:** "By year" overlays the years; "Timeline" runs them end to end with each year shaded by its crop. Click a point to map that date. ↑ ↓ highlight a year.
- **Max cloud:** scenes with a higher share of masked pixels are left out of the chart and the date stepping.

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
