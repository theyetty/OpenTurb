import { Button, GamepadUiView, RequiredProps, TVNode, UiViewProps } from "@efb/efb-api";
import { FSComponent, Subject, VNode } from "@microsoft/msfs-sdk";
import { Preset, presetName, PRESETS } from "./Health";
import { APP_VERSION, ModuleLink } from "./ModuleLink";

interface IntensityPageProps extends RequiredProps<UiViewProps, "appViewService"> {
  link: ModuleLink;
}

const STEP = 0.1;
const MAX_INTENSITY = 2;

/** How strongly the turbulence is felt, kept for each aircraft */
export class IntensityPage extends GamepadUiView<HTMLDivElement, IntensityPageProps> {
  public readonly tabName = IntensityPage.name;

  /** Shown straight away while the module catches up */
  private readonly intensity = Subject.create(1);
  private readonly aircraft = this.props.link.status.map((s) => s?.aircraft || "No aircraft yet");

  public onAfterRender(node: VNode): void {
    super.onAfterRender(node);
    this.props.link.status.sub((s) => s && this.intensity.set(s.intensity), true);
  }

  private setIntensity(to: number): void {
    const value = Math.round(to * 10) / 10;
    this.intensity.set(Math.max(0, Math.min(MAX_INTENSITY, value)));
    this.props.link.setIntensity(this.intensity.get());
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
          <div class="now headline">Intensity</div>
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
      </div>
    ) as TVNode<HTMLDivElement>;
  }
}
