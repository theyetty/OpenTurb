import { HISTORY_SECONDS, Sample } from "./ModuleLink";

/** Where each category starts, in EDR. Keep in step with Category in module/OpenTurb.cpp. */
export const BANDS = [
  { from: 0, name: "Smooth", color: "#8fa0b8" },
  { from: 0.1, name: "Light", color: "#35b957" },
  { from: 0.2, name: "Moderate", color: "#e8c62e" },
  { from: 0.45, name: "Severe", color: "#e5483f" },
];

const GRID = "#2c3646";
const TEXT = "#a9b3c4";
const SENT = "#5aa9ff";
const FELT = "#8390a5";
const SIM = "#ff9f43";

export function bandColor(edr: number): string {
  return BANDS.filter((band) => edr >= band.from).pop()?.color ?? BANDS[0].color;
}

/** 34000 as 34,000. The tablet's own number formatting leaves the comma out. */
export function thousands(value: number): string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+$)/g, ",");
}

/**
 * The tablet paints its screen in tiles, and seems to do so only where the page itself has changed. Drawing on a canvas is
 * not enough: seen in the sim, half of a picture was older than the other half. So change a colour too faint to see.
 */
export function repaint(element: HTMLElement): void {
  const isFirst = element.getAttribute("data-paint") === "1";
  element.setAttribute("data-paint", isFirst ? "2" : "1");
  element.style.backgroundColor = isFirst ? "rgba(0, 0, 0, 0.008)" : "rgba(0, 0, 0, 0.004)";
}

/** Match the canvas to its size on screen. Returns null while it is hidden. */
export function prepare(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  const { clientWidth, clientHeight } = canvas;
  const context = canvas.getContext("2d");
  if (!context || !clientWidth || !clientHeight) {
    return null;
  }
  if (canvas.width !== clientWidth || canvas.height !== clientHeight) {
    canvas.width = clientWidth;
    canvas.height = clientHeight;
  }
  context.clearRect(0, 0, clientWidth, clientHeight);
  repaint(canvas);
  context.font = `${fontSize(canvas)}px sans-serif`;
  context.textBaseline = "middle";
  return context;
}

function fontSize(canvas: HTMLCanvasElement): number {
  return Math.max(11, Math.round(canvas.clientHeight / 13));
}

function line(c: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number): void {
  c.beginPath();
  c.moveTo(x1, y1);
  c.lineTo(x2, y2);
  c.stroke();
}

/** Last five minutes: strength from the weather data as coloured bars, coloured by category. */
export function drawStrength(canvas: HTMLCanvasElement, samples: Sample[]): void {
  const c = prepare(canvas);
  if (!c) {
    return;
  }
  const { width, height } = canvas;
  const left = fontSize(canvas) * 5.5;
  const top = Math.max(0.3, ...samples.map((s) => s[0])) * 1.1;
  const y = (edr: number): number => height - (edr / top) * height;
  const step = (width - left) / HISTORY_SECONDS;

  samples.forEach((sample, i) => {
    const x = width - (samples.length - i) * step;
    c.fillStyle = bandColor(sample[0]);
    c.fillRect(x, y(sample[0]), step + 0.5, height - y(sample[0]));
  });

  c.lineWidth = 1;
  for (const band of BANDS) {
    if (band.from > top) {
      continue;
    }
    c.strokeStyle = GRID;
    line(c, left, y(band.from), width, y(band.from));
    c.fillStyle = TEXT;
    c.fillText(band.name, 0, Math.max(fontSize(canvas) * 0.6, Math.min(height, y(band.from)) - fontSize(canvas) * 0.6));
  }
}

/** Last five minutes: the push sent to the aircraft, what the sim's own gusts add, and what the g meter showed. */
export function drawForce(canvas: HTMLCanvasElement, samples: Sample[]): void {
  const c = prepare(canvas);
  if (!c) {
    return;
  }
  const { width, height } = canvas;
  const left = fontSize(canvas) * 5.5;
  const top = Math.max(0.2, ...samples.map((s) => Math.max(s[1], Math.min(s[2], 1), Math.min(s[3], 1)))) * 1.15;
  const y = (g: number): number => height - 1 - (Math.min(g, top) / top) * (height - 2);
  const step = (width - left) / HISTORY_SECONDS;

  c.lineWidth = 1;
  const spacing = top > 0.6 ? 0.2 : top > 0.3 ? 0.1 : 0.05;
  for (let i = 0; i * spacing < top * 0.95; i++) {
    const g = i * spacing;
    c.strokeStyle = GRID;
    line(c, left, y(g), width, y(g));
    if (i % 2 === 0) {
      c.fillStyle = TEXT;
      c.fillText(`${g.toFixed(1)} g`, 0, Math.min(height - fontSize(canvas) * 0.6, Math.max(fontSize(canvas) * 0.6, y(g))));
    }
  }

  const plot = (index: 1 | 2 | 3, color: string, thickness: number): void => {
    c.strokeStyle = color;
    c.lineWidth = thickness;
    c.beginPath();
    samples.forEach((sample, i) => {
      const x = width - (samples.length - 1 - i) * step;
      if (i === 0) {
        c.moveTo(x, y(sample[index]));
      } else {
        c.lineTo(x, y(sample[index]));
      }
    });
    c.stroke();
  };
  plot(2, FELT, 1);
  plot(3, SIM, 2);
  plot(1, SENT, 2);
}
