export const XP_SETTINGS = Object.freeze({
  messageXp: 4,
  messageCooldownMs: 1000,
  voiceXp: 20,
  voiceIntervalMs: 300000,
  attendanceXp: 500,
  mutedMultiplier: 0.5,
  minimumVoiceMembers: 1,
});

export const DEFAULT_LEVEL_FORMULA = Object.freeze({
  quadratic: 100,
  linear: 0,
  constant: -2,
  divisor: 3,
});

export function roundXpMilli(value) {
  if (!Number.isSafeInteger(value))
    throw new RangeError('XP must be a safe integer in milli-XP.');
  if (value % 1000 === 0) return value === 0 ? 0 : value;
  const magnitude = ((BigInt(Math.abs(value)) + 500n) / 1000n) * 1000n;
  if (magnitude === 0n) return 0;
  if (magnitude > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError('Rounded XP exceeds the safe milli-XP range.');
  return Number(magnitude) * (value < 0 ? -1 : 1);
}

export function validLevelFormula(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === 4 &&
    ['quadratic', 'linear', 'constant', 'divisor'].every((key) =>
      Number.isSafeInteger(value[key]),
    ) &&
    value.quadratic >= 1 &&
    value.quadratic <= 1000000 &&
    value.linear >= 0 &&
    value.linear <= 1000000 &&
    value.constant >= -1000000 &&
    value.constant <= 0 &&
    value.divisor >= 1 &&
    value.divisor <= 1000000 &&
    value.quadratic + value.linear + value.constant >= value.divisor &&
    3 * value.quadratic + value.linear >= value.divisor
  );
}

function levelThreshold(level, formula) {
  const n = BigInt(level);
  const numerator =
    BigInt(formula.quadratic) * n * n +
    BigInt(formula.linear) * n +
    BigInt(formula.constant);
  const threshold = numerator <= 0n ? 0n : numerator / BigInt(formula.divisor);
  if (threshold > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError('Level threshold exceeds safe integer XP.');
  return Number(threshold);
}

export function xpForLevel(level, formula = DEFAULT_LEVEL_FORMULA) {
  if (!Number.isSafeInteger(level) || level < 0) {
    throw new RangeError('Level must be a nonnegative safe integer.');
  }
  if (!validLevelFormula(formula))
    throw new RangeError('Invalid level formula.');
  return levelThreshold(level, formula);
}

export function levelProgress(xpMilli, formula = DEFAULT_LEVEL_FORMULA) {
  if (!Number.isSafeInteger(xpMilli) || xpMilli < 0) {
    throw new RangeError('XP must be a nonnegative safe integer in milli-XP.');
  }
  if (!validLevelFormula(formula))
    throw new RangeError('Invalid level formula.');
  const xp = Math.floor(xpMilli / 1000);
  const target = formula.divisor * (xp + 1) - 1 - formula.constant;
  let level =
    xp === 0
      ? 0
      : Math.max(
          0,
          Math.floor(
            (2 * target) /
              (formula.linear +
                Math.sqrt(
                  formula.linear ** 2 + 4 * formula.quadratic * target,
                )),
          ),
        );
  // Correct floating-point estimates against exact integer thresholds.
  while (levelThreshold(level, formula) > xp) level -= 1;
  while (levelThreshold(level + 1, formula) <= xp) level += 1;
  const nextLevelXp = levelThreshold(level + 1, formula);
  return {
    xp,
    level,
    nextLevelXp,
    remainingXp: nextLevelXp - xp,
  };
}

export function voiceMultiplier(state, humanMembers) {
  if (!state.channelId || humanMembers < XP_SETTINGS.minimumVoiceMembers) {
    return 0;
  }
  return state.selfMute || state.selfDeaf ? XP_SETTINGS.mutedMultiplier : 1;
}

export function advanceVoice(
  session,
  timestamp,
  voiceXp = XP_SETTINGS.voiceXp,
) {
  if (
    !Number.isSafeInteger(voiceXp) ||
    voiceXp < 0 ||
    !Number.isSafeInteger(voiceXp * 1000)
  )
    throw new RangeError('Invalid voice XP reward.');
  let duration = Math.max(0, timestamp - session.updatedAt);
  let elapsedMs = session.elapsedMs;
  let weightedMs = session.weightedMs;
  let xpMilli = 0;
  const firstDuration = Math.min(
    duration,
    XP_SETTINGS.voiceIntervalMs - elapsedMs,
  );
  elapsedMs += firstDuration;
  weightedMs += firstDuration * session.multiplier;
  duration -= firstDuration;
  if (elapsedMs === XP_SETTINGS.voiceIntervalMs) {
    xpMilli +=
      Math.round((weightedMs / XP_SETTINGS.voiceIntervalMs) * voiceXp) * 1000;
    elapsedMs = 0;
    weightedMs = 0;
  }
  const completeIntervals = Math.floor(duration / XP_SETTINGS.voiceIntervalMs);
  xpMilli +=
    completeIntervals * Math.round(voiceXp * session.multiplier) * 1000;
  const remainder = duration % XP_SETTINGS.voiceIntervalMs;
  elapsedMs += remainder;
  weightedMs += remainder * session.multiplier;
  return {
    xpMilli,
    durationMs: Math.max(0, timestamp - session.updatedAt),
    session: {
      ...session,
      updatedAt: Math.max(timestamp, session.updatedAt),
      elapsedMs,
      weightedMs,
    },
  };
}

export function dayKey(timestamp) {
  return new Date(timestamp + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function statsPeriod(days, timestamp) {
  if (!Number.isInteger(days) || days < 1 || days > 30)
    throw new RangeError('Days must be between 1 and 30.');
  const firstDay = dayKey(timestamp - (days - 1) * 86400000);
  const lastDay = dayKey(timestamp);
  return {
    firstDay,
    lastDay,
    start: Date.parse(`${firstDay}T00:00:00+09:00`),
    end: Date.parse(`${lastDay}T00:00:00+09:00`) + 86400000,
  };
}

export function splitVoiceDays(start, end) {
  const segments = [];
  const dayMs = 86400000;
  const offsetMs = 9 * 60 * 60 * 1000;
  while (start < end) {
    const boundary =
      (Math.floor((start + offsetMs) / dayMs) + 1) * dayMs - offsetMs;
    const next = Math.min(boundary, end);
    segments.push({ day: dayKey(start), durationMs: next - start });
    start = next;
  }
  return segments;
}
