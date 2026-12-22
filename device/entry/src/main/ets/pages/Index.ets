import { bundleManager, common, wantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import capture from 'libcapture.so';

@Entry
@Component
struct Index {
  @State private versionName: string = '';
  @State private status: string = '';
  @State private active: boolean = false;
  @State private busy: boolean = false;
  @State private continuousFrames: boolean = false;
  @State private captureAudio: boolean = false;
  private timer: number = -1;
  private visible: boolean = false;
  private captureAttempted: boolean = false;
  private backgroundTask: boolean = false;

  aboutToAppear(): void {
    this.visible = true;
    try {
      this.versionName =
        bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT).versionName;
    } catch {
      this.versionName = '';
    }
    this.timer = setInterval(() => {
      if (this.captureAttempted) {
        this.updateStatus();
        this.active = capture.isActive();
      }
      if (!this.active && !this.busy) {
        this.stopBackgroundTask();
      }
    }, 250);
  }

  private updateStatus(): void {
    const result = capture.getStatus();
    this.setStatus(result.key, result.errorCode);
  }

  private setStatus(key: string, detail?: string | number): void {
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    try {
      this.status = detail === undefined
        ? context.resourceManager.getStringByNameSync(key)
        : context.resourceManager.getStringByNameSync(key, detail);
    } catch {
      this.status = '';
    }
  }

  aboutToDisappear(): void {
    this.visible = false;
    clearInterval(this.timer);
    capture.stop();
    this.stopBackgroundTask();
  }

  private async startListening(): Promise<void> {
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.busy = true;
    this.captureAttempted = false;
    try {
      const agent = await wantAgent.getWantAgent({
        wants: [{ bundleName: context.abilityInfo.bundleName, abilityName: context.abilityInfo.name }],
        operationType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      });
      await backgroundTaskManager.startBackgroundRunning(
        context, backgroundTaskManager.BackgroundMode.AUDIO_RECORDING, agent
      );
      this.backgroundTask = true;
      if (!this.visible) {
        this.stopBackgroundTask();
        return;
      }
      this.captureAttempted = true;
      this.active = capture.start(this.continuousFrames, this.captureAudio);
      this.updateStatus();
    } catch (error) {
      const failure = error as Error;
      this.setStatus('capture_background_failed', failure.message);
    } finally {
      this.busy = false;
    }
  }

  private stopBackgroundTask(): void {
    if (!this.backgroundTask) {
      return;
    }
    this.backgroundTask = false;
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    backgroundTaskManager.stopBackgroundRunning(context).catch(() => {});
  }

  build() {
    Scroll() {
      Column({ space: 18 }) {
        Column({ space: 6 }) {
          Text($r('app.string.app_name'))
            .fontSize(31).fontWeight(FontWeight.Bold).fontColor('#142235').textAlign(TextAlign.Center)
          if (this.versionName) {
            Text($r('app.string.capture_version', this.versionName))
              .fontSize(14).fontColor('#43576E')
          }
          Text($r('app.string.pc_client_version'))
            .fontSize(14).fontColor('#43576E')
        }
        Text($r('app.string.capture_instructions'))
          .fontSize(16).fontColor('#43576E').textAlign(TextAlign.Center)
        Column({ space: 4 }) {
          Row({ space: 12 }) {
            Text($r('app.string.capture_audio'))
              .fontSize(16).fontColor('#142235').layoutWeight(1)
            Toggle({ type: ToggleType.Switch, isOn: this.captureAudio })
              .enabled(!this.active && !this.busy)
              .accessibilityText($r('app.string.capture_audio'))
              .onChange((enabled: boolean) => {
                this.captureAudio = enabled;
              })
          }
          Text($r('app.string.capture_audio_hint'))
            .fontSize(13).fontColor('#43576E').width('100%')
          if (this.captureAudio && deviceInfo.sdkApiVersion < 18) {
            Text($r('app.string.capture_audio_legacy_hint'))
              .fontSize(13).fontColor('#8A4B08').width('100%')
          }
        }
        .width('100%')
        .padding(14)
        .backgroundColor('#FFFFFF')
        .borderRadius(12)
        if (deviceInfo.sdkApiVersion >= 18) {
          Column({ space: 4 }) {
            Row({ space: 12 }) {
              Text($r('app.string.capture_continuous'))
                .fontSize(16).fontColor('#142235').layoutWeight(1)
              Toggle({ type: ToggleType.Switch, isOn: this.continuousFrames || this.captureAudio })
                .enabled(!this.active && !this.busy && !this.captureAudio)
                .accessibilityText($r('app.string.capture_continuous'))
                .onChange((enabled: boolean) => {
                  if (!this.captureAudio) {
                    this.continuousFrames = enabled;
                  }
                })
            }
            Text(this.captureAudio
              ? $r('app.string.capture_continuous_audio_hint')
              : $r('app.string.capture_continuous_hint'))
              .fontSize(13).fontColor('#43576E').width('100%')
          }
          .width('100%')
          .padding(14)
          .backgroundColor('#FFFFFF')
          .borderRadius(12)
        }
        Button(this.active ? $r('app.string.capture_stop') : $r('app.string.capture_start'))
          .fontSize(17)
          .backgroundColor('#175BCB')
          .enabled(!this.busy)
          .onClick(() => {
            if (this.active) {
              capture.stop();
              return;
            }
            this.startListening();
          })
        Text(this.status || $r('app.string.capture_idle'))
          .fontSize(14).fontColor('#43576E').textAlign(TextAlign.Center)
      }
      .width('100%')
      .constraintSize({ maxWidth: 480 })
      .padding(24)
    }
    .width('100%')
    .height('100%')
    .align(Alignment.Center)
    .scrollBar(BarState.Auto)
    .backgroundColor('#F2F5F9')
  }
}
