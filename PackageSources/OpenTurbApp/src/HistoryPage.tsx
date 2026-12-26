import { Button, GamepadUiView, RequiredProps, TVNode, UiViewProps } from "@efb/efb-api";
import { FSComponent, VNode } from "@microsoft/msfs-sdk";
import { drawForce, drawStrength } from "./Charts";
import { windText } from "./Health";
import { APP_VERSION, ModuleLink } from "./ModuleLink";

interface HistoryPageProps extends RequiredProps<UiViewProps, "appViewService"> {
  link: ModuleLink;
}

/** The last five minutes: what the weather data said, what was sent, what the sim added and what was felt */
export class HistoryPage extends GamepadUiView<HTMLDivElement, HistoryPageProps> {
  public readonly tabName = HistoryPage.name;

  private readonly strengthRef = FSComponent.createRef<HTMLCanvasElement>();
  private readonly forceRef = FSComponent.createRef<HTMLCanvasElement>();

  public onAfterRender(node: VNode): void {
    super.onAfterRender(node);
    this.props.link.tick.sub(() => {
      if (!this.props.appViewService.isActive("History")) return;
      drawStrength(this.strengthRef.instance, this.props.link.samples);
      drawForce(this.forceRef.instance, this.props.link.samples);
    }, true);
  }

  public render(): TVNode<HTMLDivElement> {
    return (
      <div ref={this.gamepadUiViewRef} class="turb-page">
        <div class="top">
          <div class="now headline">Last 5 minutes</div>
          <div class="corner">
            <Button class="power" callback={(): void => void this.props.appViewService.goBack()}>
              <span>Back</span>
            </Button>
            <div class="version">{`v${APP_VERSION}`}</div>
          </div>
        </div>

        <div class="history alone">
          <div class="chart-title">Turbulence in the weather data</div>
          <canvas ref={this.strengthRef} class="chart" />
          <div class="chart-title">
            <span class="key key-sent">Sent to the sim</span>
            <span class="key key-sim">The sim's own gusts</span>
            <span class="key key-felt">Total felt</span>
          </div>
          <canvas ref={this.forceRef} class="chart" />
          <div class="chart-title">{this.props.link.status.map((s) => `Wind: ${windText(s)}`)}</div>
        </div>
      </div>
    ) as TVNode<HTMLDivElement>;
  }
}
