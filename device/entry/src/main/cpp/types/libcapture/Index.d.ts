export interface CaptureStatus {
  key: string;
  errorCode?: number;
}

export const start: (continuousFrames?: boolean) => boolean;
export const stop: () => void;
export const getStatus: () => CaptureStatus;
export const isActive: () => boolean;
