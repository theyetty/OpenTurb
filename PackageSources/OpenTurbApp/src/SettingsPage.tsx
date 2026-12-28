import { Button, GamepadUiView, RequiredProps, TVNode, UiViewProps } from "@efb/efb-api";
import { FSComponent, Subject, VNode } from "@microsoft/msfs-sdk";
import { Preset, presetName, PRESETS } from "./Health";
import { APP_VERSION, ModuleLink } from "./ModuleLink";

interface SettingsPageProps extends RequiredProps<UiViewProps, "appViewService"> {
  link: ModuleLink;
}

const STEP = 0.1;
const MAX_INTENSITY = 2;

/** How strongly the turbulence is felt, kept for each aircraft, and what the radar looks like */
export class SettingsPage extends GamepadUiView<HTMLDivElement, SettingsPageProps> {
  public readonly tabName = SettingsPage.name;

  /** Shown straight away while the module catches up */
  private readonly intensity = Subject.create(1);
  private readonly hasScanLine = Subject.create(true);
  private readonly aircraft = this.props.link.status.map((s) => (s?.aircraft ? `Intensity for ${s.aircraft}` : "Intensity"));

  public onAfterRender(node: VNode): void {
    super.onAfterRender(node);
    this.props.link.status.sub((s) => {
      if (!s) return;
      this.intensity.set(s.intensity);
      this.hasScanLine.set(s.scanLine);
    }, true);
  }

  private setIntensity(to: number): void {
    const value = Math.round(to * 10) / 10;
    this.intensity.set(Math.max(0, Math.min(MAX_INTENSITY, value)));
    this.props.link.setIntensity(this.intensity.get());
  }

  private renderScanLine(on: boolean): VNode {
    const press = (): void => {
      this.hasScanLine.set(on);
      this.props.link.setScanLine(on);
    };
    return (
      <Button class={{ mode: true, chosen: this.hasScanLine.map((now) => now === on) }} callback={press}>
        <span>{on ? "On" : "Off"}</span>
      </Button>
    );
  }

  private renderPreset(preset: Preset): VNode {
    return (
      <Button
        class={{ third: true, chosen: this.intensity.map((value) => presetName(value) === preset.name) }}
        callback={(): void => this.setIntensity(preset.value)}
      >
        <span>{preset.name}</span>
      </Button>
    );
  }

  public render(): TVNode<HTMLDivElement> {
    return (
      <div ref={this.gamepadUiViewRef} class="turb-page">
        <div class="top">
          <div class="now headline">Settings</div>
          <div class="corner">
            <Button class="power" callback={(): void => void this.props.appViewService.goBack()}>
              <span>Back</span>
            </Button>
            <div class="version">{`v${APP_VERSION}`}</div>
          </div>
        </div>

        <div class="section">{this.aircraft}</div>
        <div class="settings">{PRESETS.map((preset) => this.renderPreset(preset))}</div>
        <div class="settings">
          <Button class="step" callback={(): void => this.setIntensity(this.intensity.get() - STEP)}>
            <span>-</span>
          </Button>
          <div class="percent">{this.intensity.map((value) => `${presetName(value)} ${Math.round(value * 100)}%`)}</div>
          <Button class="step" callback={(): void => this.setIntensity(this.intensity.get() + STEP)}>
            <span>+</span>
          </Button>
        </div>
        <div class="note">Saved for this aircraft. At 100%, its size, weight and speed decide how much it moves.</div>

        <div class="section">Radar scan line</div>
        <div class="settings">
          {this.renderScanLine(true)}
          {this.renderScanLine(false)}
        </div>
        <div class="note">Saved for all aircraft. When off, the radar keeps updating, but without the moving line.</div>
      </div>
    ) as TVNode<HTMLDivElement>;
  }
}
