import { randomInt } from 'node:crypto';
import { XpError } from './xp-errors.js';
import { XP_KO } from './xp-locale-ko.js';
import { roundXpMilli } from './xp.js';

export const XP_GAMES = Object.freeze([
  'slots',
  'wheel',
  'oddEven',
  'dice',
  'rps',
]);

export const RPS_FEE_PERCENT = 6;
export const RPS_HANDS = Object.freeze(['rock', 'scissors', 'paper']);

export function drawRps(hand, rng = randomInt) {
  const index = RPS_HANDS.indexOf(hand);
  if (index < 0) throw new XpError('INVALID_CHOICE');
  const outcome = ['win', 'lose', 'draw'][randomIndex(3, rng)];
  return {
    outcome,
    opponentHand:
      RPS_HANDS[
        (index + (outcome === 'win' ? 1 : outcome === 'lose' ? 2 : 0)) % 3
      ],
  };
}
export const CASINO_BAN_ROLE_ID = '1580968574577803284';
export const XP_PVP_GAMES = Object.freeze(['oddEven', 'dice']);
export const GAME_ANIMATION_FRAME_COUNT = 4;
export const SLOT_ANIMATION_FRAME_COUNT = 3;
export const GAME_ANIMATION_INTERVAL_MS = 750;
export const GAME_EXECUTION_TIMEOUT_MS = 10000;
export const SLOT_SYMBOLS = Object.freeze([
  Object.freeze({
    id: 'cherry',
    emoji: '🍒',
    weight: 6000,
    pairMultiplierMilli: 500,
    multiplierMilli: 1600,
  }),
  Object.freeze({
    id: 'lemon',
    emoji: '🍋',
    weight: 3536,
    pairMultiplierMilli: 960,
    multiplierMilli: 2100,
  }),
  Object.freeze({
    id: 'seven',
    emoji: '7️⃣',
    weight: 464,
    pairMultiplierMilli: 7760,
    multiplierMilli: 50000,
  }),
]);
const wheelEmojis = { blank: '💀', one: '⭐', two: '🔥', eight: '💎' };

function randomIndex(size, rng) {
  const index = rng(size);
  if (!Number.isSafeInteger(index) || index < 0 || index >= size)
    throw new XpError('INVALID_RANDOM');
  return index;
}

export function wheelAnimationFrames(items, rng = randomInt, previousFirst) {
  const ids = items.map(({ id }) => id);
  if (ids.length < 2)
    throw new Error('At least two settled wheel items are required.');
  let previous = previousFirst;
  return Array.from({ length: GAME_ANIMATION_FRAME_COUNT }, () => {
    const candidates = ids.filter((id) => id !== previous);
    previous = candidates[randomIndex(candidates.length, rng)];
    return previous;
  });
}

export function validateWheelAnimationFrames(frames, items) {
  const ids = new Set(items.map(({ id }) => id));
  if (
    !Array.isArray(frames) ||
    ![GAME_ANIMATION_FRAME_COUNT, 6].includes(frames.length) ||
    frames.some(
      (id, index) => !ids.has(id) || (index > 0 && id === frames[index - 1]),
    )
  )
    throw new Error('Invalid settled wheel animation.');
  return frames;
}

export function legacySlotReels(outcome, multiplierMilli, rng = randomInt) {
  const symbols = SLOT_SYMBOLS.map(({ id }) => id);
  const pick = (size) => randomIndex(size, rng);
  if (outcome === 'pair' || outcome === 'triple' || multiplierMilli > 0) {
    const matched = symbols[pick(symbols.length)];
    if (outcome !== 'pair') return [matched, matched, matched];
    const others = symbols.filter((id) => id !== matched);
    const other = others[pick(others.length)];
    const position = pick(3);
    return Array.from({ length: 3 }, (_, index) =>
      index === position ? other : matched,
    );
  }
  for (let index = symbols.length - 1; index > 0; index -= 1) {
    const target = pick(index + 1);
    [symbols[index], symbols[target]] = [symbols[target], symbols[index]];
  }
  return symbols;
}

export function validGameEmoji(value) {
  return (
    typeof value === 'string' &&
    value.length <= 64 &&
    (/^<a?:[A-Za-z0-9_]{2,32}:\d{17,20}>$/.test(value) ||
      ([...new Intl.Segmenter().segment(value)].length === 1 &&
        /^(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|[0-9#*]\uFE0F?\u20E3)/u.test(
          value,
        )))
  );
}

export function gameItems(game, config) {
  return config.outcomes.map((item) => ({
    ...item,
    name: item.name ?? XP_KO.gameOutcomes[item.id] ?? item.id,
    emoji:
      item.emoji ??
      (game === 'slots'
        ? SLOT_SYMBOLS.find(({ id }) => id === item.id)?.emoji
        : wheelEmojis[item.id]) ??
      '🎲',
  }));
}
const presets = {
  slots: [
    ['lose', 75, 0],
    ['pair', 20, 30],
    ['triple', 5, 80],
  ],
  wheel: [
    ['blank', 50, 0],
    ['one', 30, 10],
    ['two', 15, 20],
    ['eight', 5, 80],
  ],
  oddEven: [
    ['odd', 1, 20],
    ['even', 1, 20],
  ],
  dice: Array.from({ length: 6 }, (_, index) => [String(index + 1), 1, 60]),
};

export function basicOutcomes(game, targetRtp = 94) {
  if (!XP_GAMES.includes(game)) throw new XpError('INVALID_SETTINGS');
  return presets[game].map(([id, weight, coefficient]) => {
    const multiplierMilli = Math.round(targetRtp * coefficient);
    if (Math.abs(multiplierMilli - targetRtp * coefficient) > 1e-8)
      throw new XpError('UNREPRESENTABLE_RTP');
    return { id, weight, multiplierMilli };
  });
}

export function defaultGameSettings(game) {
  if (game === 'rps')
    return {
      enabled: false,
      mode: 'pve',
      minBetXp: 1,
      maxBetXp: 10000,
      winMultiplierMilli: 2000,
      allowedRoleIds: [],
      allowedChannelIds: [],
    };
  if (XP_PVP_GAMES.includes(game))
    return {
      enabled: true,
      mode: 'pvp',
      minBetXp: 1,
      maxBetXp: 1000,
      allowedRoleIds: [],
      allowedChannelIds: [],
      feePercent: game === 'oddEven' ? 15 : 5,
      waitSeconds: 300,
      ...(game === 'dice' ? { drawFeePercent: 5, decisionSeconds: 300 } : {}),
    };
  return {
    enabled: true,
    mode: game === 'slots' ? 'reels' : game === 'wheel' ? 'items' : 'basic',
    targetRtp: 94,
    minBetXp: game === 'slots' ? 10 : 1,
    maxBetXp: 1000,
    maxPayoutXp: game === 'slots' ? 50000 : 10000,
    allowedRoleIds: [],
    allowedChannelIds: [],
    outcomes:
      game === 'slots'
        ? SLOT_SYMBOLS.map(
            ({ id, weight, pairMultiplierMilli, multiplierMilli }) => ({
              id,
              weight,
              pairMultiplierMilli,
              multiplierMilli,
            }),
          )
        : game === 'wheel'
          ? basicOutcomes(game).map((item) => ({
              ...item,
              weight: item.weight * 100,
              name: XP_KO.gameOutcomes[item.id],
              emoji: wheelEmojis[item.id],
            }))
          : basicOutcomes(game),
  };
}

export function roundedXpFeeMilli(amountMilli, percent) {
  if (
    !Number.isSafeInteger(amountMilli) ||
    amountMilli < 0 ||
    !Number.isFinite(percent) ||
    percent < 0 ||
    percent > 100 ||
    Math.abs(percent * 100 - Math.round(percent * 100)) > 1e-8
  )
    throw new XpError('INVALID_SETTINGS');
  const fee =
    ((BigInt(amountMilli) * BigInt(Math.round(percent * 100)) + 5000000n) /
      10000000n) *
    1000n;
  if (fee > BigInt(Number.MAX_SAFE_INTEGER))
    throw new XpError('INVALID_SETTINGS');
  return Number(fee);
}

export const pvpFeeMilli = roundedXpFeeMilli;

export function drawPvpDice(rng = randomInt) {
  return [randomIndex(6, rng) + 1, randomIndex(6, rng) + 1];
}

export function unifiedSlotSettings(config) {
  if (
    config.mode === 'reels' &&
    config.outcomes.every((item) => Object.hasOwn(item, 'pairMultiplierMilli'))
  )
    return config;
  const defaults = defaultGameSettings('slots');
  return {
    ...config,
    mode: 'reels',
    targetRtp: defaults.targetRtp,
    minBetXp: Math.max(config.minBetXp, defaults.minBetXp),
    maxBetXp: Math.max(config.maxBetXp, defaults.minBetXp),
    maxPayoutXp: Math.max(
      config.maxPayoutXp,
      roundedGamePayout(
        Math.max(config.maxBetXp, defaults.minBetXp),
        Math.max(...defaults.outcomes.map((item) => item.multiplierMilli)),
      ) / 1000,
    ),
    outcomes: defaults.outcomes,
  };
}

export function roundedGamePayout(amount, multiplierMilli) {
  const milli = amount * multiplierMilli;
  if (!Number.isSafeInteger(milli) || milli < 0)
    throw new XpError('INVALID_BET');
  return roundXpMilli(milli);
}

export function gameRtp(game, config, choice) {
  if (config.mode === 'pvp') throw new XpError('PVP_DISCORD_ONLY');
  const total = config.outcomes.reduce((sum, item) => sum + item.weight, 0);
  if (game === 'slots' && config.mode === 'reels')
    return (
      config.outcomes.reduce(
        (sum, item) =>
          sum +
          item.weight ** 3 * item.multiplierMilli +
          3 *
            item.weight ** 2 *
            (total - item.weight) *
            (item.pairMultiplierMilli ?? 0),
        0,
      ) /
      (total ** 3 * 10)
    );
  const weighted = config.outcomes.reduce(
    (sum, item) =>
      sum +
      (['oddEven', 'dice'].includes(game) && item.id !== choice
        ? 0
        : item.weight * item.multiplierMilli),
    0,
  );
  return weighted / total / 10;
}

export function slotOdds(config, amount) {
  if (
    !Number.isSafeInteger(amount) ||
    amount < 1 ||
    !Array.isArray(config.outcomes) ||
    config.outcomes.length < 2 ||
    config.outcomes.length > 25 ||
    config.outcomes.some(
      (item) =>
        !Number.isSafeInteger(item.weight) ||
        item.weight < 0 ||
        !Number.isSafeInteger(item.multiplierMilli) ||
        item.multiplierMilli < 0 ||
        (item.pairMultiplierMilli !== undefined &&
          (!Number.isSafeInteger(item.pairMultiplierMilli) ||
            item.pairMultiplierMilli < 0)),
    )
  )
    throw new XpError('INVALID_SETTINGS');
  const total = config.outcomes.reduce((sum, item) => sum + item.weight, 0);
  if (!Number.isSafeInteger(total) || total <= 0)
    throw new XpError('INVALID_SETTINGS');
  const reels = config.mode === 'reels';
  if (
    reels &&
    config.outcomes
      .map(({ id }) => id)
      .sort()
      .join(',') !==
      SLOT_SYMBOLS.map(({ id }) => id)
        .sort()
        .join(',')
  )
    throw new XpError('INVALID_SETTINGS');
  const integerPayouts =
    reels &&
    config.outcomes.every((item) => Object.hasOwn(item, 'pairMultiplierMilli'));
  const denominator = reels ? total ** 3 : total;
  const rows = config.outcomes.flatMap((item) =>
    (reels ? [2, 3] : [null]).map((matches) => ({
      id: item.id,
      matches,
      appearanceProbability: item.weight / total,
      weight: reels
        ? matches === 2
          ? 3 * item.weight ** 2 * (total - item.weight)
          : item.weight ** 3
        : item.weight,
      multiplierMilli:
        matches === 2 ? (item.pairMultiplierMilli ?? 0) : item.multiplierMilli,
    })),
  );
  let paidWeight = 0;
  let expected = 0;
  for (const row of rows) {
    const payout = integerPayouts
      ? roundedGamePayout(amount, row.multiplierMilli)
      : amount * row.multiplierMilli;
    if (payout > 0) paidWeight += row.weight;
    expected += row.weight * payout;
    row.probability = row.weight / denominator;
  }
  return {
    rows,
    reels,
    blankProbability: (denominator - paidWeight) / denominator,
    theoreticalRtp: gameRtp('slots', config),
    actualRtp: expected / denominator / amount / 10,
  };
}

export function validateGameSettings(game, value) {
  const baseline = defaultGameSettings(game);
  if (game === 'rps') {
    if (
      !value ||
      Object.keys(value).some((key) => !Object.hasOwn(baseline, key)) ||
      typeof value.enabled !== 'boolean' ||
      value.mode !== 'pve' ||
      !Number.isSafeInteger(value.minBetXp) ||
      !Number.isSafeInteger(value.maxBetXp) ||
      value.minBetXp < 1 ||
      value.maxBetXp > 1000000 ||
      value.minBetXp > value.maxBetXp ||
      !Number.isSafeInteger(value.winMultiplierMilli) ||
      value.winMultiplierMilli < 1000 ||
      value.winMultiplierMilli > 1000000 ||
      ['allowedRoleIds', 'allowedChannelIds'].some(
        (key) =>
          !Array.isArray(value[key]) ||
          value[key].length > 100 ||
          new Set(value[key]).size !== value[key].length ||
          value[key].some(
            (id) => typeof id !== 'string' || !/^\d{17,20}$/.test(id),
          ),
      )
    )
      throw new XpError('INVALID_SETTINGS');
    return value;
  }
  const pvp = XP_PVP_GAMES.includes(game);
  if (
    !value ||
    Object.keys(value).some((key) => !Object.hasOwn(baseline, key)) ||
    typeof value.enabled !== 'boolean' ||
    !(
      pvp
        ? ['pvp']
        : game === 'slots'
          ? ['reels']
          : ['basic', 'advanced', ...(game === 'wheel' ? ['items'] : [])]
    ).includes(value.mode)
  )
    throw new XpError('INVALID_SETTINGS');
  for (const [field, min, max] of [
    ['minBetXp', 1, 1000000],
    ['maxBetXp', 1, 1000000],
    ...(pvp ? [] : [['maxPayoutXp', 1, 1000000000]]),
  ]) {
    if (
      !Number.isSafeInteger(value[field]) ||
      value[field] < min ||
      value[field] > max
    )
      throw new XpError('INVALID_SETTINGS');
  }
  if (
    value.minBetXp > value.maxBetXp ||
    (!pvp &&
      (!Number.isFinite(value.targetRtp) ||
        value.targetRtp < 0 ||
        value.targetRtp > 100)) ||
    (value.mode === 'basic' &&
      Math.abs(value.targetRtp * 100 - Math.round(value.targetRtp * 100)) >
        1e-8)
  )
    throw new XpError('INVALID_SETTINGS');
  for (const field of ['allowedRoleIds', 'allowedChannelIds']) {
    if (
      !Array.isArray(value[field]) ||
      value[field].length > 100 ||
      new Set(value[field]).size !== value[field].length ||
      value[field].some((id) => !/^\d{17,20}$/.test(id))
    )
      throw new XpError('INVALID_SETTINGS');
  }
  if (pvp) {
    pvpFeeMilli(1000, value.feePercent);
    if (game === 'dice') pvpFeeMilli(1000, value.drawFeePercent);
    for (const field of [
      'waitSeconds',
      ...(game === 'dice' ? ['decisionSeconds'] : []),
    ])
      if (
        !Number.isSafeInteger(value[field]) ||
        value[field] < 10 ||
        value[field] > 3600
      )
        throw new XpError('INVALID_SETTINGS');
    return value;
  }
  if (value.mode === 'basic') {
    value.outcomes = basicOutcomes(game, value.targetRtp);
  } else {
    const items =
      game === 'wheel' &&
      (value.mode === 'items' ||
        (Array.isArray(value.outcomes) &&
          value.outcomes.some(
            (item) =>
              item &&
              (Object.hasOwn(item, 'name') || Object.hasOwn(item, 'emoji')),
          )));
    const direct = items || value.mode === 'reels';
    if (
      !Array.isArray(value.outcomes) ||
      value.outcomes.length < 2 ||
      value.outcomes.length > 25 ||
      new Set(value.outcomes.map((item) => item?.id)).size !==
        value.outcomes.length ||
      value.outcomes.some(
        (item) =>
          !item ||
          Object.keys(item).sort().join(',') !==
            (items
              ? 'emoji,id,multiplierMilli,name,weight'
              : game === 'slots'
                ? 'id,multiplierMilli,pairMultiplierMilli,weight'
                : 'id,multiplierMilli,weight') ||
          typeof item.id !== 'string' ||
          !/^[a-zA-Z0-9_-]{1,32}$/.test(item.id) ||
          !Number.isSafeInteger(item.weight) ||
          item.weight < (direct ? 0 : 1) ||
          item.weight > (direct ? 10000 : 1000000) ||
          !Number.isSafeInteger(item.multiplierMilli) ||
          item.multiplierMilli < 0 ||
          item.multiplierMilli > 1000000 ||
          (game === 'slots' &&
            (!Number.isSafeInteger(item.pairMultiplierMilli) ||
              item.pairMultiplierMilli < 0 ||
              item.pairMultiplierMilli > 1000000 ||
              (item.pairMultiplierMilli > 0 &&
                item.pairMultiplierMilli >= item.multiplierMilli))) ||
          (items &&
            (typeof item.name !== 'string' ||
              !item.name.trim() ||
              item.name !== item.name.trim() ||
              item.name.length > 32 ||
              /[\r\n]/.test(item.name) ||
              !validGameEmoji(item.emoji))),
      ) ||
      value.outcomes.reduce((sum, item) => sum + item.weight, 0) > 1000000 ||
      (direct &&
        value.outcomes.reduce((sum, item) => sum + item.weight, 0) !== 10000) ||
      (value.mode === 'reels' &&
        value.outcomes
          .map(({ id }) => id)
          .sort()
          .join(',') !==
          SLOT_SYMBOLS.map(({ id }) => id)
            .sort()
            .join(','))
    )
      throw new XpError('INVALID_SETTINGS');
    if (['oddEven', 'dice'].includes(game)) {
      const expected = presets[game]
        .map(([id]) => id)
        .sort()
        .join(',');
      if (
        value.outcomes
          .map((item) => item.id)
          .sort()
          .join(',') !== expected
      )
        throw new XpError('INVALID_SETTINGS');
    }
    const choices = ['oddEven', 'dice'].includes(game)
      ? value.outcomes.map((item) => item.id)
      : [undefined];
    const rtps = choices.map((choice) => gameRtp(game, value, choice));
    if (rtps.some((rtp) => rtp > 100 + 1e-8))
      throw new XpError('INVALID_SETTINGS');
    value.targetRtp = rtps.reduce((sum, rtp) => sum + rtp, 0) / rtps.length;
  }
  return value;
}

export function drawGame(
  game,
  config,
  amount,
  choice,
  rng = randomInt,
  visualRng = randomInt,
  previousWheelFirst,
) {
  if (game === 'rps') throw new XpError('RPS_DISCORD_ONLY');
  if (XP_PVP_GAMES.includes(game)) throw new XpError('PVP_DISCORD_ONLY');
  if (
    !Number.isSafeInteger(amount) ||
    amount < config.minBetXp ||
    amount > config.maxBetXp
  )
    throw new XpError('INVALID_BET');
  if (
    ['oddEven', 'dice'].includes(game) &&
    !config.outcomes.some((item) => item.id === choice)
  )
    throw new XpError('INVALID_CHOICE');
  const maxMultiplier = Math.max(
    ...config.outcomes
      .filter((item) => item.weight > 0)
      .map((item) =>
        Math.max(item.multiplierMilli, item.pairMultiplierMilli ?? 0),
      ),
  );
  if (roundedGamePayout(amount, maxMultiplier) > config.maxPayoutXp * 1000)
    throw new XpError('PAYOUT_LIMIT');
  const total = config.outcomes.reduce((sum, item) => sum + item.weight, 0);
  const draw = () => {
    let ticket = randomIndex(total, rng);
    return config.outcomes.find((item) => {
      ticket -= item.weight;
      return ticket < 0;
    });
  };
  if (game === 'slots' && config.mode === 'reels') {
    const reels = [draw(), draw(), draw()];
    const matched = reels.find(
      (item) => reels.filter((other) => other.id === item.id).length >= 2,
    );
    const matchCount = matched
      ? reels.filter((item) => item.id === matched.id).length
      : 0;
    const multiplierMilli =
      matchCount === 3
        ? matched.multiplierMilli
        : matchCount === 2
          ? (matched.pairMultiplierMilli ?? 0)
          : 0;
    return {
      outcome: multiplierMilli > 0 ? matched.id : 'lose',
      reels: reels.map(({ id }) => id),
      matchCount,
      payoutMilli: roundedGamePayout(amount, multiplierMilli),
      multiplierMilli,
    };
  }
  const outcome = draw();
  const won = !['oddEven', 'dice'].includes(game) || outcome.id === choice;
  const payoutMilli = won
    ? roundedGamePayout(amount, outcome.multiplierMilli)
    : 0;
  return {
    outcome: outcome.id,
    payoutMilli,
    multiplierMilli: won ? outcome.multiplierMilli : 0,
    ...(game === 'slots'
      ? {
          reels: legacySlotReels(
            outcome.id,
            outcome.multiplierMilli,
            visualRng,
          ),
        }
      : {}),
    ...(game === 'wheel'
      ? {
          wheelFrames: wheelAnimationFrames(
            config.outcomes,
            visualRng,
            previousWheelFirst,
          ),
        }
      : {}),
  };
}
