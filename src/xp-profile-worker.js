import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { accessSync, constants } from 'node:fs';
import { renderAsync } from '@resvg/resvg-js';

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
].map((name) =>
  fileURLToPath(new URL(`../assets/profile/${name}`, import.meta.url)),
);
for (const font of fonts) accessSync(font, constants.R_OK);

let pending = Promise.resolve();
async function render({ id, svg }) {
  try {
    const image = await renderAsync(svg, {
      font: {
        fontFiles: fonts,
        loadSystemFonts: false,
        defaultFontFamily: 'Noto Sans KR',
      },
    });
    const bytes = Uint8Array.from(image.asPng());
    process.send({ id, bytes });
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
