/**
 * The video generation status payload.
 *
 * The status strings are the provider contract, not decoration: a task poller
 * compares them to decide whether to keep polling, and `progress` is what the
 * console shows. The original implementation stores it as an `int` filled from a string a provider may
 * suffix with `%`, which is why `setProgressStr` trims and then goes through the
 * same unparsable-is-zero rule as `kitutil.String2Int`.
 */

import { string2Int } from '../kit/value';
import { marshalDto, registerDtoFields, type DtoField } from './marshal';

/** The `VideoStatus*` constants. */
export const VideoStatus = {
  Unknown: 'unknown',
  Queued: 'queued',
  InProgress: 'in_progress',
  Completed: 'completed',
  Failed: 'failed',
} as const;

export type VideoStatus = (typeof VideoStatus)[keyof typeof VideoStatus];

/** `dto.OpenAIVideoError`. */
export class OpenAIVideoError {
  message = '';
  code = '';
}

const OPENAI_VIDEO_ERROR_FIELDS: readonly DtoField[] = [
  { key: 'message', field: 'message', omit: 'value' },
  { key: 'code', field: 'code', omit: 'value' },
];

registerDtoFields(OpenAIVideoError, OPENAI_VIDEO_ERROR_FIELDS);

/** `dto.OpenAIVideo`. */
export class OpenAIVideo {
  id = '';
  /**兼容旧接口 待废弃 */
  task_id?: string;
  object = '';
  model = '';
  /** One of `VideoStatus`. */
  status = '';
  progress = 0;
  created_at = 0;
  completed_at?: number;
  expires_at?: number;
  seconds?: string;
  size?: string;
  remixed_from_video_id?: string;
  error?: OpenAIVideoError;
  metadata?: Record<string, unknown>;

  /** `SetProgressStr`: an unparsable value leaves the progress at zero. */
  setProgressStr(progress: string): void {
    this.progress = string2Int(progress.endsWith('%') ? progress.slice(0, -1) : progress);
  }

  /** `SetMetadata`: the map is created on first use, as the original implementation does. */
  setMetadata(key: string, value: unknown): void {
    (this.metadata ??= {})[key] = value;
  }
}

/** `NewOpenAIVideo`: a task that has not started yet still needs a wire shape. */
export function newOpenAIVideo(): OpenAIVideo {
  const video = new OpenAIVideo();
  video.object = 'video';
  video.status = VideoStatus.Queued;
  return video;
}

const OPENAI_VIDEO_FIELDS: readonly DtoField[] = [
  { key: 'id', field: 'id', omit: 'value' },
  { key: 'task_id', field: 'task_id', omit: 'zero' },
  { key: 'object', field: 'object', omit: 'value' },
  { key: 'model', field: 'model', omit: 'value' },
  { key: 'status', field: 'status', omit: 'value' },
  { key: 'progress', field: 'progress', omit: 'value' },
  { key: 'created_at', field: 'created_at', omit: 'value' },
  { key: 'completed_at', field: 'completed_at', omit: 'zero' },
  { key: 'expires_at', field: 'expires_at', omit: 'zero' },
  { key: 'seconds', field: 'seconds', omit: 'zero' },
  { key: 'size', field: 'size', omit: 'zero' },
  { key: 'remixed_from_video_id', field: 'remixed_from_video_id', omit: 'zero' },
  { key: 'error', field: 'error', omit: 'ptr' },
  { key: 'metadata', field: 'metadata', omit: 'empty' },
];

/** `MarshalJSON` for the video status, produced from the table above. */
export function marshalOpenAIVideo(video: OpenAIVideo): Record<string, unknown> {
  return marshalDto(OPENAI_VIDEO_FIELDS, video as unknown as Record<string, unknown>);
}
