import { BOT_API_ROOT } from 'config/env-config';
import { Api } from 'teleproto';
import type { MappedStoryItem } from 'types';

/**
 * Largest file, in MB, the bot can upload: 50 through Telegram's hosted Bot
 * API, 2000 through a self-hosted server running in --local mode.
 */
export const MAX_UPLOAD_MB = BOT_API_ROOT ? 2000 : 50;

/** True when a story was downloaded and is small enough to send as a file. */
export function isUploadable(story: MappedStoryItem): boolean {
  return Boolean(story.buffer) && Number(story.bufferSize ?? 0) <= MAX_UPLOAD_MB;
}

export interface VideoDetails {
  width?: number;
  height?: number;
  duration?: number;
  supports_streaming?: true;
}

/**
 * Dimensions and duration of a story video, copied from the original document.
 * Telegram does not reliably work these out itself for large uploads, which
 * then show as a square with no length and cannot be streamed.
 */
export function videoDetails(story: MappedStoryItem): VideoDetails {
  const document = (story.media as Api.MessageMediaDocument | undefined)?.document as
    | Api.Document
    | undefined;
  const video = document?.attributes?.find(
    (attribute): attribute is Api.DocumentAttributeVideo =>
      attribute.className === 'DocumentAttributeVideo',
  );
  if (!video) return {};
  return {
    width: video.w,
    height: video.h,
    duration: Math.round(video.duration),
    supports_streaming: true,
  };
}
