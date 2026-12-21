import * as jpeg from 'jpeg-js';
import { buildStoryPreview } from '../src/services/story-preview';

// Real stripped thumbnails: a 23x40 red image and a 40x23 blue one.
const RED = Buffer.from('ASgXr0UUViekFFFFABRRRQAUUUUAFFFFABRRRQB/', 'base64');
const BLUE = Buffer.from('ARcooUUUV6RAUUUUAFFFFABRRRQAUUUUAFFFFAE=', 'base64');

let nextId = 1;
const stripped = (bytes: Buffer) => [
  { className: 'PhotoSize', type: 'x', w: 720, h: 1280, size: 1000 },
  { className: 'PhotoStrippedSize', type: 'i', bytes },
];
const photo = (bytes: Buffer) => ({ id: nextId++, media: { photo: { sizes: stripped(bytes) } } }) as any;
const video = (bytes: Buffer) => ({ id: nextId++, media: { document: { thumbs: stripped(bytes) } } }) as any;

function decode(image: Buffer | undefined) {
  const { width, height, data } = jpeg.decode(image!);
  const pixel = (x: number, y: number) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];
  return { width, height, pixel };
}

function expectRed([r, g, b]: number[]) {
  expect(r).toBeGreaterThan(180);
  expect(Math.max(g!, b!)).toBeLessThan(80);
}

function expectBlue([r, g, b]: number[]) {
  expect(b).toBeGreaterThan(180);
  expect(Math.max(r!, g!)).toBeLessThan(80);
}

describe('buildStoryPreview', () => {
  test('returns nothing when no story has an embedded thumbnail', () => {
    expect(buildStoryPreview([])).toBeUndefined();
    expect(buildStoryPreview([
      { id: 1 },
      { id: 2, media: { className: 'MessageMediaUnsupported' } },
      { id: 3, media: { photo: { className: 'PhotoEmpty' } } },
      { id: 4, media: { document: { mimeType: 'video/mp4' } } },
    ] as any)).toBeUndefined();
  });

  test('places photo and video thumbnails side by side, filling each tile', () => {
    const { width, height, pixel } = decode(buildStoryPreview([photo(RED), video(BLUE)]));
    expect([width, height]).toEqual([244, 213]);
    expectRed(pixel(60, 10));
    expectRed(pixel(60, 200));
    expectBlue(pixel(184, 10));
    expectBlue(pixel(184, 200));
  });

  test('skips a corrupt thumbnail and keeps the rest', () => {
    const corrupt = photo(Buffer.from([9, 9, 9, 9]));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { width, pixel } = decode(buildStoryPreview([corrupt, photo(RED)]));
    warn.mockRestore();
    expect(width).toBe(120);
    expectRed(pixel(60, 100));
  });

  test.each([
    [1, 120, 213],
    [4, 244, 430],
    [5, 368, 430],
    [9, 368, 647],
    [30, 368, 647],
  ])('lays out %i stories as %ix%i', (count, width, height) => {
    const result = decode(buildStoryPreview(Array.from({ length: count }, () => photo(RED))));
    expect([result.width, result.height]).toEqual([width, height]);
  });
});
