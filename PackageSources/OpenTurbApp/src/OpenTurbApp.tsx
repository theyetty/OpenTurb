import {
  App,
  AppBootMode,
  AppInstallProps,
  AppSuspendMode,
  AppView,
  AppViewProps,
  Efb,
  RequiredProps,
  TVNode,
} from "@efb/efb-api";
import { FSComponent, VNode } from "@microsoft/msfs-sdk";
import { DiagnosticsPage } from "./DiagnosticsPage";
import { HistoryPage } from "./HistoryPage";
import { IntensityPage } from "./IntensityPage";
import { MainPage } from "./MainPage";
import { ModuleLink } from "./ModuleLink";

/** Set in build.js: where the built app is served from inside the sim. */
declare const BASE_URL: string;

interface OpenTurbAppViewProps extends RequiredProps<AppViewProps, "bus"> {
  link: ModuleLink;
}

class OpenTurbAppView extends AppView<OpenTurbAppViewProps> {
  protected defaultView = "Main";

  protected registerViews(): void {
    this.appViewService.registerPage("Main", () => (
      <MainPage appViewService={this.appViewService} link={this.props.link} />
    ));
    this.appViewService.registerPage("Intensity", () => (
      <IntensityPage appViewService={this.appViewService} link={this.props.link} />
    ));
    this.appViewService.registerPage("History", () => (
      <HistoryPage appViewService={this.appViewService} link={this.props.link} />
    ));
    this.appViewService.registerPage("Diagnostics", () => (
      <DiagnosticsPage appViewService={this.appViewService} link={this.props.link} />
    ));
  }

  public onOpen(): void {
    this.show();
  }

  public onResume(): void {
    this.show();
  }

  public onPause(): void {
    this.props.link.isVisible = false;
  }

  public onClose(): void {
    this.props.link.isVisible = false;
  }

  private show(): void {
    this.props.link.isVisible = true;
    this.props.link.connect();
  }

  public render(): VNode {
    return <div class="openturb-app">{super.render()}</div>;
  }
}

// The class name, this folder's name and the package output folder must all be "OpenTurbApp":
// the EFB scopes the stylesheet by class name, and build.js scopes it by folder name.
class OpenTurbApp extends App {
  private readonly link = new ModuleLink();

  public BootMode = AppBootMode.COLD;
  public SuspendMode = AppSuspendMode.SLEEP;

  public get name(): string {
    return "Open Turb";
  }

  public get icon(): string {
    return `${BASE_URL}/Assets/app-icon.svg`;
  }

  public async install(_props: AppInstallProps): Promise<void> {
    await Efb.loadCss(`${BASE_URL}/OpenTurbApp.css`);
  }

  public render(): TVNode<OpenTurbAppView> {
    return <OpenTurbAppView bus={this.bus} link={this.link} />;
  }
}

Efb.use(OpenTurbApp);
