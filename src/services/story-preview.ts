import * as jpeg from 'jpeg-js';
import type { Api } from 'teleproto';
import { strippedPhotoToJpg } from 'teleproto/Utils';

const MAX_TILES = 9;
// Encoding runs on the bot's main thread, so tiles stay small. The source is
// only ~40 px, and Telegram scales the image up smoothly anyway.
const TILE_WIDTH = 120;
const TILE_HEIGHT = 213; // 9:16, the shape of a story
const GAP = 4;
const BACKGROUND = 24;
const JPEG_QUALITY = 80;

interface Pixels {
  width: number;
  height: number;
  data: Uint8Array; // RGBA
}

/**
 * Returns the ~40 px thumbnail Telegram embeds in the story object itself, so
 * reading it needs no download and never touches the full media.
 * This is the only place that depends on the MTProto library's media shape.
 */
function embeddedThumbnail(story: Api.TypeStoryItem): Buffer | undefined {
  const media = 'media' in story ? story.media : undefined;
  if (!media) return undefined;

  let sizes: Api.TypePhotoSize[] | undefined;
  if ('photo' in media && media.photo && 'sizes' in media.photo) {
    sizes = media.photo.sizes;
  } else if ('document' in media && media.document && 'thumbs' in media.document) {
    sizes = media.document.thumbs;
  }
  const stripped = sizes?.find((size) => size.className === 'PhotoStrippedSize');
  return stripped && 'bytes' in stripped ? strippedPhotoToJpg(stripped.bytes) : undefined;
}

/** Averages each pixel with its neighbours, hiding the thumbnail's 8 px JPEG blocks. */
function soften({ width, height, data }: Pixels): Pixels {
  const softened = new Uint8Array(data.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        let sum = 0;
        let count = 0;
        for (let ny = Math.max(y - 1, 0); ny <= Math.min(y + 1, height - 1); ny += 1) {
          for (let nx = Math.max(x - 1, 0); nx <= Math.min(x + 1, width - 1); nx += 1) {
            sum += data[(ny * width + nx) * 4 + channel]!;
            count += 1;
          }
        }
        softened[(y * width + x) * 4 + channel] = Math.round(sum / count);
      }
    }
  }
  return { width, height, data: softened };
}

function decodeThumbnail(story: Api.TypeStoryItem): Pixels | undefined {
  try {
    const thumbnail = embeddedThumbnail(story);
    return thumbnail && soften(jpeg.decode(thumbnail, { useTArray: true, maxResolutionInMP: 1 }));
  } catch (error) {
    console.warn(`[StoryPreview] Could not decode the thumbnail of story ${story.id}:`, error);
    return undefined;
  }
}

/** Scales `source` to cover a tile (cropping the overflow), smoothing between pixels. */
function drawTile(canvas: Pixels, source: Pixels, left: number, top: number): void {
  const scale = Math.max(TILE_WIDTH / source.width, TILE_HEIGHT / source.height);
  const offsetX = (source.width - TILE_WIDTH / scale) / 2;
  const offsetY = (source.height - TILE_HEIGHT / scale) / 2;
  const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max);

  for (let y = 0; y < TILE_HEIGHT; y += 1) {
    const sourceY = clamp(offsetY + (y + 0.5) / scale - 0.5, source.height - 1);
    const y0 = Math.floor(sourceY);
    const y1 = Math.min(y0 + 1, source.height - 1);
    const mixY = sourceY - y0;
    for (let x = 0; x < TILE_WIDTH; x += 1) {
      const sourceX = clamp(offsetX + (x + 0.5) / scale - 0.5, source.width - 1);
      const x0 = Math.floor(sourceX);
      const x1 = Math.min(x0 + 1, source.width - 1);
      const mixX = sourceX - x0;
      const target = ((top + y) * canvas.width + left + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const at = (px: number, py: number) => source.data[(py * source.width + px) * 4 + channel]!;
        const upper = at(x0, y0) * (1 - mixX) + at(x1, y0) * mixX;
        const lower = at(x0, y1) * (1 - mixX) + at(x1, y1) * mixX;
        canvas.data[target + channel] = Math.round(upper * (1 - mixY) + lower * mixY);
      }
    }
  }
}

/**
 * Builds one JPEG showing blurred previews of up to nine stories in a grid.
 * Returns undefined when no story carries a usable embedded thumbnail.
 */
export function buildStoryPreview(stories: Api.TypeStoryItem[]): Buffer | undefined {
  const thumbnails: Pixels[] = [];
  for (const story of stories) {
    if (thumbnails.length === MAX_TILES) break;
    const thumbnail = decodeThumbnail(story);
    if (thumbnail) thumbnails.push(thumbnail);
  }
  if (thumbnails.length === 0) return undefined;

  const columns = thumbnails.length === 4 ? 2 : Math.min(thumbnails.length, 3);
  const rows = Math.ceil(thumbnails.length / columns);
  const width = columns * TILE_WIDTH + (columns - 1) * GAP;
  const height = rows * TILE_HEIGHT + (rows - 1) * GAP;
  const canvas: Pixels = {
    width,
    height,
    data: new Uint8Array(width * height * 4).fill(BACKGROUND),
  };

  thumbnails.forEach((thumbnail, index) => {
    const left = (index % columns) * (TILE_WIDTH + GAP);
    const top = Math.floor(index / columns) * (TILE_HEIGHT + GAP);
    drawTile(canvas, thumbnail, left, top);
  });
  return jpeg.encode(canvas, JPEG_QUALITY).data;
}
