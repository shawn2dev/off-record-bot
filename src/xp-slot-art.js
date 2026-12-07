import { PNG } from 'pngjs';

const size = 72;
const samples = [1 / 6, 1 / 2, 5 / 6];

function ellipse(cx, cy, rx, ry, color, angle = 0) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    color,
    contains(x, y) {
      const dx = x - cx;
      const dy = y - cy;
      return (
        ((dx * cos + dy * sin) / rx) ** 2 + ((dy * cos - dx * sin) / ry) ** 2 <=
        1
      );
    },
  };
}

function polygon(points, color) {
  return {
    color,
    contains(x, y) {
      let inside = false;
      for (
        let current = 0, previous = points.length - 1;
        current < points.length;
        previous = current++
      ) {
        const [ax, ay] = points[current];
        const [bx, by] = points[previous];
        if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax)
          inside = !inside;
      }
      return inside;
    },
  };
}

function render(shapes) {
  const image = new PNG({ width: size, height: size });
  const layers = shapes.map(({ color, contains }) => ({
    contains,
    channels: [color >> 16, (color >> 8) & 255, color & 255],
  }));
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const channels = [0, 0, 0];
      let covered = 0;
      for (const dy of samples) {
        for (const dx of samples) {
          const layer = layers.findLast(({ contains }) =>
            contains(x + dx, y + dy),
          );
          if (!layer) continue;
          covered += 1;
          for (let channel = 0; channel < 3; channel += 1)
            channels[channel] += layer.channels[channel];
        }
      }
      const offset = (y * size + x) * 4;
      if (covered) {
        for (let channel = 0; channel < 3; channel += 1)
          image.data[offset + channel] = Math.round(
            channels[channel] / covered,
          );
        image.data[offset + 3] = Math.round(
          (covered * 255) / samples.length ** 2,
        );
      }
    }
  }
  return PNG.sync.write(image).toString('base64');
}

// Original geometric illustrations, generated once and shared by every slot view.
export default {
  cherry: render([
    ellipse(44, 13, 14, 5, 0x36b98a, -0.3),
    polygon(
      [
        [32, 15],
        [55, 9],
        [42, 14],
      ],
      0x19664f,
    ),
    polygon(
      [
        [20, 40],
        [24, 40],
        [37, 13],
        [37, 8],
        [33, 8],
        [32, 14],
      ],
      0x19664f,
    ),
    polygon(
      [
        [47, 42],
        [51, 41],
        [39, 13],
        [35, 10],
        [34, 14],
        [36, 18],
      ],
      0x19664f,
    ),
    ellipse(22, 50, 16, 17, 0x852b4b),
    ellipse(22, 48, 14, 15, 0xdc3d65),
    ellipse(19, 44, 10, 11, 0xf45c7f),
    ellipse(16, 41, 2.5, 4.5, 0xffc7cf, 0.4),
    ellipse(48, 51, 16, 17, 0x852b4b),
    ellipse(47, 49, 14, 15, 0xdc3d65),
    ellipse(44, 45, 9, 10, 0xf45c7f),
    ellipse(42, 42, 2.5, 4, 0xffc7cf, 0.4),
  ]),
  lemon: render([
    polygon(
      [
        [56, 27],
        [60, 26],
        [57, 16],
        [54, 14],
        [53, 17],
      ],
      0x19664f,
    ),
    ellipse(43, 15, 14, 6, 0x36b98a, 0.3),
    polygon(
      [
        [31, 11],
        [55, 17],
        [54, 18],
      ],
      0x19664f,
    ),
    ellipse(12, 53, 5, 6, 0xba790d, -0.55),
    ellipse(60, 26, 5, 6, 0xba790d, -0.55),
    ellipse(36, 40, 28, 19, 0xba790d, -0.55),
    ellipse(36, 39, 25.5, 17, 0xf9c941, -0.55),
    ellipse(33, 35, 21, 12, 0xfce56a, -0.55),
    ellipse(25, 31, 8, 2.5, 0xfff4b8, -0.55),
    ellipse(42, 47, 1.2, 1.2, 0xdca126),
    ellipse(48, 42, 1.2, 1.2, 0xdca126),
    ellipse(39, 53, 1.2, 1.2, 0xdca126),
  ]),
  seven: render([
    polygon(
      [
        [14, 5],
        [58, 5],
        [67, 14],
        [67, 58],
        [58, 67],
        [14, 67],
        [5, 58],
        [5, 14],
      ],
      0x303051,
    ),
    polygon(
      [
        [15, 8],
        [57, 8],
        [64, 15],
        [64, 57],
        [57, 64],
        [15, 64],
        [8, 57],
        [8, 15],
      ],
      0x6265cc,
    ),
    polygon(
      [
        [15, 8],
        [57, 8],
        [64, 15],
        [64, 28],
        [8, 28],
        [8, 15],
      ],
      0x7d84ea,
    ),
    polygon(
      [
        [8, 54],
        [15, 62],
        [57, 62],
        [64, 54],
        [64, 58],
        [58, 64],
        [14, 64],
        [8, 58],
      ],
      0x45438f,
    ),
    polygon(
      [
        [21, 19],
        [56, 19],
        [56, 29],
        [40, 58],
        [27, 58],
        [43, 31],
        [21, 31],
      ],
      0x303051,
    ),
    polygon(
      [
        [18, 16],
        [53, 16],
        [53, 26],
        [37, 55],
        [24, 55],
        [40, 28],
        [18, 28],
      ],
      0xf0c570,
    ),
    polygon(
      [
        [21, 19],
        [50, 19],
        [50, 25],
        [35, 52],
        [29, 52],
        [45, 25],
        [21, 25],
      ],
      0xfff8de,
    ),
  ]),
};
