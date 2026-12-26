import { Button, GamepadUiView, RequiredProps, TVNode, UiViewProps } from "@efb/efb-api";
import { FSComponent, MappedSubject, VNode } from "@microsoft/msfs-sdk";
import { drawForce } from "./Charts";
import { clock, health, report } from "./Health";
import { APP_VERSION, ModuleLink, TestLevel } from "./ModuleLink";

import "./Page.scss";

interface DiagnosticsPageProps extends RequiredProps<UiViewProps, "appViewService"> {
  link: ModuleLink;
}

const LEVELS: TestLevel[] = ["Light", "Moderate", "Severe"];
const ROWS = [0, 1, 2, 3, 4, 5, 6];
const EVENTS = [0, 1, 2, 3, 4, 5];
const REFRESH_S = 3;

/** Turbulence tests, what works and what does not, and a report to share */
export class DiagnosticsPage extends GamepadUiView<HTMLDivElement, DiagnosticsPageProps> {
  public readonly tabName = DiagnosticsPage.name;

  private readonly forceRef = FSComponent.createRef<HTMLCanvasElement>();
  private readonly status = this.props.link.status;
  private readonly details = this.props.link.details;
  private readonly testing = this.status.map((s) => (s && s.test > 0 ? s.testLevel : ""));

  private readonly result = this.status.map((s) => {
    if (s && s.test > 0) {
      return s.checking ? "Checking the controls first. Fly straight and level" : s.idle ? `${s.idle}, so the test is waiting` : `${s.testLevel}: ${s.test} s left`;
    }
    return s && s.resultLevel
      ? `${s.resultLevel} test: expected ${s.resultExpected.toFixed(2)} g on average, the sim's g meter showed ${s.resultFelt.toFixed(2)} g`
      : "Works in any weather, once you are flying";
  });

  private readonly rows = MappedSubject.create(
    ([s, d, silent]) => health(s, d, silent),
    this.status,
    this.details,
    this.props.link.silent
  );

  /** Newest first */
  private readonly events = this.details.map((d) => (d ? d.events.slice(-EVENTS.length).reverse() : []));

  private readonly saved = this.details.map((d) => {
    switch (d?.report) {
      case "saving":
        return "Saving...";
      case "saved":
        return "Saved as openturb-report.txt in WASM\\MSFS2024\\yetty-openturb\\work, in the sim's data folder.";
      case "failed":
        return "The sim could not save the report. Share a screenshot of this page instead.";
      default:
        return "Something wrong? Share a screenshot of this page, or save a report. Neither includes your position.";
    }
  });

  public onAfterRender(node: VNode): void {
    super.onAfterRender(node);
    this.props.link.tick.sub((tick) => {
      if (!this.props.appViewService.isActive("Diagnostics")) return;
      drawForce(this.forceRef.instance, this.props.link.samples);
      if (tick % REFRESH_S === 0) this.props.link.requestDetails();
    }, true);
  }

  private readonly save = (): void => {
    this.props.link.saveReport(report(this.status.get(), this.details.get(), this.props.link.silent.get(), this.props.link.terrain));
  };

  private renderTest(level: TestLevel): VNode {
    const isRunning = this.testing.map((running) => running === level);
    return (
      <Button
        class={{ third: true, chosen: isRunning }}
        callback={(): void => (isRunning.get() ? this.props.link.stopTest() : this.props.link.test(level))}
      >
        <span>{isRunning.map((running) => (running ? "Stop" : level))}</span>
      </Button>
    );
  }

  public render(): TVNode<HTMLDivElement> {
    return (
      <div ref={this.gamepadUiViewRef} class="turb-page">
        <div class="top">
          <div class="now headline">Diagnostics</div>
          <div class="corner">
            <Button class="power" callback={(): void => void this.props.appViewService.goBack()}>
              <span>Back</span>
            </Button>
            <div class="version">{`v${APP_VERSION}`}</div>
          </div>
        </div>

        <div class="section">Try turbulence for 20 seconds</div>
        <div class="settings">{LEVELS.map((level) => this.renderTest(level))}</div>
        <div class="label fact-title">{this.result}</div>

        <div class="history alone">
          <div class="chart-title">
            <span class="key key-sent">Sent to the sim</span>
            <span class="key key-sim">The sim's own gusts</span>
            <span class="key key-felt">Total felt</span>
          </div>
          <canvas ref={this.forceRef} class="chart" />
        </div>

        <div class="section">Status</div>
        {ROWS.map((i) => (
          <div class={this.rows.map((rows) => (rows[i] ? `row ${rows[i].state}` : "hidden"))}>
            <div class="row-title">{this.rows.map((rows) => rows[i]?.title ?? "")}</div>
            <div class="row-text">{this.rows.map((rows) => rows[i]?.text ?? "")}</div>
          </div>
        ))}

        <div class="section">Recent events (UTC)</div>
        {EVENTS.map((i) => (
          <div class={this.events.map((events) => (events[i] ? "event" : "hidden"))}>
            {this.events.map((events) => (events[i] ? `${clock(events[i][0])}  ${events[i][1]}` : ""))}
          </div>
        ))}

        <div class="footer">
          <div class="credit">{this.saved}</div>
          <Button class="small" callback={this.save}>
            <span>Save report</span>
          </Button>
        </div>
      </div>
    ) as TVNode<HTMLDivElement>;
  }
}
