import { readFileSync } from 'node:fs';
import { XP_KO } from './xp-locale-ko.js';
import { roundedGamePayout } from './xp-games.js';
import { XpError } from './xp-errors.js';

const copy = XP_KO.rps;
const ink = '#17171d';
const paper = '#fffbed';
const pink = '#ff728c';
const cyan = '#71e2dd';
const yellow = '#ffe74b';
const art = Array.from({ length: 9 }, (_, index) =>
  readFileSync(
    new URL(`../assets/rps/${index + 1}.png`, import.meta.url),
  ).toString('base64'),
);
const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
      })[character],
  );
const xp = (value) => XP_KO.xpValue(value);
const text = (
  x,
  y,
  value,
  size,
  { fill = ink, outline = null, anchor = 'start', rotate = 0 } = {},
) =>
  `<text x="${x}" y="${y}" fill="${fill}" font-size="${size}" font-weight="900" text-anchor="${anchor}"${rotate ? ` transform="rotate(${rotate} ${x} ${y})"` : ''}${outline ? ` stroke="${outline}" stroke-width="7" paint-order="stroke fill" stroke-linejoin="round"` : ''}>${escape(value)}</text>`;
const image = (data, x, y, width, height, extra = '') =>
  `<image x="${x}" y="${y}" width="${width}" height="${height}" xlink:href="data:image/png;base64,${data}" ${extra}/>`;
const fit = (value, width = 400, maximum = 53) =>
  Math.min(maximum, Math.floor(width / (value.length * 0.62)));

function burst(cx, cy, rx, ry, points = 18) {
  return Array.from({ length: points * 2 }, (_, index) => {
    const angle = -Math.PI / 2 + (index * Math.PI) / points;
    const radius = index % 2 ? 0.79 : 1 + Math.sin(index * 2.3) * 0.06;
    return `${(cx + Math.cos(angle) * rx * radius).toFixed(1)},${(cy + Math.sin(angle) * ry * radius).toFixed(1)}`;
  }).join(' ');
}

const hands = {
  rock: {
    path: 'M30 35 C17 33 8 45 7 61 Q2 76 9 95 Q13 109 29 104 Q32 118 48 112 Q62 126 78 113 Q97 119 104 102 L111 73 C115 47 103 32 86 35 Q74 23 60 31 Q46 20 33 32Z',
    lines: 'M29 73 Q27 93 29 104 M48 73 Q47 99 48 112 M74 72 Q72 102 78 113',
  },
  scissors: {
    path: 'M36 121 30 99 Q24 84 28 67 L20 20 Q17 7 28 4 Q39 1 43 15 L56 57 70 13 Q74 0 84 3 Q94 6 91 19 L77 65 Q89 62 94 73 L95 87 Q96 99 86 109 L80 122Z',
    lines: '',
  },
  paper: {
    path: 'M32 116 18 86 3 65 Q-2 53 8 50 Q14 48 20 57 L31 68 23 24 Q22 12 32 12 Q40 12 42 24 L48 57 46 13 Q46 2 56 2 Q66 2 66 14 L67 56 73 19 Q76 8 85 12 Q93 14 90 27 L86 64 95 39 Q99 29 107 34 Q115 37 110 48 L95 101 Q92 115 80 119Z',
    lines: 'M38 73 Q53 79 50 101 M56 77 Q71 81 85 72',
  },
};

function handSticker(kind) {
  const hand = hands[kind];
  if (!hand) throw new XpError('INVALID_CHOICE');
  let drawing = '';
  if (kind === 'rock') {
    drawing += `<defs><clipPath id="fist-face"><path d="${hand.path}"/></clipPath></defs>`;
    drawing += `<path d="M85 50 Q106 51 115 75 L118 91 Q117 111 99 119 Q77 130 45 122 Q34 119 39 108 L54 91Z" fill="#ff9f87" stroke="${ink}" stroke-width="5"/>`;
    drawing += `<path d="${hand.path}" fill="#ffd7c3"/><path d="M0 91 Q13 105 29 96 Q41 108 50 99 Q65 111 78 100 Q96 106 113 85 L125 135 H0Z" fill="#ff9f87" clip-path="url(#fist-face)"/>`;
    drawing += `<path d="${hand.path}" fill="none" stroke="${ink}" stroke-width="5" stroke-linejoin="round"/>`;
  } else {
    drawing += `<path d="${hand.path}" fill="#ffd7c3" stroke="${ink}" stroke-width="5" stroke-linejoin="round"/>`;
    if (kind === 'scissors') {
      drawing += `<path d="M66 70 Q67 62 74 63 Q83 64 84 73 L80 88 Q77 94 70 91 Q65 89 66 82Z" fill="#ffd7c3" stroke="${ink}" stroke-width="3.5"/>`;
      drawing += `<path d="M82 77 Q84 71 90 75 Q96 79 92 88 L88 97 Q85 102 80 98 Q77 95 79 89Z" fill="#ffd7c3" stroke="${ink}" stroke-width="3.5"/>`;
      drawing += `<path d="M31 83 Q32 75 40 76 L65 87 Q72 91 68 98 Q64 104 57 100 L42 93" fill="#ffd7c3" stroke="${ink}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    drawing += `<path d="M32 112 H87 L83 129 H36Z" fill="${pink}" stroke="${ink}" stroke-width="4"/>`;
  }
  if (hand.lines)
    drawing += `<path d="${hand.lines}" fill="none" stroke="${ink}" stroke-width="4" stroke-linecap="round"/>`;
  return `<g data-hand="${kind}" transform="translate(284 243) scale(1.6) rotate(9 70 78)"><polygon points="${burst(69, 76, 80, 90, 11)}" fill="#fff" stroke="${ink}" stroke-width="5"/><g transform="translate(8 4)">${drawing}</g>${text(69, 159, copy.hands[kind], 28, { anchor: 'middle', outline: '#fff' })}</g>`;
}

function weather(win) {
  const winner = win ? [18, 510] : [718, 1182];
  const loser = win ? [718, 1182] : [18, 510];
  const colors = [pink, cyan, yellow, paper];
  let svg = '<g data-weather="static">';
  for (let item = 0; item < 19; item++) {
    const x = winner[0] + 8 + ((item * 97) % (winner[1] - winner[0] - 25));
    const y = 116 + Math.floor((item * 432) / 19);
    svg += `<polygon points="${x},${y} ${x + 9},${y - 2} ${x + 14},${y + 13} ${x + 4},${y + 16}" fill="${colors[item % colors.length]}" stroke="${ink}"/>`;
  }
  for (let item = 0; item < 35; item++) {
    const x = loser[0] + 12 + ((item * 79) % (loser[1] - loser[0] - 24));
    const y = 116 + ((item * 43) % 427);
    svg += `<path d="M${x} ${y} l-6 22" fill="none" stroke="#496490" stroke-opacity=".51" stroke-width="2"/>`;
  }
  return `${svg}</g>`;
}

export function rpsPose(match, stage = 'result') {
  if (stage === 'chant') return 5;
  if (stage === 'hand')
    return { rock: 1, scissors: 2, paper: 3 }[match.opponentHand];
  if (match.state === 'completed' && match.result.type !== 'draw')
    return match.result.type === 'win' ? 8 : 9;
  return match.drawCount
    ? match.drawCount === 1
      ? 4
      : match.drawCount === 2
        ? 6
        : 7
    : 5;
}

export function rpsSvg(match, { avatar = null, stage = 'result' } = {}) {
  const pose = rpsPose(match, stage);
  if (!pose) throw new XpError('INVALID_CHOICE');
  const showingHand = stage === 'hand';
  const complete = match.state === 'completed';
  const outcome = complete ? match.result.type : match.state;
  const win = complete && outcome === 'win';
  const loss = complete && outcome === 'lose';
  const resultHeading = win || loss;
  const challengerX = showingHand ? 170 : 290;
  const round = copy.round(match.roundIndex);
  const heading = showingHand
    ? copy.versus(copy.hands[match.hand], copy.hands[match.opponentHand])
    : complete && outcome === 'draw'
      ? copy.states.drawEnd
      : copy.states[outcome];
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="720" height="420" viewBox="0 0 1200 700"><title>${escape(stage === 'chant' ? copy.states.revealing : copy.title)}</title><defs><pattern id="dots" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="4" cy="4" r="2" fill="${ink}" opacity=".16"/></pattern><clipPath id="avatar"><circle cx="170" cy="325" r="128"/></clipPath></defs><rect width="1200" height="700" fill="${paper}"/><path d="M0 0 H716 L478 700 H0 Z" fill="${cyan}"/><path d="M1050 0 H1200 V700 H616 Z" fill="${yellow}"/><path d="M0 0 H716 L478 700 H0 Z" fill="url(#dots)"/><path d="M1004 0 H1200 V580 H774 Z" fill="url(#dots)"/><path d="M695 -20 604 152 641 196 535 432 576 466 476 720" fill="none" stroke="${ink}" stroke-width="8"/><g font-family="Noto Sans KR">`;
  svg += text(48, 96, copy.title, 64, { fill: pink, outline: ink, rotate: -4 });
  svg += `<g transform="rotate(6 1031 56)"><path d="M928 28 H1152 V78 H928 Z" fill="${ink}"/><path d="M919 19 H1143 V69 H919 Z" fill="${paper}" stroke="${ink}" stroke-width="4"/>${text(1031, 53, round, fit(round, 190, 25), { anchor: 'middle' })}</g>`;
  svg += `<g data-challenger-x="${challengerX}" transform="translate(${challengerX - 170} 0)"><polygon points="${burst(170, 335, 165, 200, 15)}" fill="${yellow}" stroke="${ink}" stroke-width="6"/><circle cx="180" cy="335" r="139" fill="${ink}"/><circle cx="170" cy="325" r="139" fill="${paper}" stroke="${ink}" stroke-width="7"/>`;
  svg += avatar
    ? image(
        avatar.toString('base64'),
        42,
        197,
        256,
        256,
        'clip-path="url(#avatar)"',
      )
    : `<g clip-path="url(#avatar)"><circle cx="170" cy="325" r="128" fill="${cyan}"/><circle cx="170" cy="290" r="51" fill="${ink}"/><path d="M70 453 Q70 347 170 347 Q270 347 270 453" fill="${ink}"/></g>`;
  svg += `<g transform="rotate(-4 170 516)"><path d="M39 490 H303 L292 542 H29Z" fill="${ink}"/>${text(168, 528, copy.player, 32, { fill: paper, anchor: 'middle' })}</g></g>`;
  if (showingHand) svg += handSticker(match.hand);
  svg += text(
    challengerX,
    573,
    match.hand ? copy.selection(copy.hands[match.hand]) : copy.choose,
    26,
    { anchor: 'middle' },
  );
  const sprite = image(art[pose - 1], 737, 132, 416, 416);
  svg +=
    pose === 4 || pose === 7
      ? `<g transform="translate(1890 0) scale(-1 1)">${sprite}</g>`
      : sprite;
  svg += text(594, 345, 'VS', 86, {
    fill: pink,
    outline: ink,
    anchor: 'middle',
    rotate: -5,
  });
  if (stage !== 'chant')
    svg += text(
      resultHeading ? 480 : 677,
      resultHeading ? 128 : 169,
      heading,
      win ? 44 : loss ? 64 : 58,
      {
        fill: win ? yellow : loss || outcome === 'draw' ? pink : paper,
        outline: ink,
        anchor: 'middle',
        rotate: -6,
      },
    );
  if (match.state === 'draw') {
    svg += text(655, 503, copy.double, 58, {
      anchor: 'middle',
      fill: yellow,
      outline: ink,
      rotate: -5,
    });
    svg += text(655, 549, copy.eitherStop, 28, {
      anchor: 'middle',
      fill: paper,
      outline: ink,
      rotate: -5,
    });
  }
  if (win || loss) {
    const winnerX = win ? challengerX : 949;
    svg += `<path d="m${winnerX - 50} 188 -13 -50 39 22 22 -41 22 41 39 -22 -12 50Z" fill="${yellow}" stroke="${ink}" stroke-width="6" stroke-linejoin="round"/>`;
    svg += weather(win);
  }
  const left = xp(complete ? match.result.payoutXp : match.stakeXp);
  const right = complete
    ? `${match.result.netXp > 0 ? '+' : ''}${xp(match.result.netXp)}`
    : xp(roundedGamePayout(match.stakeXp, match.winMultiplierMilli) / 1000);
  svg += `<path d="M0 594 1200 580 V700 H0Z" fill="${ink}" stroke="${ink}" stroke-width="8"/><path d="M0 594 488 588 449 700 H0Z" fill="${yellow}"/>`;
  svg += text(48, 620, complete ? copy.payout : copy.stake, 22);
  svg += text(45, 677, left, fit(left));
  svg += text(1138, 616, complete ? copy.net : copy.possible, 22, {
    fill: paper,
    anchor: 'end',
  });
  svg += text(1140, 674, right, fit(right), {
    fill: win ? cyan : loss ? pink : paper,
    anchor: 'end',
  });
  svg += text(641, 624, copy.multiplier(match.winMultiplierMilli / 1000), 28, {
    fill: yellow,
    anchor: 'middle',
  });
  svg += text(641, 660, `${copy.fee} ${xp(match.feeXp)}`, 20, {
    fill: paper,
    anchor: 'middle',
  });
  if (stage === 'chant') {
    svg += `<polygon points="${burst(600, 337, 552, 236, 19)}" fill="${ink}" transform="translate(9 12)"/><polygon points="${burst(600, 337, 552, 236, 19)}" fill="#ffffff" stroke="${ink}" stroke-width="10" stroke-linejoin="miter"/>`;
    svg += text(375, 307, copy.shouts[0], 115, {
      anchor: 'middle',
      rotate: -7,
    });
    svg += text(828, 307, copy.shouts[1], 115, { anchor: 'middle', rotate: 7 });
    svg += text(600, 473, copy.shouts[2], 173, {
      anchor: 'middle',
      rotate: -4,
    });
  }
  return `${svg}</g><rect x="4" y="4" width="1192" height="692" fill="none" stroke="${ink}" stroke-width="8"/></svg>`;
}
