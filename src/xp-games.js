import { randomInt } from 'node:crypto';
import { XpError } from './xp-errors.js';
import { XP_KO } from './xp-locale-ko.js';

export const XP_GAMES = Object.freeze(['slots', 'wheel', 'oddEven', 'dice']);
export const SLOT_SYMBOLS = Object.freeze([
  Object.freeze({
    id: 'cherry',
    emoji: '🍒',
    weight: 6000,
    multiplierMilli: 4000,
  }),
  Object.freeze({
    id: 'lemon',
    emoji: '🍋',
    weight: 2000,
    multiplierMilli: 4500,
  }),
  Object.freeze({
    id: 'seven',
    emoji: '7️⃣',
    weight: 2000,
    multiplierMilli: 5000,
  }),
]);
const wheelEmojis = { blank: '💀', one: '⭐', two: '🔥', eight: '💎' };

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
  return {
    enabled: true,
    mode: game === 'slots' ? 'reels' : game === 'wheel' ? 'items' : 'basic',
    targetRtp: 94,
    minBetXp: 1,
    maxBetXp: 1000,
    cooldownSeconds: 10,
    maxPayoutXp: 10000,
    allowedRoleIds: [],
    allowedChannelIds: [],
    outcomes:
      game === 'slots'
        ? SLOT_SYMBOLS.map(({ id, weight, multiplierMilli }) => ({
            id,
            weight,
            multiplierMilli,
          }))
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

export function gameRtp(game, config, choice) {
  const total = config.outcomes.reduce((sum, item) => sum + item.weight, 0);
  if (game === 'slots' && config.mode === 'reels')
    return (
      config.outcomes.reduce(
        (sum, item) => sum + item.weight ** 3 * item.multiplierMilli,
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

export function validateGameSettings(game, value) {
  const baseline = defaultGameSettings(game);
  if (
    !value ||
    Object.keys(value).some((key) => !Object.hasOwn(baseline, key)) ||
    typeof value.enabled !== 'boolean' ||
    ![
      'basic',
      'advanced',
      ...(game === 'slots' ? ['reels'] : []),
      ...(game === 'wheel' ? ['items'] : []),
    ].includes(value.mode)
  )
    throw new XpError('INVALID_SETTINGS');
  for (const [field, min, max] of [
    ['minBetXp', 1, 1000000],
    ['maxBetXp', 1, 1000000],
    ['cooldownSeconds', 0, 86400],
    ['maxPayoutXp', 1, 1000000000],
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
    !Number.isFinite(value.targetRtp) ||
    value.targetRtp < 0 ||
    value.targetRtp > 100 ||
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
              : 'id,multiplierMilli,weight') ||
          typeof item.id !== 'string' ||
          !/^[a-zA-Z0-9_-]{1,32}$/.test(item.id) ||
          !Number.isSafeInteger(item.weight) ||
          item.weight < (direct ? 0 : 1) ||
          item.weight > (direct ? 10000 : 1000000) ||
          !Number.isSafeInteger(item.multiplierMilli) ||
          item.multiplierMilli < 0 ||
          item.multiplierMilli > 1000000 ||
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

export function drawGame(game, config, amount, choice, rng = randomInt) {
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
      .map((item) => item.multiplierMilli),
  );
  if (amount * maxMultiplier > config.maxPayoutXp * 1000)
    throw new XpError('PAYOUT_LIMIT');
  const total = config.outcomes.reduce((sum, item) => sum + item.weight, 0);
  const draw = () => {
    let ticket = rng(total);
    if (!Number.isSafeInteger(ticket) || ticket < 0 || ticket >= total)
      throw new XpError('INVALID_RANDOM');
    return config.outcomes.find((item) => {
      ticket -= item.weight;
      return ticket < 0;
    });
  };
  if (game === 'slots' && config.mode === 'reels') {
    const reels = [draw(), draw(), draw()];
    const matched = reels.every((item) => item.id === reels[0].id);
    const multiplierMilli = matched ? reels[0].multiplierMilli : 0;
    return {
      outcome: matched ? reels[0].id : 'lose',
      reels: reels.map(({ id }) => id),
      payoutMilli: amount * multiplierMilli,
      multiplierMilli,
    };
  }
  const outcome = draw();
  const won = !['oddEven', 'dice'].includes(game) || outcome.id === choice;
  const payoutMilli = won ? amount * outcome.multiplierMilli : 0;
  return {
    outcome: outcome.id,
    payoutMilli,
    multiplierMilli: won ? outcome.multiplierMilli : 0,
  };
}
