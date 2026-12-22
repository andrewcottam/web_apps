"""Builds the data cubes for one US area of interest in gs://restor-datacube.

    python build_aoi_cubes.py --slug my-area --bbox MINLON MINLAT MAXLON MAXLAT

NDVI (and optionally RGB) cubes are built by the `datacube` Cloud Function (andrewcottam/restor-servers); the crop type cube
is built here from the USDA Cropland Data Layer. Needs: pip install "zarr<3" numpy pillow pyproj, and a signed-in gcloud.
"""
import argparse, collections, io, json, math, random, re, subprocess, sys, tempfile, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

import numpy as np
import zarr
from PIL import Image
from pyproj import Transformer

BUCKET = "restor-datacube"
FUNCTION = "https://europe-west6-restor-gis.cloudfunctions.net/datacube"
CROPSCAPE = "https://nassgeodata.gmu.edu"
CONUS = (-125.0, 24.4, -66.9, 49.4)  # the Cropland Data Layer covers the contiguous US only
FIRST_YEAR = 2008  # first year with national coverage
MAX_KM2 = 150  # the web apps load a whole cube into memory; about 125 km2 is known to work
LEGEND = Path(__file__).with_name("cdl_colours.json")  # map image colour -> [class code, name]
MERGED = {"#9C9C9C": "Developed", "#95CE93": "Forest"}  # colours shared by several classes


def get(url, tries=4, timeout=120):
    for attempt in range(tries):
        try:
            return urllib.request.urlopen(url, timeout=timeout).read()
        except Exception:
            if attempt == tries - 1:
                raise
            time.sleep(5)


def public(path):
    return f"https://storage.googleapis.com/{BUCKET}/{path}"


def exists(path):
    try:
        urllib.request.urlopen(public(f"{path}/.zmetadata"), timeout=30)
        return True
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return False
        raise


# ---- NDVI and RGB ------------------------------------------------------------------
def build_imagery(indicator, a):
    token = subprocess.run(["gcloud", "auth", "print-identity-token"], capture_output=True, text=True, check=True).stdout.strip()
    body = {"geometry": a.bbox, "indicator": indicator, "prefix": a.slug, "max_cloud_cover": a.max_cloud}
    if a.start_date:
        body["start_date"] = a.start_date
    if a.end_date:
        body["end_date"] = a.end_date
    print(f"[{indicator}] building (up to an hour for the full archive)...", flush=True)
    request = urllib.request.Request(FUNCTION, json.dumps(body).encode(),
                                     {"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    try:
        result = json.load(urllib.request.urlopen(request, timeout=3700))["response"]
    except urllib.error.HTTPError as e:
        sys.exit(f"[{indicator}] the datacube function failed: {e.code} {e.read().decode()[:500]}")
    dates = result["dates"]
    print(f"[{indicator}] {result['shape']}, {dates[0]} to {dates[-1]}, cloud limit used {result['max_cloud_cover_used']}%"
          f"{', TRUNCATED: narrow the date range' if result['truncated'] else ''}")


# ---- Crop type ---------------------------------------------------------------------
def cdl_image(year, box, width, height):
    """The USDA map image for one year, or None if the year is not published."""
    url = (f"{CROPSCAPE}/CropScapeService/wms_cdlall.cgi?service=wms&version=1.1.1&request=getmap&layers=cdl_{year}"
           f"&styles=&srs=epsg:5070&bbox={','.join(map(str, box))}&width={width}&height={height}&format=image/png")
    data = get(url)
    if not data.startswith(b"\x89PNG"):
        return None
    return np.array(Image.open(io.BytesIO(data)).convert("RGBA"))


def cdl_value(year, x, y):
    text = get(f"{CROPSCAPE}/axis2/services/CDLService/GetCDLValue?year={year}&x={x}&y={y}").decode()
    m = re.search(r'value: (\d+), category: "([^"]*)", color: "([^"]*)"', text)
    return (int(m[1]), m[2], m[3]) if m else None


def name_colour(colour, pixels, years, x0, y1):
    """Asks the USDA value service what is at some pixels of this colour."""
    picks = random.sample(range(len(pixels)), min(12, len(pixels)))
    with ThreadPoolExecutor(4) as pool:
        got = list(pool.map(lambda i: cdl_value(years[pixels[i][0]], x0 + 30 * int(pixels[i][2]) + 15, y1 - 30 * int(pixels[i][1]) - 15), picks))
    got = [g for g in got if g]
    close = lambda h: max(abs(int(h[i:i + 2], 16) - int(colour[i:i + 2], 16)) for i in (1, 3, 5)) <= 4
    matching = [g for g in got if close(g[2])] or got
    code = collections.Counter(g[0] for g in matching).most_common(1)[0][0]
    name = next(g[1] for g in matching if g[0] == code)
    return [code, MERGED.get(colour, name)]


def build_crops(a):
    to_albers = Transformer.from_crs("EPSG:4326", "EPSG:5070", always_xy=True)
    xs, ys = to_albers.transform_bounds(*a.bbox)[0::2], to_albers.transform_bounds(*a.bbox)[1::2]
    # Snap outwards to the Cropland Data Layer's 30 m grid (pixel edges are 15 m off multiples of 30).
    x0, x1 = (math.floor((xs[0] - 15) / 30) * 30 + 15, math.ceil((xs[1] - 15) / 30) * 30 + 15)
    y0, y1 = (math.floor((ys[0] - 15) / 30) * 30 + 15, math.ceil((ys[1] - 15) / 30) * 30 + 15)
    width, height = (x1 - x0) // 30, (y1 - y0) // 30

    years, images = [], []
    for year in range(FIRST_YEAR, date.today().year + 1):
        image = cdl_image(year, (x0, y0, x1, y1), width, height)
        if image is None:
            print(f"[crops] {year}: not published")
            continue
        years.append(year)
        images.append(image)
        print(f"[crops] {year} fetched", flush=True)
    if not years:
        sys.exit("[crops] USDA returned no data for this area")

    rgba = np.stack(images)
    key = (rgba[..., 0].astype(np.uint32) << 16) | (rgba[..., 1].astype(np.uint32) << 8) | rgba[..., 2]
    key[rgba[..., 3] == 0] = 0xFFFFFFFF
    legend = json.loads(LEGEND.read_text())
    code = np.zeros(key.shape, np.uint8)
    classes = {}
    for value in np.unique(key):
        if value == 0xFFFFFFFF:
            continue
        colour = "#%06X" % value
        if colour not in legend:
            legend[colour] = name_colour(colour, np.argwhere(key == value), years, x0, y1)
            print(f"[crops] new colour {colour} = {legend[colour]}", flush=True)
            LEGEND.write_text(json.dumps(legend, indent=0))
        number, name = legend[colour]
        code[key == value] = number
        classes.setdefault(str(number), [name, colour])
    if not classes:
        sys.exit("[crops] the images for this area are empty")

    path = Path(tempfile.mkdtemp()) / f"{a.slug}_timeseries.zarr"
    root = zarr.group(zarr.DirectoryStore(str(path)))

    def array(name, data, dims, **kwargs):
        z = root.create_dataset(name, data=data, compressor=zarr.Zlib(5), **kwargs)
        z.attrs.update({"_ARRAY_DIMENSIONS": dims})
        return z

    crop = array("crop", code, ["time", "y", "x"], chunks=code.shape, fill_value=0)
    crop.attrs.update({"crs": "EPSG:5070", "classes": classes, "resolution_m": 30,
                       "source": "USDA NASS Cropland Data Layer via CropScape (nassgeodata.gmu.edu)"})
    array("x", x0 + 15 + 30 * np.arange(width, dtype=np.float64), ["x"])
    array("y", y1 - 15 - 30 * np.arange(height, dtype=np.float64), ["y"])
    array("time", np.array(years, np.int32), ["time"]).attrs["units"] = "harvest year"
    zarr.consolidate_metadata(root.store)

    target = f"gs://{BUCKET}/crops/{a.slug}_timeseries.zarr"
    if exists(f"crops/{a.slug}_timeseries.zarr"):  # only reached with --update
        subprocess.run(["gcloud", "storage", "rsync", "-r", "--delete-unmatched-destination-objects", str(path), target], check=True)
    else:
        subprocess.run(["gcloud", "storage", "cp", "-r", str(path), f"gs://{BUCKET}/crops/"], check=True)
    print(f"[crops] uploaded {target}: {len(years)} years ({years[0]}-{years[-1]}), {width}x{height} pixels")


# ---- Main --------------------------------------------------------------------------
def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--slug", required=True, help="name of the area, e.g. star-of-the-west")
    p.add_argument("--bbox", required=True, type=float, nargs=4, metavar=("MINLON", "MINLAT", "MAXLON", "MAXLAT"))
    p.add_argument("--layers", nargs="+", default=["ndvi", "crops"], choices=["ndvi", "rgb", "crops"])
    p.add_argument("--start-date", help="imagery start, YYYY-MM-DD (default: the whole archive)")
    p.add_argument("--end-date", help="imagery end, YYYY-MM-DD (default: today)")
    p.add_argument("--max-cloud", type=float, default=20, help="scene cloud limit in percent")
    p.add_argument("--update", action="store_true", help="the area already exists and the bbox is unchanged")
    p.add_argument("--allow-large", action="store_true", help=f"allow areas over {MAX_KM2} km2")
    p.add_argument("--dry-run", action="store_true", help="check the inputs and stop")
    a = p.parse_args()

    w, s, e, n = a.bbox
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", a.slug):
        sys.exit("--slug must be lower case words joined by hyphens")
    if not (w < e and s < n):
        sys.exit("--bbox must be MINLON MINLAT MAXLON MAXLAT")
    if not (CONUS[0] <= w and e <= CONUS[2] and CONUS[1] <= s and n <= CONUS[3]):
        sys.exit("This pipeline is for the contiguous United States only (no crop data elsewhere)")
    km2 = (e - w) * 111.32 * math.cos(math.radians((s + n) / 2)) * (n - s) * 111.32
    print(f"{a.slug}: about {km2:.0f} km2")
    if km2 > MAX_KM2 and not a.allow_large:
        sys.exit(f"Over {MAX_KM2} km2 the browser may not be able to load the NDVI cube. Use a smaller area or --allow-large.")
    folders = {"ndvi": "sentinel2_ndvi", "rgb": "sentinel2_rgb", "crops": "crops"}
    taken = [layer for layer in a.layers if exists(f"{folders[layer]}/{a.slug}_timeseries.zarr")]
    if taken and not a.update:
        sys.exit(f"Cubes already exist for '{a.slug}' ({', '.join(taken)}). Use another slug, or --update with the SAME bbox.")
    if a.dry_run:
        print("Inputs OK (dry run)")
        return

    # Crops first: it takes minutes, and fails early if USDA is down.
    for layer in sorted(a.layers, key=lambda l: l != "crops"):
        if layer == "crops":
            build_crops(a)
        else:
            build_imagery(layer, a)
    print(f"\nDone. View it at http://localhost:5173/web_apps/restor-intelligence/crop-fingerprints/?site={a.slug}")


if __name__ == "__main__":
    main()
