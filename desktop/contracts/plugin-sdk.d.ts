/** API v1. Use import type in .cts entries. The installer erases types and loads CommonJS. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Options = Record<string, Json>;
type Awaitable<T> = T | Promise<T>;
export type SearchMode = 'local' | 'auto' | 'full';

export type PluginManifest = {
  apiVersion: 1;
  id: string;
  name: string;
  version: string;
  entry: string;
  timeoutMs?: number;
} & (
  | { kind: 'device' }
  | { kind: 'feature'; algorithm: {
      version: number;
      defaults: { threshold: number; searchMode?: SearchMode; options?: Options };
      parameters?: Options;
    } }
  | { kind: 'context'; device?: string; pixels?: boolean }
  | { kind: 'view'; device?: string; pixels?: boolean; requires?: string[] }
);

/** Normalized coordinates in [0, 1] with a top-left origin. */
export interface Region { x: number; y: number; width: number; height: number }
export interface Pixels {
  width: number;
  height: number;
  /** Shared RGBA bytes, row-major. Never mutate or retain across calls. */
  data: Readonly<Uint8Array>;
  grayscale: boolean;
}
export interface FeatureParams { threshold: number; searchMode: SearchMode; options: Options }
export interface Feature<S extends Json = Json> {
  kind: string;
  algorithmId: string;
  algorithmVersion: number;
  signature: S;
  region: Region;
  searchRegion?: Region;
  params: FeatureParams;
  aspect: number;
  viewport?: Region;
  targetId?: string;
  state?: string;
}
/** Synchronous, side-effect-free functions. Increment algorithm.version for incompatible signatures. */
export interface FeaturePlugin<S extends Json = Json> {
  extract(input: {
    frame: Pixels; region: Region; searchRegion?: Region; params: FeatureParams;
    /** Additional reference frames only. */
    samples: Pixels[];
  }): S;
  /** The host handles auto retries and thresholds. A hit must include bounds inside restrict. */
  match(input: {
    frame: Pixels; feature: Feature<S>; restrict: Region; searchMode: 'local' | 'full';
  }): { score: number; bounds?: Region };
}

export interface Frame {
  frameId: string;
  width: number;
  height: number;
  capturedAt: number;
  /** Read-only shared RGBA bytes, supplied only when the manifest sets pixels to true. */
  data?: Readonly<Uint8Array>;
}
export interface Match { viewId: string; similarity: number }
export interface ContextInput {
  frame: Frame;
  deviceId?: string;
  resourcesPath?: string;
  signal: AbortSignal;
  options: Options;
  recognition: {
    status: 'matched' | 'ambiguous' | 'unrecognized';
    viewId?: string;
    bounds?: Region;
    matches: Match[];
  };
}
export interface ContextPlugin<T extends Json = Json> {
  collect(input: ContextInput): Awaitable<T>;
}
export type ExtensionResult =
  | { status: 'ok'; value: Json; startedAt: number; observedAt: number }
  | { status: 'error'; code: string; startedAt?: number };
export interface ViewInput extends ContextInput {
  views: { viewId: string; name: string; appId: string; description: string; viewType: 'page' | 'loading' | 'logo' }[];
  /** Only the context IDs in requires are supplied. */
  extensions: Record<string, ExtensionResult | undefined>;
}
export interface ViewPlugin {
  /** Return at most 128 candidates from views. Similarities are in [0, 1]. */
  recognize(input: ViewInput): Awaitable<{ matches: Match[]; data?: Json }>;
}

export interface DeviceScreen { width: number; height: number; physicalWidth: number; physicalHeight: number; audio?: boolean }
export interface DeviceSession {
  id: string;
  attempt: number;
  viewSessionId: string;
  screenId?: string;
  screen: DeviceScreen | null;
  closing?: boolean;
}
export interface DeviceEvents {
  'session-starting': { deviceId: string; attempt: number };
  geometry: { screen: DeviceScreen; attempt: number };
  'rgba-frame': { data: Uint8Array; attempt: number };
  /** H.264 Annex B, one access unit or codec configuration per event. PTS in microseconds, no B frames. */
  video: { packet: { data: Uint8Array; pts: number }; attempt: number };
  /** When screen.audio is true, interleaved stereo s16le at 48 kHz (max 65536 bytes), same microsecond clock as video. */
  audio: { packet: { data: Uint8Array; pts: number }; attempt: number };
  ended: { message: string; attempt: number };
}
export interface DeviceOptions {
  resourcesPath?: string;
  onEvent?<K extends keyof DeviceEvents>(name: K, payload: DeviceEvents[K]): void;
}
export type CaptureRequest = { quality?: 'original' | 'compressed'; grayscale?: boolean } & (
  | { kind: 'pixels'; afterFrameNumber?: number }
  | { kind: 'frame' }
  | { kind: 'video'; durationSeconds: number; includeAudio?: boolean }
);
/** Use the current session attempt and a frameId of the form attempt:positiveFrameNumber. */
export type CaptureResult = { attempt: number; frameId: string; capturedAt: number } & (
  | { unchanged: true }
  | { width: number; height: number; data: Uint8Array; mime: 'image/rgba' | 'image/png' | 'image/jpeg' | 'video/webm' }
);
export interface Point { x: number; y: number }
export interface DeviceActions {
  connect?(deviceId: string, signal?: AbortSignal, attempt?: number):
    Awaitable<{ deviceId: string; connected: boolean; screen: DeviceScreen }>;
  disconnect?(attempt?: number): Awaitable<{ disconnected: boolean }>;
  tap?(point: Point, signal?: AbortSignal): Awaitable<void>;
  longPress?(input: Point & { durationMs?: number }, signal?: AbortSignal): Awaitable<void>;
  swipe?(input: { points: Point[]; durationMs?: number }, signal?: AbortSignal): Awaitable<void>;
  keyboard?(input: { keys: string[]; repeat?: number }, signal?: AbortSignal): Awaitable<void>;
  inputText?(input: { text: string }, signal?: AbortSignal): Awaitable<void>;
  systemKey?(key: string, signal?: AbortSignal): Awaitable<void>;
}
export type HdcStep =
  | { command: 'start_app'; bundleName: string; abilityName: string }
  | { command: 'stop_app'; bundleName: string }
  | { command: 'list_apps' | 'device_model' };
/** Only valid inside withInput. Run commands sequentially against the same session. */
export interface DeviceInput extends Pick<DeviceActions, 'longPress' | 'swipe' | 'systemKey'> {
  check(): void;
  tap(point: Point, signal?: AbortSignal): Awaitable<void>;
  hdc?(args: HdcStep, signal?: AbortSignal): Awaitable<{ output: string; truncated: boolean }>;
}
export interface DeviceProvider {
  listDevices(): Awaitable<{ id: string; label: string }[]>;
  /** Return the same object throughout a connection. Change screenId when geometry changes. */
  currentSession(): DeviceSession | null | undefined;
  actions: DeviceActions;
  maxInputTextLength?: number;
  validateKeyCode?(code: string): boolean;
  close(): Awaitable<void>;
  requestCapture?(request: CaptureRequest, signal?: AbortSignal): Awaitable<CaptureResult>;
  withInput?<T>(operation: (input: DeviceInput) => Promise<T>): Promise<T>;
}
export interface DevicePlugin {
  createDevice(options: DeviceOptions): DeviceProvider;
}
