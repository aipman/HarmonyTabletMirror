import { common, wantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import capture from 'libcapture.so';

@Entry
@Component
struct Index {
  @State private status: string = '等待开始';
  @State private active: boolean = false;
  @State private busy: boolean = false;
  private timer: number = -1;
  private visible: boolean = false;
  private captureAttempted: boolean = false;
  private backgroundTask: boolean = false;

  aboutToAppear(): void {
    this.visible = true;
    this.timer = setInterval(() => {
      if (this.captureAttempted) {
        this.status = capture.getStatus();
        this.active = capture.isActive();
      }
      if (!this.active && !this.busy) {
        this.stopBackgroundTask();
      }
    }, 250);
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
      this.active = capture.start();
      this.status = capture.getStatus();
    } catch (error) {
      const failure = error as Error;
      this.status = `无法启动后台录屏任务 ${failure.message}`;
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
    Column({ space: 18 }) {
      Text('平板 USB 投屏').fontSize(31).fontWeight(FontWeight.Bold).fontColor('#142235')
      Text('通过 USB 连接 Mac。在电脑上连接后，请在平板上允许录屏。')
        .fontSize(16).fontColor('#43576E').textAlign(TextAlign.Center)
      Button(this.active ? '停止投屏' : '开启投屏')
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
      Text(this.status).fontSize(14).fontColor('#43576E').textAlign(TextAlign.Center)
    }
    .justifyContent(FlexAlign.Center)
    .width('100%')
    .height('100%')
    .padding(32)
    .backgroundColor('#F2F5F9')
  }
}
