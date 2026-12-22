---
name: build-aoi-datacubes
description: Build the data cubes (Sentinel-2 NDVI, optional true-colour RGB, USDA crop type) for a new area of interest in the contiguous US and put them in gs://restor-datacube, so it can be viewed in Crop Fingerprints. Use when the user asks to add a new area or AOI, build or refresh datacubes, or run the crop pipeline somewhere else. US only.
---

# Build data cubes for a US area

`build_aoi_cubes.py`, beside this file, does the whole job.

## What you need from the user

- **The area:** a bounding box in lon/lat, or a place or polygon you can turn into one. Show the box and its size before building. If they give a farm or town name, confirm the box with them.
- **A slug:** lower case with hyphens, e.g. `saginaw-east`. Suggest one.
- **Layers:** default `ndvi crops`. Add `rgb` only if they want true-colour imagery (the Restor Intelligence yield tool uses it; Crop Fingerprints does not).

## Run it

Needs `gcloud` signed in with write access to `gs://restor-datacube`. Use a throwaway venv:

```bash
python3 -m venv /tmp/aoi-venv && /tmp/aoi-venv/bin/pip install -q "zarr<3" numpy pillow pyproj
```

```bash
/tmp/aoi-venv/bin/python .claude/skills/build-aoi-datacubes/build_aoi_cubes.py --slug SLUG --bbox MINLON MINLAT MAXLON MAXLAT --dry-run
```

Then run it without `--dry-run`, in the background: crops take a few minutes, NDVI over the whole archive can take most of an hour.

## Rules

- **US only:** the contiguous 48 states. Alaska and Hawaii are refused too.
- **Size:** 150 km² at most by default, because the web app holds the whole NDVI cube in memory (about 125 km² is about 1.2 GB). Only pass `--allow-large` if the user accepts that the app may fail to load it.
- **Never reuse a slug for a different box.** The Cloud Function updates an existing cube in place and only compares its width, height and map zone, so a different box of the same size would mix two places. `--update` is only for bringing the same box up to date.
- The bucket is public. Do not put anything sensitive in a slug.
- Do not edit the Cloud Function to make a build work without asking: pushing to `restor-servers` main deploys it.

## Outputs

| Layer | Store | Built by |
| --- | --- | --- |
| `ndvi` | `sentinel2_ndvi/SLUG.zarr` and `SLUG_timeseries.zarr` | `datacube` Cloud Function ([restor-servers](https://github.com/andrewcottam/restor-servers/tree/main/cloud_functions/datacube)) |
| `rgb` | `sentinel2_rgb/SLUG.zarr` and `SLUG_timeseries.zarr` | same |
| `crops` | `crops/SLUG_timeseries.zarr` | the script, from [USDA CropScape](https://nassgeodata.gmu.edu/CropScape/) |

## After building

1. Report the date range, size and cloud limit the script prints.
2. Open the app with `?site=SLUG` (the `crop-fingerprints` entry in `.claude/launch.json`, port 5177) and check that the crop map and the NDVI line up with the outline.

## Crop data notes

- Classes are recovered from the colours of USDA's map images. `cdl_colours.json` maps colour to class; a colour not in it is looked up once and added, so commit the file if it changes.
- All developed classes appear as "Developed" and all forest types as "Forest".
- Do not use CropScape's `GetCDLFile` service instead: it timed out when tried (December 2026).

## Common failures

- `401` from the function: run `gcloud auth login`.
- A timeout or `500` on a long build: narrow `--start-date`, then run again with `--update` and the full range.
- CropScape errors: the USDA server is often slow. Run again with `--layers crops`.
