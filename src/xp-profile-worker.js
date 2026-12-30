import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { accessSync, constants } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';

const fonts = [
  'NotoSansKR.ttf',
  'NotoEmoji.ttf',
  'NotoSansMath.ttf',
  'NotoSansSymbols.ttf',
  'NotoSansSymbols2.ttf',
  'JetBrainsMono.ttf',
  'NotoSans.ttf',
  'NotoSerifTibetan.ttf',
  'NotoSansEgyptianHieroglyphs.ttf',
  'NotoSansSinhala.ttf',
  'NotoSansArabic.ttf',
  'NotoSansCanadianAboriginal.ttf',
  'NotoSansVai.ttf',
  'Cinzel.ttf',
].map((name) =>
  fileURLToPath(new URL(`../assets/profile/${name}`, import.meta.url)),
);
for (const font of fonts) accessSync(font, constants.R_OK);

let pending = Promise.resolve();
async function render({
  id,
  svg,
  frames = [svg],
  format = 'png',
  delays = [],
  includeStill = false,
}) {
  try {
    const options = {
      font: {
        fontFiles: format === 'webp' ? [fonts[0]] : fonts,
        loadSystemFonts: false,
        defaultFontFamily: 'Noto Sans KR',
      },
    };
    let bytes, still;
    if (format === 'webp') {
      const { default: sharp } = await import('sharp');
      sharp.cache(false);
      sharp.concurrency(1);
      let pixels, width, height;
      for (let index = 0; index < frames.length; index++) {
        const image = new Resvg(frames[index], options).render();
        if (!pixels) {
          width = image.width;
          height = image.height;
          pixels = Buffer.alloc(width * height * 4 * frames.length);
        }
        pixels.set(image.pixels, index * width * height * 4);
      }
      bytes = await sharp(pixels, {
        raw: {
          width,
          height: height * frames.length,
          channels: 4,
          pageHeight: height,
        },
        limitInputPixels: 8 * 1024 * 1024,
      })
        .webp({
          quality: 40,
          effort: 0,
          loop: 1,
          ...(frames.length > 1
            ? { delay: delays, mixed: true, minSize: true }
            : {}),
        })
        .toBuffer();
      if (includeStill)
        still = await sharp(
          pixels.subarray((frames.length - 1) * width * height * 4),
          {
            raw: { width, height, channels: 4 },
            limitInputPixels: 8 * 1024 * 1024,
          },
        )
          .webp({ quality: 40, effort: 0 })
          .toBuffer();
    } else {
      bytes = new Resvg(svg, options).render().asPng();
    }
    process.send({
      id,
      bytes: Uint8Array.from(bytes),
      ...(includeStill ? { still: Uint8Array.from(still) } : {}),
    });
  } catch (error) {
    process.send({
      id,
      error: { message: error.message, stack: error.stack },
    });
  }
}
process.on('message', (message) => {
  pending = pending.then(() => render(message));
});
