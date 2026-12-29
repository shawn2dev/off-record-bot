import { Buffer } from 'node:buffer';
import { readFileSync, writeFileSync } from 'node:fs';

const fonts = [
  ['Noto Sans KR', 'NotoSansKR'],
  ['Noto Sans Math', 'NotoSansMath'],
  ['Noto Sans Symbols', 'NotoSansSymbols'],
  ['Noto Sans Symbols 2', 'NotoSansSymbols2'],
  ['Noto Emoji', 'NotoEmoji'],
  ['Noto Sans', 'NotoSans'],
  ['Noto Serif Tibetan', 'NotoSerifTibetan'],
  ['Noto Sans Egyptian Hieroglyphs', 'NotoSansEgyptianHieroglyphs'],
  ['Noto Sans Sinhala', 'NotoSansSinhala'],
  ['Noto Sans Arabic', 'NotoSansArabic'],
  ['Noto Sans Canadian Aboriginal', 'NotoSansCanadianAboriginal'],
  ['Noto Sans Vai', 'NotoSansVai'],
];
const widths = new Map();
for (const [, file] of fonts) {
  const font = readFileSync(
    new URL(`../assets/profile/${file}.ttf`, import.meta.url),
  );
  const tables = new Map();
  for (let index = 0; index < font.readUInt16BE(4); index++) {
    const offset = 12 + index * 16;
    tables.set(
      font.toString('ascii', offset, offset + 4),
      font.readUInt32BE(offset + 8),
    );
  }
  for (const tag of ['head', 'hhea', 'hmtx', 'cmap'])
    if (!tables.has(tag)) throw new Error(`${file}: missing ${tag}`);
  const units = font.readUInt16BE(tables.get('head') + 18);
  const metrics = font.readUInt16BE(tables.get('hhea') + 34);
  if (!units || !metrics) throw new Error(`${file}: invalid font metrics`);
  const cmap = tables.get('cmap');
  const subtables = [];
  for (let index = 0; index < font.readUInt16BE(cmap + 2); index++) {
    const record = cmap + 4 + index * 8;
    const platform = font.readUInt16BE(record);
    const encoding = font.readUInt16BE(record + 2);
    if (platform !== 0 && !(platform === 3 && [1, 10].includes(encoding)))
      continue;
    const offset = cmap + font.readUInt32BE(record + 4);
    const format = font.readUInt16BE(offset);
    if ([4, 12].includes(format)) subtables.push({ offset, format });
  }
  subtables.sort((a, b) => b.format - a.format);
  if (!subtables.length) throw new Error(`${file}: missing Unicode cmap`);
  const { offset, format } = subtables[0];
  const add = (code, glyph) => {
    if (!glyph || widths.has(code)) return;
    const advance = font.readUInt16BE(
      tables.get('hmtx') + Math.min(glyph, metrics - 1) * 4,
    );
    widths.set(code, Math.round((advance / units) * 1000000));
  };
  if (format === 12) {
    for (let index = 0; index < font.readUInt32BE(offset + 12); index++) {
      const group = offset + 16 + index * 12;
      const start = font.readUInt32BE(group);
      const end = font.readUInt32BE(group + 4);
      const firstGlyph = font.readUInt32BE(group + 8);
      for (let code = start; code <= end; code++)
        add(code, firstGlyph + code - start);
    }
  } else {
    const count = font.readUInt16BE(offset + 6) / 2;
    const ends = offset + 14;
    const starts = ends + count * 2 + 2;
    const deltas = starts + count * 2;
    const ranges = deltas + count * 2;
    for (let index = 0; index < count; index++) {
      const delta = font.readInt16BE(deltas + index * 2);
      const range = font.readUInt16BE(ranges + index * 2);
      const start = font.readUInt16BE(starts + index * 2);
      const end = font.readUInt16BE(ends + index * 2);
      for (let code = start; code <= end; code++) {
        const glyph = range
          ? font.readUInt16BE(ranges + index * 2 + range + (code - start) * 2)
          : code;
        add(code, range && !glyph ? 0 : (glyph + delta) & 0xffff);
      }
    }
  }
}
const ranges = [];
for (const [code, advance] of [...widths].sort((a, b) => a[0] - b[0])) {
  if (advance === 1000000) continue;
  const previous = ranges.at(-1);
  if (previous && previous[1] + 1 === code && previous[2] === advance)
    previous[1] = code;
  else ranges.push([code, code, advance]);
}
const metrics = { families: fonts.map(([family]) => family), ranges };
const json = JSON.stringify(metrics) + '\n';
writeFileSync(
  new URL('../assets/profile/text-widths.json', import.meta.url),
  json,
);
console.log(
  JSON.stringify({ glyphs: widths.size, bytes: Buffer.byteLength(json) }),
);
