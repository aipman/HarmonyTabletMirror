import { UIAbility } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { window } from '@kit.ArkUI';
import capture from 'libcapture.so';

export default class EntryAbility extends UIAbility {
  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index').catch((error: BusinessError) => {
      hilog.error(0, 'VibeTestingCapture', 'Unable to load capture UI: %{public}d', error.code);
    });
  }

  onDestroy(): void {
    capture.stop();
  }
}
