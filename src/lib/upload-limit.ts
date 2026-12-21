import { BOT_API_ROOT, MAX_FILE_MB } from 'config/env-config';
import { Api } from 'teleproto';
import type { MappedStoryItem } from 'types';

const HOSTED_LIMIT_MB = 50;
const SELF_HOSTED_LIMIT_MB = 2000;

/**
 * Largest file, in MB, the bot sends. Telegram's hosted Bot API refuses more
 * than 50. A self-hosted server accepts 2000, but files are held in memory, so
 * MAX_FILE_MB (300 by default) applies there.
 */
export const MAX_UPLOAD_MB = BOT_API_ROOT
  ? Math.min(SELF_HOSTED_LIMIT_MB, Math.max(HOSTED_LIMIT_MB, MAX_FILE_MB))
  : HOSTED_LIMIT_MB;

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
