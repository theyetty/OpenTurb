/// <reference types="@microsoft/msfs-types/js/types" />
import { TerrainProfileLoader } from "@microsoft/msfs-sdk";
import { ModuleLink, RadarPicture } from "./ModuleLink";

const DEG = Math.PI / 180;
const NM_PER_DEGREE = 60.04;

/** Rays of the fan, and heights along each. About 2 NM apart at the longest range. */
const RAYS = 31;
const RAY_HEIGHTS = 33;
/** Heights along the track, for the side view */
const TRACK_HEIGHTS = 129;
/** How much further than the picture to look, so that it stays filled while the aircraft flies on */
const FURTHER = 1.1;
/** The sim gets this many requests at a time */
const AT_ONCE = 8;

const TIMEOUT_MS = 8000;
const RETRY_MS = 30000;
const LONGEST_MS = 20000;

interface Look {
  lat: number;
  lon: number;
  track: number;
  range: number;
  isFan: boolean;
  time: number;
}

/**
 * Asks the sim how high the ground ahead is, and gives that to the module, which keeps it for both copies of the tablet.
 * If the sim never answers, the radar shows flat ground.
 */
export class Terrain {
  private readonly loader = new TerrainProfileLoader();
  private last?: Look;
  private isBusy = false;
  private waitUntil = 0;

  constructor(private readonly link: ModuleLink) {}

  /** Call with every new picture. Asks only when the last heights no longer fit it. */
  public follow(picture: RadarPicture): void {
    const now = Date.now();
    const isFan = picture.mode === "horizontal";
    if (this.isBusy || now < this.waitUntil || picture.lat === undefined || Math.abs(picture.lat) > 80) return;
    const look: Look = { lat: picture.lat, lon: picture.lon, track: picture.track, range: picture.range, isFan, time: now };
    if (this.last && fits(this.last, look)) return;
    this.isBusy = true;
    const start = Date.now();
    within(TIMEOUT_MS, this.load(look, picture.angle))
      .then((heights) => {
        this.link.sendTerrain({
          lat: look.lat,
          lon: look.lon,
          track: look.track,
          range: look.range * FURTHER,
          half: isFan ? picture.angle : 0,
          rays: heights.length,
          m: ([] as number[]).concat(...heights),
        });
        this.last = look;
        this.link.terrain = `${heights.length * heights[0].length} heights in ${Date.now() - start} ms`;
      })
      .catch((e) => {
        this.waitUntil = Date.now() + RETRY_MS;
        this.last = undefined;
        this.link.terrain = e instanceof Error ? e.message : "failed";
      })
      .then(() => {
        this.isBusy = false;
      });
  }

  private async load(look: Look, angle: number): Promise<number[][]> {
    if (!look.isFan) return [await this.ray(look, look.track, TRACK_HEIGHTS)];
    const rays: number[][] = [];
    while (rays.length < RAYS) {
      const count = Math.min(AT_ONCE, RAYS - rays.length);
      const next = Array.from({ length: count }, (_, i) =>
        this.ray(look, look.track - angle + (2 * angle * (rays.length + i)) / (RAYS - 1), RAY_HEIGHTS)
      );
      rays.push(...(await Promise.all(next)));
    }
    return rays;
  }

  /** Heights in metres, evenly from the aircraft outwards */
  private async ray({ lat, lon, range }: Look, bearing: number, count: number): Promise<number[]> {
    const degrees = (range * FURTHER) / NM_PER_DEGREE;
    const end = new LatLong(lat + degrees * Math.cos(bearing * DEG), wrap(lon + (degrees * Math.sin(bearing * DEG)) / Math.cos(lat * DEG)));
    const profile = await this.loader.getTerrainProfileAlongPath([new LatLong(lat, lon), end], count);
    const heights = Array.from(profile?.elevations ?? []);
    if (heights.length < 2 || !heights.every((height) => typeof height === "number" && isFinite(height))) {
      throw new Error("no heights in the answer");
    }
    // The sim may give one more or less than asked for.
    return heights.length === count ? heights.map(Math.round) : resample(heights, count);
  }
}

function fits(last: Look, now: Look): boolean {
  const north = (now.lat - last.lat) * NM_PER_DEGREE;
  const east = wrap(now.lon - last.lon) * NM_PER_DEGREE * Math.cos(now.lat * DEG);
  return (
    last.isFan === now.isFan &&
    last.range === now.range &&
    now.time - last.time < LONGEST_MS &&
    Math.abs(wrap(now.track - last.track)) < (now.isFan ? 4 : 1) &&
    Math.sqrt(north * north + east * east) < 0.05 * now.range
  );
}

function resample(heights: number[], count: number): number[] {
  return Array.from({ length: count }, (_, i) => {
    const at = (i / (count - 1)) * (heights.length - 1);
    const from = Math.min(heights.length - 2, Math.floor(at));
    return Math.round(heights[from] + (heights[from + 1] - heights[from]) * (at - from));
  });
}

/** Between -180 and 180 degrees */
function wrap(degrees: number): number {
  return ((((degrees + 180) % 360) + 360) % 360) - 180;
}

function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("no answer from the sim")), ms);
    promise.then(resolve, reject).then(() => window.clearTimeout(timer));
  });
}
