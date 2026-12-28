import { BANDS, bandColor, prepare, repaint, thousands } from "./Charts";
import { RadarMode, RadarPicture } from "./ModuleLink";

const UNKNOWN = "!".charCodeAt(0);
const UNDERGROUND = "~".charCodeAt(0);
const ZERO = "0".charCodeAt(0);

const BACKGROUND = "#05070a";
const UNKNOWN_COLOR = "#1f2733";
const GROUND_COLOR = "#4b3826";
const GROUND_EDGE = "#8a6a48";
const LINE = "#d5dbe6";
const LABEL = "#5fd3e6";
const DEG = Math.PI / 180;

type Point = [number, number];

/** Points of the aircraft seen from above and from the side, nose up and nose to the right */
const FROM_ABOVE: Point[] = [[0, -10], [1.6, -4], [10, 2.5], [10, 4.5], [1.6, 2.5], [1.2, 7], [4.5, 9.5], [-4.5, 9.5], [-1.2, 7], [-1.6, 2.5], [-10, 4.5], [-10, 2.5], [-1.6, -4]];
const FROM_THE_SIDE: Point[] = [[11, 0.5], [7, -2], [-6, -2], [-10, -7], [-12, -7], [-10.5, 0.5], [-7, 2], [8, 2]];

/** Strength at a place between cells, or the colour of a cell that has none */
function colorAt(p: RadarPicture, away: number, side: number): string {
  const s = Math.max(0, Math.min(p.steps - 1, away * p.steps - 0.5));
  const a = Math.max(0, Math.min(p.across - 1, ((side + 1) / 2) * (p.across - 1)));
  let nearest = p.cells.charCodeAt(Math.round(s) * p.across + Math.round(a));
  // With the true shape of the ground drawn on top, this is the air just above it.
  if (hasShape(p)) {
    for (let up = Math.round(a) + 1; nearest === UNDERGROUND && up < p.across; up++) nearest = p.cells.charCodeAt(Math.round(s) * p.across + up);
  }
  if (nearest === UNKNOWN) return UNKNOWN_COLOR;
  if (nearest === UNDERGROUND) return GROUND_COLOR;
  const s0 = Math.min(p.steps - 2, Math.floor(s));
  const a0 = Math.min(p.across - 2, Math.floor(a));
  const value = (step: number, across: number): number => {
    const code = p.cells.charCodeAt(step * p.across + across);
    return code === UNKNOWN || code === UNDERGROUND ? nearest : code;
  };
  const fa = a - a0;
  const near = value(s0, a0) * (1 - fa) + value(s0, a0 + 1) * fa;
  const far = value(s0 + 1, a0) * (1 - fa) + value(s0 + 1, a0 + 1) * fa;
  const edr = (near + (far - near) * (s - s0) - ZERO) / 100;
  return edr < BANDS[1].from ? BACKGROUND : bandColor(edr);
}

/** Whether the shape of the ground is known, for the side view */
function hasShape(p: RadarPicture): boolean {
  return p.mode === "vertical" && p.ground?.length > 1;
}

/** For the key under the picture, which is not part of it so that the picture can be larger */
export const KEY: { name: string; color: string }[] = [
  { name: "Smooth", color: BACKGROUND },
  ...BANDS.slice(1).map(({ name, color }) => ({ name, color })),
  { name: "Ground", color: GROUND_COLOR },
  { name: "Not loaded", color: UNKNOWN_COLOR },
];

/** A chart without any weather, for when there is nothing to show yet */
export function blankPicture(mode: RadarMode, range: number, altFt: number, isOnGround: boolean): RadarPicture {
  const tall = range > 30 ? 30000 : range > 15 ? 20000 : 10000;
  const lowFt = altFt - tall * (isOnGround ? 0.05 : 0.25);
  const path: number[] = [];
  return { mode, range, tilt: 0, lat: 0, lon: 0, altFt, lowFt, highFt: lowFt + tall, angle: 45, track: -1, steps: 2, across: 2, cells: "!!!!", path, ground: [], loading: false, limited: false };
}

/** Whether there is no weather on it at all */
function isEmpty(p: RadarPicture): boolean {
  return !/[^!~]/.test(p.cells);
}

/** Seconds for one pass of the sweep, and for the first one after something changed */
const SWEEP_S = 2.8;
const QUICK_S = 1.1;
/** The tablet redraws at most this often, in milliseconds */
const FRAME_MS = 48;

/** Where the picture goes on the canvas */
interface Layout {
  width: number;
  height: number;
  size: number;
  isSide: boolean;
  /** Of the side view */
  left: number;
  right: number;
  top: number;
  bottom: number;
  /** Of the fan */
  x0: number;
  y0: number;
  radius: number;
  half: number;
}

function layOut(p: RadarPicture, width: number, height: number): Layout {
  const size = Math.max(12, Math.round(width / 38));
  const half = p.angle * DEG;
  const y0 = height - size * 1.3;
  return {
    width,
    height,
    size,
    isSide: p.mode === "vertical",
    left: size * 2.2,
    right: width - size * 4.6,
    top: size * 1.9,
    bottom: height - size * 1.9 - window.innerHeight * 0.065, // room for the range buttons, see .knob
    x0: width / 2,
    y0,
    radius: Math.min(y0 - size * 1.9, (width / 2 - size * 0.6) / Math.sin(half)),
    half,
  };
}

/** Outlines the picture between two places of the sweep, 0 is its start and 1 its end */
function outline(c: CanvasRenderingContext2D, l: Layout, from: number, to: number): void {
  c.beginPath();
  if (l.isSide) {
    c.rect(l.left + (l.right - l.left) * from, l.top, (l.right - l.left) * (to - from), l.bottom - l.top);
  } else {
    c.moveTo(l.x0, l.y0);
    c.arc(l.x0, l.y0, l.radius, -Math.PI / 2 + l.half * (2 * from - 1), -Math.PI / 2 + l.half * (2 * to - 1));
    c.closePath();
  }
}

/**
 * A slice of the turbulence ahead: along the track from the side, or around it from above. It shows no rain.
 *
 * A line sweeps over it like on a radar, and leaves the newest picture behind it. The weather is painted once per sweep on
 * a canvas of its own, so that a frame only has to copy it. Without the line, a new picture is there at once.
 */
export class RadarScreen {
  private now = document.createElement("canvas");
  private spare = document.createElement("canvas");
  private readonly next = document.createElement("canvas");
  private readonly grid = document.createElement("canvas");

  private shown: RadarPicture | null = null;
  private latest: RadarPicture | null = null;
  private note = "";
  private message = "";
  private isScanning = true;
  private hasScanLine = true;
  /** How far the sweep is, from 0 to 1 */
  private swept = 0;
  private isBackwards = false;
  private isQuick = true;
  /** Waiting for the first picture after a press */
  private isHeld = false;
  private lastFrame = 0;

  /** The cover is an empty element over the whole canvas, see `repaint` */
  constructor(private readonly canvas: HTMLCanvasElement, private readonly cover: HTMLElement) {}

  /** The newest picture, a short note for its corner, and a message across the middle. It can stand still, too. */
  public set(picture: RadarPicture, note: string, message: string, isScanning: boolean): void {
    this.latest = picture;
    this.message = message;
    this.isScanning = isScanning;
    if (this.note !== note) {
      this.note = note;
      if (this.shown) this.drawGrid();
    }
    if (this.shown && isEmpty(picture) && !isEmpty(this.shown)) {
      this.shown = null; // what was there is out of date
    }
    const s = this.shown;
    const isOther =
      !s ||
      this.isHeld ||
      s.mode !== picture.mode ||
      s.range !== picture.range ||
      isEmpty(s) !== isEmpty(picture) ||
      s.tilt !== picture.tilt ||
      (s.mode === "vertical" && Math.abs(s.lowFt - picture.lowFt) > 0.05 * (s.highFt - s.lowFt));
    if (isOther) {
      this.start(picture, true);
    }
  }

  public setScanLine(on: boolean): void {
    this.hasScanLine = on;
  }

  /** Another range was chosen. What is known already moves to its new place at once. */
  public setRange(range: number): void {
    if (this.shown && this.shown.range !== range) {
      const to = { ...this.shown, range, path: [] };
      this.settle(to);
      this.shown = to;
      this.swept = 0;
      this.isHeld = true;
      this.drawGrid();
    }
  }

  /** Another view was chosen, which has nothing in common with this one. */
  public clear(): void {
    this.shown = this.latest = null;
  }

  public frame(time: number): void {
    const passed = time - this.lastFrame;
    if (passed < FRAME_MS && passed >= 0) {
      return;
    }
    this.lastFrame = time;
    const c = prepare(this.canvas);
    if (!c) {
      return;
    }
    repaint(this.cover);
    const { width, height } = this.canvas;
    if (this.grid.width !== width || this.grid.height !== height) {
      for (const layer of [this.now, this.spare, this.next, this.grid]) {
        layer.width = width;
        layer.height = height;
      }
      // That emptied them. Paint the same again, so that the sweep just goes on.
      if (this.shown) {
        this.paintLayer(this.now, this.shown);
        this.paintLayer(this.next, this.shown);
        this.drawGrid();
      }
    }
    if (!this.shown && this.latest) {
      this.start(this.latest, true);
    }
    c.fillStyle = BACKGROUND;
    c.fillRect(0, 0, width, height);
    const p = this.shown;
    if (!p) {
      return;
    }

    const isMoving = this.isScanning && !this.isHeld;
    if (isMoving && !this.hasScanLine) {
      if (this.latest && this.latest !== p) this.start(this.latest, false);
      this.swept = 1;
    } else if (isMoving) {
      this.swept += Math.min(passed, 200) / 1000 / (this.isQuick ? QUICK_S : SWEEP_S);
      if (this.swept >= 1) {
        this.swept = 1;
        this.start(this.latest ?? p, false);
      }
    }
    const l = layOut(this.shown as RadarPicture, width, height);
    this.compose(c, l);
    if (isMoving && this.hasScanLine) {
      this.drawSweep(c, l);
    }
    c.drawImage(this.grid, 0, 0);
    if (this.message) {
      this.drawMessage(c, l);
    }
  }

  private start(picture: RadarPicture, isQuick: boolean): void {
    const isTurning = !isQuick && picture.mode === "horizontal";
    this.settle(picture);
    if (picture !== this.shown || this.isHeld) {
      this.paintLayer(this.next, picture);
    }
    this.shown = picture;
    this.swept = 0;
    this.isBackwards = isTurning && !this.isBackwards;
    this.isQuick = isQuick;
    this.isHeld = false;
    this.drawGrid();
  }

  private paintLayer(layer: HTMLCanvasElement, picture: RadarPicture): void {
    const l = layOut(picture, layer.width, layer.height);
    const c = layer.getContext("2d") as CanvasRenderingContext2D;
    c.clearRect(0, 0, l.width, l.height);
    paintWeather(c, picture, l);
  }

  /** The part that the sweep has passed, as two places from 0 to 1 */
  private get passed(): [number, number] {
    return this.isBackwards ? [1 - this.swept, 1] : [0, this.swept];
  }

  private compose(c: CanvasRenderingContext2D, l: Layout): void {
    outline(c, l, 0, 1);
    c.fillStyle = UNKNOWN_COLOR;
    c.fill();
    c.drawImage(this.now, 0, 0);
    if (this.swept > 0) {
      c.save();
      outline(c, l, ...this.passed);
      c.clip();
      c.drawImage(this.next, 0, 0);
      c.restore();
    }
  }

  /** Keep what is on screen as the old picture, moved to where it belongs in a new one. */
  private settle(to: RadarPicture): void {
    const { width, height } = this.now;
    const c = this.spare.getContext("2d") as CanvasRenderingContext2D;
    c.clearRect(0, 0, width, height);
    const from = this.shown;
    if (from && from.mode === to.mode && width) {
      const l = layOut(to, width, height);
      const closer = from.range / to.range;
      c.save();
      outline(c, l, 0, 1);
      c.clip();
      if (l.isSide) {
        const tall = to.highFt - to.lowFt;
        const higher = (from.highFt - from.lowFt) / tall;
        const bottom = l.bottom - ((from.lowFt - to.lowFt) / tall) * (l.bottom - l.top);
        c.transform(closer, 0, 0, higher, l.left * (1 - closer), bottom - l.bottom * higher);
      } else {
        c.transform(closer, 0, 0, closer, l.x0 * (1 - closer), l.y0 * (1 - closer));
      }
      c.drawImage(this.now, 0, 0);
      if (this.swept > 0) {
        outline(c, l, ...this.passed);
        c.clip();
        c.drawImage(this.next, 0, 0);
      }
      c.restore();
    }
    [this.now, this.spare] = [this.spare, this.now];
  }

  private drawMessage(c: CanvasRenderingContext2D, l: Layout): void {
    const size = Math.round(l.size * 1.3);
    c.font = `${size}px sans-serif`;
    const wide = c.measureText(this.message).width + size * 2;
    const x = l.isSide ? (l.left + l.right) / 2 : l.x0;
    const y = l.isSide ? (l.top + l.bottom) / 2 : l.y0 - l.radius * 0.55;
    c.fillStyle = BACKGROUND;
    c.fillRect(x - wide / 2, y - size, wide, size * 2);
    c.strokeStyle = LABEL;
    c.lineWidth = 1;
    c.strokeRect(x - wide / 2, y - size, wide, size * 2);
    write(c, this.message, x, y, "center", "#ffffff");
  }

  private drawSweep(c: CanvasRenderingContext2D, l: Layout): void {
    const TRAIL = 0.14;
    const STEPS = 10;
    const at = this.isBackwards ? 1 - this.swept : this.swept;
    const behind = this.isBackwards ? 1 : -1;
    for (let i = 0; i < STEPS; i++) {
      const a = at + (behind * TRAIL * i) / STEPS;
      const b = at + (behind * TRAIL * (i + 1)) / STEPS;
      const [from, to] = [Math.max(0, Math.min(a, b)), Math.min(1, Math.max(a, b))];
      if (to > from) {
        outline(c, l, from, to);
        c.fillStyle = `rgba(150, 235, 255, ${(0.32 * (1 - i / STEPS)).toFixed(3)})`;
        c.fill();
      }
    }
    c.strokeStyle = "#c9f6ff";
    c.lineWidth = Math.max(1.5, l.size / 8);
    c.beginPath();
    if (l.isSide) {
      const x = l.left + (l.right - l.left) * at;
      c.moveTo(x, l.top);
      c.lineTo(x, l.bottom);
    } else {
      const angle = l.half * (2 * at - 1);
      c.moveTo(l.x0, l.y0);
      c.lineTo(l.x0 + l.radius * Math.sin(angle), l.y0 - l.radius * Math.cos(angle));
    }
    c.stroke();
  }

  private drawGrid(): void {
    const p = this.shown as RadarPicture;
    const c = this.grid.getContext("2d") as CanvasRenderingContext2D;
    const l = layOut(p, this.grid.width, this.grid.height);
    const { width, height, size } = l;
    c.clearRect(0, 0, width, height);
    c.font = `${size}px sans-serif`;
    c.textBaseline = "middle";
    if (l.isSide) {
      drawSide(c, p, l);
    } else {
      drawAbove(c, p, l);
    }
    if (p.track >= 0) write(c, `Track ${String(p.track % 360 || 360).padStart(3, "0")}`, size * 0.6, size * 0.95, "left", LABEL);
    const isSmooth = !/[^0-9~]/.test(p.cells);
    write(c, this.note || (isSmooth ? "No turbulence in view" : ""), width - size * 0.6, size * 0.95, "right", this.note ? "#e8c62e" : LINE);
  }
}

function paintWeather(c: CanvasRenderingContext2D, p: RadarPicture, l: Layout): void {
  if (l.isSide) {
    paint(c, l.left, l.top, l.right, l.bottom, (x, y) => colorAt(p, (x - l.left) / (l.right - l.left), (2 * (l.bottom - y)) / (l.bottom - l.top) - 1));
    if (hasShape(p)) paintGround(c, p, l);
    return;
  }
  const wide = l.radius * Math.sin(l.half);
  paint(c, l.x0 - wide, l.y0 - l.radius, l.x0 + wide, l.y0, (x, y) => {
    const distance = Math.sqrt((x - l.x0) ** 2 + (l.y0 - y) ** 2);
    const angle = Math.atan2(x - l.x0, l.y0 - y);
    return distance < l.radius && Math.abs(angle) < l.half ? colorAt(p, distance / l.radius, angle / l.half) : "";
  });
}

/** The ground along the track, from the sim */
function paintGround(c: CanvasRenderingContext2D, p: RadarPicture, l: Layout): void {
  const last = p.ground.length - 1;
  const at = p.ground.map((ft, i): Point => [
    l.left + ((l.right - l.left) * i) / last,
    Math.max(l.top, Math.min(l.bottom, l.bottom - ((ft - p.lowFt) / (p.highFt - p.lowFt)) * (l.bottom - l.top))),
  ]);
  c.beginPath();
  c.moveTo(l.left, l.bottom);
  at.forEach(([x, y]) => c.lineTo(x, y));
  c.lineTo(l.right, l.bottom);
  c.closePath();
  c.fillStyle = GROUND_COLOR;
  c.fill();
  c.beginPath();
  at.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
  c.strokeStyle = GROUND_EDGE;
  c.lineWidth = Math.max(1.5, l.size / 9);
  c.stroke();
}

/** So that every ring is at a round number, and none gets near the text in the corners */
const ringCount = (range: number): number => (range % 15 === 0 ? 3 : 2);

/** Fills the canvas with blocks. Neighbours of one colour are drawn in one go, which saves the tablet a lot of work. */
function paint(c: CanvasRenderingContext2D, left: number, top: number, right: number, bottom: number, color: (x: number, y: number) => string): void {
  // Whole pixels, or the seams between the blocks show.
  [left, top, right, bottom] = [left, top, right, bottom].map(Math.round);
  const block = Math.max(2, Math.round((right - left) / 230));
  for (let y = top; y < bottom; y += block) {
    let start = left;
    let last = "";
    for (let x = left; x < right + block; x += block) {
      const next = x < right ? color(x + block / 2, y + block / 2) : "";
      if (next !== last) {
        if (last) {
          c.fillStyle = last;
          c.fillRect(start, y, Math.min(x, right) - start, Math.min(block, bottom - y));
        }
        start = x;
        last = next;
      }
    }
  }
}

function drawSide(c: CanvasRenderingContext2D, p: RadarPicture, { left, right, top, bottom, size }: Layout): void {
  const tall = p.highFt - p.lowFt;
  const yOf = (ft: number): number => bottom - ((ft - p.lowFt) / tall) * (bottom - top);
  const dot = Math.max(1.5, size / 9);
  c.fillStyle = LINE;
  const rings = ringCount(p.range);
  for (let ring = 1; ring <= rings; ring++) {
    const x = left + ((right - left) * ring) / rings;
    c.fillStyle = LINE;
    for (let y = top; y < bottom; y += size * 0.8) c.fillRect(x - dot / 2, y, dot, dot);
    const text = `${Math.round((p.range * ring) / rings)}${ring === rings ? " NM" : ""}`;
    write(c, text, x, bottom + size, "center", LABEL);
  }
  const step = tall > 20000 ? 10000 : tall > 10000 ? 5000 : 2000;
  const own = yOf(p.altFt);
  for (let ft = Math.max(0, Math.ceil(p.lowFt / step) * step); ft <= p.highFt; ft += step) {
    const y = yOf(ft);
    c.fillStyle = LINE;
    for (let x = left; x < right; x += size * 0.8) c.fillRect(x, y - dot / 2, dot, dot);
    if (Math.abs(y - own) > size * 1.2) write(c, thousands(ft), right + size * 0.5, y, "left", LABEL);
  }
  write(c, thousands(Math.round(p.altFt / 100) * 100), right + size * 0.5, own, "left", "#ffffff");

  c.save();
  c.beginPath();
  c.rect(left, top, right - left, bottom - top);
  c.clip();
  dash(c, p.path.map((ft, i): Point => [left + ((right - left) * i) / (p.path.length - 1), yOf(ft)]), size);
  c.restore();
  drawAircraft(c, FROM_THE_SIDE, left - size * 0.7, own, size / 11);
}

function drawAbove(c: CanvasRenderingContext2D, p: RadarPicture, { width, size, x0, y0, radius, half }: Layout): void {
  const at = (distance: number, angle: number): Point => [x0 + distance * Math.sin(angle), y0 - distance * Math.cos(angle)];
  c.strokeStyle = LINE;
  c.lineWidth = Math.max(1.5, size / 10);
  for (const side of [-1, 1]) {
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(...at(radius, side * half));
    c.stroke();
  }
  const dot = Math.max(1.5, size / 9);
  const rings = ringCount(p.range);
  for (let ring = 1; ring <= rings; ring++) {
    const r = (radius * ring) / rings;
    const dots = Math.max(4, Math.round((r * 2 * half) / (size * 0.8)));
    c.fillStyle = LINE;
    for (let i = 0; i <= dots; i++) {
      const [x, y] = at(r, -half + (2 * half * i) / dots);
      c.fillRect(x - dot / 2, y - dot / 2, dot, dot);
    }
    const [x, y] = at(r, half);
    const isLast = ring === rings;
    write(c, `${Math.round((p.range * ring) / rings)}${isLast ? " NM" : ""}`, isLast ? Math.min(x, width - size * 1.9) : x, y + size * (isLast ? 4.1 : 1.6), "center", LABEL);
  }
  dash(c, [at(size, 0), at(radius, 0)], size);
  drawAircraft(c, FROM_ABOVE, x0, y0, size / 11);
}

function drawAircraft(c: CanvasRenderingContext2D, shape: Point[], x0: number, y0: number, scale: number): void {
  c.fillStyle = "#ffffff";
  c.strokeStyle = BACKGROUND;
  c.lineWidth = 1;
  c.beginPath();
  shape.forEach(([x, y], i) => (i ? c.lineTo(x0 + x * scale, y0 + y * scale) : c.moveTo(x0 + x * scale, y0 + y * scale)));
  c.closePath();
  c.fill();
  c.stroke();
}

/** A dashed line drawn by hand, dark underneath so that it shows on every colour */
function dash(c: CanvasRenderingContext2D, points: Point[], size: number): void {
  for (const [color, thickness] of [[BACKGROUND, 4.5], ["#ffffff", 2]] as [string, number][]) {
    c.strokeStyle = color;
    c.lineWidth = thickness;
    c.beginPath();
    let gone = 0;
    for (let i = 1; i < points.length; i++) {
      const [x1, y1] = points[i - 1];
      const [x2, y2] = points[i];
      const length = Math.sqrt((x2 - x1) ** 2 + (y2 - y1) ** 2);
      for (let along = 0; along < length; ) {
        const phase = gone % (size * 1.4);
        const isOn = phase < size * 0.85;
        const step = Math.max(0.5, Math.min(length - along, (isOn ? size * 0.85 : size * 1.4) - phase));
        if (isOn) {
          c.moveTo(x1 + ((x2 - x1) * along) / length, y1 + ((y2 - y1) * along) / length);
          c.lineTo(x1 + ((x2 - x1) * (along + step)) / length, y1 + ((y2 - y1) * (along + step)) / length);
        }
        along += step;
        gone += step;
      }
    }
    c.stroke();
  }
}

function write(c: CanvasRenderingContext2D, text: string, x: number, y: number, align: CanvasTextAlign, color: string): void {
  c.textAlign = align;
  c.fillStyle = color;
  c.fillText(text, x, y);
  c.textAlign = "left";
}
