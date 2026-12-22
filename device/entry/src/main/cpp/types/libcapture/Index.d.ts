export interface CaptureStatus {
  key: string;
  errorCode?: number;
}

export const start: (continuousFrames?: boolean, captureAudio?: boolean) => boolean;
export const stop: () => void;
export const getStatus: () => CaptureStatus;
export const isActive: () => boolean;
