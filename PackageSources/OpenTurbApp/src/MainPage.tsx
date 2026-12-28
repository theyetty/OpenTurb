import { Button, GamepadUiView, RequiredProps, TVNode, UiViewProps } from "@efb/efb-api";
import { FSComponent, MappedSubject, Subject, VNode } from "@microsoft/msfs-sdk";
import { bandColor, thousands } from "./Charts";
import { health } from "./Health";
import { APP_VERSION, ModuleLink, ModuleStatus, RadarMode, RadarPicture } from "./ModuleLink";
import { blankPicture, KEY, RadarScreen } from "./Radar";
import { Terrain } from "./Terrain";

import "./Page.scss";

interface MainPageProps extends RequiredProps<UiViewProps, "appViewService"> {
  link: ModuleLink;
}

/** Nautical miles */
const RANGES = [10, 15, 20, 30, 40, 60];
/** Degrees. One is about 3,000 ft at 30 NM. */
const MAX_TILT = 10;

export class MainPage extends GamepadUiView<HTMLDivElement, MainPageProps> {
  public readonly tabName = MainPage.name;

  private readonly radarRef = FSComponent.createRef<HTMLCanvasElement>();
  private readonly coverRef = FSComponent.createRef<HTMLDivElement>();
  /** The module keeps these, see ModuleLink. They are copied here to show a press of a button straight away. */
  private readonly mode = Subject.create<RadarMode>("horizontal");
  private readonly range = Subject.create(30);
  private readonly terrain = new Terrain(this.props.link);
  private pressed = 0;
  private screen?: RadarScreen;
  private isAnimated = false;
  /** Of the horizontal slice, in degrees up */
  private readonly tilt = Subject.create(0);
  private readonly rangeText = this.range.map((range) => `${range} NM`);
  private readonly tiltText = this.tilt.map((tilt) => (tilt ? `${Math.abs(tilt)} deg ${tilt > 0 ? "up" : "down"}` : "Level"));

  private readonly status = this.props.link.status;
  private readonly isOn = this.status.map((s) => s?.on ?? false);

  private readonly problems = MappedSubject.create(
    ([status, details, silent]) => health(status, details, silent).filter((row) => row.state === "bad").length,
    this.status,
    this.props.link.details,
    this.props.link.silent
  );

  /** The same colours as the charts */
  private readonly color = this.status.map((s) => (s && !s.idle && !s.checking ? bandColor(s.edr) : "#eef1f6"));

  private readonly headline = MappedSubject.create(
    ([status, silent]) => {
      if (silent) return "No reply from the Open Turb module";
      if (!status) return "Connecting...";
      if (status.idle) return status.idle;
      if (status.checking) return "Checking the controls...";
      return status.test > 0 ? `Testing ${status.testLevel.toLowerCase()}: ${status.test} s left` : status.category;
    },
    this.status,
    this.props.link.silent
  );
  private readonly detail = MappedSubject.create(
    ([status, silent]) => (silent ? "If the sim is paused, unpause it and try again." : status ? describeAhead(status) || causes(status) : ""),
    this.status,
    this.props.link.silent
  );

  private readonly source = this.status.map((s) =>
    !s ? "-" : s.source ? `${s.source} (${s.km} km)` : s.loading ? "Downloading..." : "Not connected"
  );
  private readonly region = this.status.map((s) => s?.region || "-");
  private readonly time = this.status.map((s) => (s ? describeTime(s) : "-"));
  private readonly warning = this.status.map((s) => (s ? warn(s) : ""));
  private readonly isRoughAhead = MappedSubject.create(
    ([status, silent]) => !silent && !!status && !!describeAhead(status),
    this.status,
    this.props.link.silent
  );
  private readonly intensity = this.status.map((s) => (s ? `Intensity ${Math.round(s.intensity * 100)}%` : "Intensity"));

  public onAfterRender(node: VNode): void {
    super.onAfterRender(node);
    this.screen = new RadarScreen(this.radarRef.instance, this.coverRef.instance);
    this.props.link.tick.sub((tick) => {
      if (tick % 2 === 0) this.ask();
    }, true);
    this.props.link.radar.sub((picture) => {
      if (picture && this.isSeen()) this.terrain.follow(picture);
      this.refresh();
    });
    this.status.sub(() => this.refresh(), true);
  }

  private isSeen(): boolean {
    const { link, appViewService } = this.props;
    return link.isVisible && !!this.radarRef.instance.clientWidth && appViewService.isActive("Main");
  }

  private ask(change = {}): void {
    if (this.isSeen()) {
      this.props.link.requestRadar(change);
      if (!this.isAnimated) {
        this.isAnimated = true;
        requestAnimationFrame(this.animate);
      }
    }
  }

  private readonly animate = (time: number): void => {
    this.isAnimated = this.isSeen();
    if (this.isAnimated) {
      this.screen?.frame(time);
      requestAnimationFrame(this.animate);
    }
  };

  /** Why there is no picture and none is coming, or empty */
  private whyOff(s: ModuleStatus | null): string {
    if (!s || this.props.link.silent.get()) return "";
    if (s.idle === "Waiting for a flight") return s.idle;
    if (!s.on) return "Turbulence radar is off";
    if (s.radarOff === "ground") return "Turbulence radar is off on the ground";
    return s.radarOff === "low" ? "Turbulence radar works above 500 ft" : "";
  }

  private refresh(): void {
    const { link } = this.props;
    const status = this.status.get();
    const off = this.whyOff(status);
    const picture = link.radar.get();
    if (off && picture) {
      link.radar.set(null); // out of date when it works again. This calls here again.
      return;
    }
    if (picture && status?.source) {
      this.show(picture);
      return;
    }
    const blank = blankPicture(this.mode.get(), this.range.get(), status?.altFt ?? 0, status?.radarOff === "ground");
    this.screen?.set(blank, "", off || "Searching for data", !off);
  }

  private show(picture: RadarPicture): void {
    const isNew =
      picture.mode === this.mode.get() &&
      picture.range === this.range.get() &&
      picture.tilt === this.tilt.get();
    // A picture from just before the press may still be on its way.
    if (!isNew && Date.now() - this.pressed < 1000) return;
    this.mode.set(picture.mode);
    this.range.set(picture.range);
    this.tilt.set(picture.tilt);
    const hasWeather = /[^!~]/.test(picture.cells);
    const status = this.status.get();
    const note = picture.limited ? "Download limit reached" : status && isCloudy(status) ? "Cloud is not shown" : "";
    this.screen?.set(picture, note, hasWeather || picture.limited ? "" : "Searching for data", true);
  }

  private setMode(mode: RadarMode): void {
    this.pressed = Date.now();
    if (mode !== this.mode.get()) this.screen?.clear();
    this.mode.set(mode);
    this.ask({ mode });
    this.refresh();
  }

  private moveRange(way: number): void {
    const now = RANGES.findIndex((range) => range >= this.range.get());
    const range = RANGES[Math.max(0, Math.min(RANGES.length - 1, now + way))];
    this.pressed = Date.now();
    this.range.set(range);
    this.screen?.setRange(range);
    this.ask({ range });
    this.refresh();
  }

  private moveTilt(by: number): void {
    this.pressed = Date.now();
    this.tilt.set(Math.max(-MAX_TILT, Math.min(MAX_TILT, this.tilt.get() + by)));
    this.ask({ tilt: this.tilt.get() });
  }

  /** Buttons in a corner that the fan leaves free. The side view has a strip for them below it. */
  private renderKnob(side: "left" | "right", title: string, value: typeof this.source, move: (way: number) => void): VNode {
    return (
      <div class={this.mode.map((mode) => `knob knob-${side} knob-${mode}`)}>
        <div class="knob-text">
          <div class="fact-title">{title}</div>
          <div class="knob-value">{value}</div>
        </div>
        <div class="knob-buttons">
          <Button class="knob-button" callback={(): void => move(-1)}>
            <span>-</span>
          </Button>
          <Button class="knob-button" callback={(): void => move(1)}>
            <span>+</span>
          </Button>
        </div>
      </div>
    );
  }

  private renderMode(mode: RadarMode, name: string): VNode {
    return (
      <Button class={{ mode: true, chosen: this.mode.map((now) => now === mode) }} callback={(): void => this.setMode(mode)}>
        <span>{name}</span>
      </Button>
    );
  }

  private renderFact(title: string, value: Subject<string> | typeof this.source): VNode {
    return (
      <div class="fact">
        <div class="fact-title">{title}</div>
        <div class="fact-value">{value}</div>
      </div>
    );
  }

  public render(): TVNode<HTMLDivElement> {
    return (
      <div ref={this.gamepadUiViewRef} class="turb-page">
        <div class="top">
          <div class="now">
            <div class="headline" style={{ color: this.color }}>
              {this.headline}
            </div>
            <div class={{ detail: true, "detail-rough": this.isRoughAhead }}>{this.detail}</div>
          </div>
          <div class="corner">
            <Button
              class={{ power: true, "power-on": this.isOn }}
              callback={(): void => this.props.link.setPower(!this.isOn.get())}
            >
              <span>{this.isOn.map((on) => (on ? "On" : "Off"))}</span>
            </Button>
            <div class="version">{`v${APP_VERSION}`}</div>
          </div>
        </div>

        <div class={this.warning.map((text) => (text ? "warning" : "warning hidden"))}>{this.warning}</div>

        <div class="facts">
          {this.renderFact("Weather source", this.source)}
          {this.renderFact("Region", this.region)}
          {this.renderFact("Weather time", this.time)}
        </div>

        <div class="settings">
          {this.renderMode("horizontal", "Horizontal")}
          {this.renderMode("vertical", "Vertical")}
        </div>
        <div class="chart-title">
          <span class="radar-title">Turbulence radar</span> Forecast, not rain or storms. Not for avoiding terrain.
        </div>
        <div class="radar-box">
          <canvas ref={this.radarRef} class="radar" />
          <div ref={this.coverRef} class="radar" />
          {this.renderKnob("left", "Range", this.rangeText, (way) => this.moveRange(way))}
          {this.renderKnob("right", "Tilt", this.tiltText, (way) => this.moveTilt(way))}
        </div>
        <div class="radar-key">
          {KEY.map(({ name, color }) => (
            <div class="key-item">
              <div class="swatch" style={{ "background-color": color }} />
              {name}
            </div>
          ))}
        </div>

        <div class="settings">
          <Button class="third" callback={(): void => void this.props.appViewService.open("Intensity")}>
            <span>{this.intensity}</span>
          </Button>
          <Button class="third" callback={(): void => void this.props.appViewService.open("History")}>
            <span>History</span>
          </Button>
          <Button
            class={{ third: true, attention: this.problems.map((count) => count > 0) }}
            callback={(): void => void this.props.appViewService.open("Diagnostics")}
          >
            <span>{this.problems.map((count) => (count ? `Diagnostics (${count})` : "Diagnostics"))}</span>
          </Button>
        </div>
        <div class="credit">Weather data by Open-Meteo.com (CC BY 4.0), from the national weather services named above. For simulation only.</div>
      </div>
    ) as TVNode<HTMLDivElement>;
  }
}

/** Bumps from the cloud around the aircraft. The forecast does not say where cloud is, so neither the radar nor the warning knows about it. */
const isCloudy = (s: ModuleStatus): boolean => s.cloud >= 0.1;

/** What the turbulence is made of, strongest first */
function causes(s: ModuleStatus): string {
  if (s.checking) {
    return "Fly straight and level for a few seconds";
  }
  if (s.idle || s.test > 0) {
    return "";
  }
  const parts: [string, number][] = [
    ["wind shear", s.shear],
    ["wind over the ground", s.ground],
    ["thermals", s.heat],
    ["cloud", s.cloud],
  ];
  if (s.category === "Smooth") {
    return !s.ahead && s.aheadKnown >= 2 ? `Nothing rough for the next ${s.aheadKnown} min` : "Calm air";
  }
  const names = parts
    .filter((part) => part[1] >= 0.04)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2) // two lines at most
    .map((part) => part[0]);
  const here = names.length ? `From ${names.join(", ")}` : "Calm air";
  if (isCloudy(s)) return `${here}. The radar does not show cloud`;
  return !s.ahead && s.aheadKnown >= 2 ? `${here}. Nothing rough for ${s.aheadKnown} min` : here;
}

function describeAhead(s: ModuleStatus): string {
  if (!s.ahead || s.idle || s.checking || s.test > 0) {
    return "";
  }
  const feet = thousands;
  const where = s.aheadWay ? ` near ${feet(s.aheadFt)} ft` : "";
  const what = s.aheadMinutes ? `${s.ahead} in about ${s.aheadMinutes} min${where}.` : `${s.ahead} turbulence here.`;
  if (s.aheadWay) {
    const end = s.aheadWay > 0 ? s.smoothUpFt : s.smoothDownFt;
    return end ? `${what} Smoother ${s.aheadWay > 0 ? "above" : "below"} ${feet(end)} ft.` : what;
  }
  const heights = [s.smoothDownFt, s.smoothUpFt].filter((ft) => ft > 0).map(feet);
  const advice = heights.length ? ` Smoother at ${heights.join(" or ")} ft.` : s.aheadKnown >= 2 ? " No smoother height nearby." : "";
  return what + advice;
}

function describeTime(s: ModuleStatus): string {
  const clock = `${new Date(s.weatherTime * 1000).toISOString().slice(11, 16)} UTC`;
  return s.time === "past" ? `Past 24 hours, ${clock}` : `Live, ${clock}`;
}

function warn(s: ModuleStatus): string {
  if (s.idle === "Stopped for safety") {
    return "The aircraft moved in a way Open Turb did not expect. Turn it off and on to try again.";
  }
  if (!s.on) {
    return "";
  }
  if (s.time === "outside") {
    return "Real weather covers the past 24 hours only, so this flight uses live weather.";
  }
  return s.problem && !s.source ? s.problem : "";
}
