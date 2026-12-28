/// <reference types="@microsoft/msfs-types/js/common" />
import { Subject } from "@microsoft/msfs-sdk";

export type TestLevel = "Light" | "Moderate" | "Severe";

/** Sent by the module once a second. See SendStatus in module/OpenTurb.cpp. */
export interface ModuleStatus {
  /** Whether a line sweeps over the radar */
  scanLine: boolean;
  on: boolean;
  /** Why nothing is being sent to the sim, or empty if it is */
  idle: string;
  /** Seconds left of the test, 0 when not testing */
  test: number;
  /** Which test is running, or empty */
  testLevel: TestLevel | "";
  /** The last full test, or empty: average g that real turbulence would give this aircraft, and what the sim gave */
  resultLevel: TestLevel | "";
  resultExpected: number;
  resultFelt: number;
  aircraft: string;
  airframe: string;
  /** For this airframe: 1 is 100% */
  intensity: number;

  /** Forecast model in use, or empty if there is no weather yet */
  source: string;
  region: string;
  km: number;
  loading: boolean;
  problem: string;
  /** Why the radar does not work now, or empty */
  radarOff: "" | "ground" | "low";
  /** "outside" means that the sim's date has no real weather, so live weather is used */
  time: "live" | "past" | "outside";
  /** Unix time of the weather in use */
  weatherTime: number;

  /** Strength of the turbulence, and what it is made of */
  edr: number;
  category: string;
  shear: number;
  ground: number;
  heat: number;
  cloud: number;
  /** Strongest vertical push in the last second, in g */
  sent: number;
  /** Largest change from 1 g in the last second, from the sim itself */
  felt: number;
  /** What the sim's own gusts would give this aircraft, largest in the last second, in g */
  simGust: number;
  /** Average wind here over the last minute, in the sim and in the forecast. -1 if not known */
  simWindKt: number;
  forecastWindKt: number;
  /** How much of the forecast's rough air near the ground is used. Below 1 if the sim has less wind than the forecast */
  groundShare: number;
  /** How much of the gusts Open Turb adds. Below 1 if the sim makes some itself */
  gustShare: number;
  altFt: number;
  /** Rough air within 10 minutes on this track, with this climb or descent, or empty */
  ahead: "Moderate" | "Severe" | "";
  /** Until it starts, 0 if it is here already */
  aheadMinutes: number;
  /** Minutes ahead that there is weather for */
  aheadKnown: number;
  /** 1 if it is met in a climb, -1 in a descent, 0 in level flight */
  aheadWay: number;
  /** Height where it starts */
  aheadFt: number;
  /** Nearest heights without it, or where a climb or descent leaves it. 0 if there is none */
  smoothDownFt: number;
  smoothUpFt: number;
  /** Strength along this track, from now on, every 10 seconds. Shorter if not all is known, empty when not in steady flight */
  route: number[];
  /** Height along it, every 2 minutes */
  routeFt: number[];
  /** Measuring how the sim responds to small pushes, before sending any turbulence */
  checking: boolean;
  /** What that found for each axis, or why the turbulence was stopped */
  check: string;
  /** Strength here at 0, 3,000, 6,000... 45,000 ft */
  profile: number[];
}

export type RadarMode = "vertical" | "horizontal";

/** A slice of the forecast ahead, sent while it is on screen. See SendRadar in module/OpenTurb.cpp. */
export interface RadarPicture {
  mode: RadarMode;
  /** Nautical miles */
  range: number;
  /** Of the horizontal slice, in degrees up */
  tilt: number;
  /** Where it was made. Degrees */
  lat: number;
  lon: number;
  altFt: number;
  /** Bottom and top of the vertical slice */
  lowFt: number;
  highFt: number;
  /** Degrees to each side of the horizontal slice */
  angle: number;
  track: number;
  steps: number;
  across: number;
  /** One character for each cell, nearest first, then from low to high or left to right */
  cells: string;
  /** Height along the track, evenly from here to the end of the range */
  path: number[];
  /** Height of the ground along the track, likewise. Empty in the horizontal slice, or if the sim has not given it */
  ground: number[];
  loading: boolean;
  /** No more downloads to the sides in this session */
  limited: boolean;
}

/** Sent when asked for. See SendDetails in module/OpenTurb.cpp. */
export interface ModuleDetails {
  version: string;
  /** Version of the sim */
  sim: string;
  fps: number;
  /** Time acceleration */
  rate: number;
  report: "" | "saving" | "saved" | "failed";
  /** The sim's own gusts over the last minute: up and down in kt, along the ground in kt, changes a second. Empty if not flying */
  simWind: number[];
  /** What became of the heights of the ground */
  terrain: string;
  /** What was measured in the last test of each level */
  tests: Record<string, string>;
  /** Unix time and what happened, oldest first */
  events: [number, string][];
}

/** The same as VERSION in module/OpenTurb.cpp */
export const APP_VERSION = "1.2.10";

/** One second: strength (EDR), g sent, g felt, g that the sim's own gusts would give */
export type Sample = [number, number, number, number];

export const HISTORY_SECONDS = 300;
const REPLY_TIMEOUT_MS = 3000;

/** Talks to the WASM module (module/OpenTurb.cpp) over the sim's CommBus. */
export class ModuleLink {
  public readonly status = Subject.create<ModuleStatus | null>(null);
  public readonly details = Subject.create<ModuleDetails | null>(null);
  public readonly silent = Subject.create(false);
  /** Goes up each time the samples change */
  public readonly tick = Subject.create(0);
  public samples: Sample[] = [];
  /** How the last request for the height of the ground went, see Terrain */
  public terrain = "not asked for";
  public readonly radar = Subject.create<RadarPicture | null>(null);
  /** Whether the tablet shows this app. Nothing extra is downloaded for a picture that nobody sees. */
  public isVisible = false;

  private listener?: ViewListener.ViewListener;
  private isReady = false;
  private readonly queue: string[] = [];
  private replyTimer?: number;

  public connect(): void {
    if (!this.listener) {
      // This is the listener that the SDK's CommBus.js helper wraps.
      this.listener = RegisterViewListener("JS_LISTENER_COMM_BUS", () => {
        this.isReady = true;
        this.queue.splice(0).forEach((payload) => this.post(payload));
      });
      this.listener.on("OPENTURB_STATUS", this.onStatus);
      this.listener.on("OPENTURB_HISTORY", this.onHistory);
      this.listener.on("OPENTURB_DETAILS", this.onDetails);
      this.listener.on("OPENTURB_RADAR", this.onRadar);
    }
    this.send({ cmd: "history" });
    this.send({ cmd: "status" });
    this.requestDetails();
  }

  public setPower(on: boolean): void {
    this.send({ cmd: "power", on });
  }

  /** Whether a line sweeps over the radar */
  public setScanLine(on: boolean): void {
    this.send({ cmd: "scanline", on });
  }

  public setIntensity(value: number): void {
    this.send({ cmd: "intensity", value });
  }

  /** 20 seconds of turbulence whatever the weather. It replaces a test that is already running. */
  public test(level: TestLevel): void {
    this.send({ cmd: "test", level });
  }

  public stopTest(): void {
    this.send({ cmd: "stoptest" });
  }

  public requestDetails(): void {
    this.send({ cmd: "details" });
  }

  /**
   * Has to be repeated within 5 seconds, or the pictures stop. The module keeps the choices, because the tablet in the
   * cockpit and its pop-out window are two copies of this app and have to show the same.
   */
  public requestRadar(change: { mode?: RadarMode; range?: number; tilt?: number } = {}): void {
    this.send({ cmd: "radar", ...change });
  }

  /** Heights of the ground in metres, ray by ray. See Terrain in module/OpenTurb.cpp. */
  public sendTerrain(terrain: { lat: number; lon: number; track: number; range: number; half: number; rays: number; m: number[] }): void {
    this.send({ cmd: "terrain", ...terrain }, false);
  }

  public saveReport(text: string): void {
    this.send({ cmd: "report", text });
  }

  private send(command: object, hasReply = true): void {
    const payload = JSON.stringify(command);
    if (hasReply) this.expectReply();
    if (this.isReady) {
      this.post(payload);
    } else {
      this.queue.push(payload);
    }
  }

  private expectReply(): void {
    window.clearTimeout(this.replyTimer);
    this.replyTimer = window.setTimeout(() => this.silent.set(true), REPLY_TIMEOUT_MS);
  }

  private post(payload: string): void {
    this.listener?.call("COMM_BUS_WASM_CALLBACK", "OPENTURB_COMMAND", payload);
  }

  private readonly onStatus = (json: string): void => {
    let status: ModuleStatus;
    try {
      status = JSON.parse(json) as ModuleStatus;
    } catch (e) {
      console.error("[Open Turb] unreadable status", json, e);
      return;
    }
    window.clearTimeout(this.replyTimer);
    this.silent.set(false);
    this.status.set(status);
    if (this.samples.length === 0 || !["Paused", "Waiting for a flight", "The sim is not moving the aircraft"].includes(status.idle)) {
      this.samples.push([status.edr, status.sent, status.felt, status.simGust]);
      this.samples.splice(0, this.samples.length - HISTORY_SECONDS);
    }
    this.tick.set(this.tick.get() + 1);
  };

  private readonly onDetails = (json: string): void => {
    try {
      this.details.set(JSON.parse(json) as ModuleDetails);
    } catch (e) {
      console.error("[Open Turb] unreadable details", json, e);
    }
  };

  private readonly onRadar = (json: string): void => {
    try {
      this.radar.set(JSON.parse(json) as RadarPicture);
    } catch (e) {
      console.error("[Open Turb] unreadable radar picture", json, e);
    }
  };

  private readonly onHistory = (json: string): void => {
    try {
      this.samples = (JSON.parse(json) as { samples: Sample[] }).samples;
      this.tick.set(this.tick.get() + 1);
    } catch (e) {
      console.error("[Open Turb] unreadable history", json, e);
    }
  };
}
