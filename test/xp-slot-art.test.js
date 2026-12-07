import { Buffer } from 'node:buffer';
import { expect } from 'chai';
import { describe, it } from 'mocha';
import { PNG } from 'pngjs';
import { GifReader } from 'omggif';
import artwork from '../src/xp-slot-art.js';
import { slotAnimationImage, slotImage } from '../src/xp-slot-image.js';

const symbols = ['cherry', 'lemon', 'seven'];

describe('Original slot artwork and unchanged image contracts', () => {
  it('provides three distinct, transparent, antialiased 72px illustrations', () => {
    expect(Object.keys(artwork)).to.deep.equal(symbols);
    expect(new Set(Object.values(artwork)).size).to.equal(3);
    for (const encoded of Object.values(artwork)) {
      const image = PNG.sync.read(Buffer.from(encoded, 'base64'));
      expect([image.width, image.height]).to.deep.equal([72, 72]);
      const alpha = Array.from(
        { length: image.width * image.height },
        (_, index) => image.data[index * 4 + 3],
      );
      expect(alpha.filter((value) => value === 255).length).to.be.greaterThan(
        1000,
      );
      expect(alpha.some((value) => value > 0 && value < 255)).to.equal(true);
      for (let coordinate = 0; coordinate < 72; coordinate += 1) {
        for (const [x, y] of [
          [coordinate, 0],
          [coordinate, 71],
          [0, coordinate],
          [71, coordinate],
        ])
          expect(image.data[(y * image.width + x) * 4 + 3]).to.equal(0);
      }
    }
  });

  it('regenerates identical original artwork without downloaded assets or randomness', async () => {
    const regenerated = await import('../src/xp-slot-art.js?determinism');
    expect(regenerated.default).to.deep.equal(artwork);
  });

  for (const first of symbols) {
    for (const second of symbols) {
      for (const third of symbols) {
        const reels = [first, second, third];
        it(`preserves the timeline, canvas and 64KiB upload limit for ${reels.join('/')}`, () => {
          const won = new Set(reels).size < 3;
          const png = slotImage(reels, { won });
          const settled = PNG.sync.read(png);
          const frames = Array.from({ length: 4 }, (_, frame) => ({
            reels: reels.map((id, cell) =>
              frame >= cell + 2 ? id : symbols[(frame + cell) % symbols.length],
            ),
            spinning: true,
            won,
            moving: reels.map((_, cell) => frame < cell + 2),
          }));
          const animated = slotAnimationImage([...frames, { reels, won }]);
          const gif = new GifReader(animated);
          expect([
            settled.width,
            settled.height,
            gif.width,
            gif.height,
          ]).to.deep.equal([224, 80, 224, 80]);
          expect(png.length).to.be.lessThan(65536);
          expect(animated.length).to.be.lessThan(65536);
          expect(gif.loopCount()).to.equal(null);
          expect(gif.numFrames()).to.equal(13);
          expect(
            Array.from(
              { length: gif.numFrames() },
              (_, frame) => gif.frameInfo(frame).delay,
            ),
          ).to.deep.equal([45, 15, 15, 45, 15, 15, 45, 15, 15, 45, 15, 15, 0]);
        });
      }
    }
  }
});
