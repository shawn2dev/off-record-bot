import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { XpApiError } from './xp-api-errors.js';
import { XP_KO } from './xp-locale-ko.js';

export const SANTA_MAX_TICKS = 36000;
export const SANTA_REPLAY_BODY_LIMIT = 1048576;
export const SANTA_REPLAY_RETENTION_MS = 30 * 86400000;
export const SANTA_REVIEW_GUILD_ID = '1448354755012333713';
export const SANTA_REVIEW_CHANNEL_ID = '1448365460973289494';
export const santaReplayUrl = (id) =>
  `https://dashboard.off-record-bot.workers.dev/events/santa#replay=${id}`;

export function readSantaReplay(value, elapsedMs) {
  const invalid = () => {
    throw new XpApiError('SANTA_REPLAY_INVALID');
  };
  if (
    !value ||
    Object.keys(value).sort().join(',') !== 'input,ticks' ||
    !Number.isSafeInteger(value.ticks) ||
    value.ticks < 1 ||
    value.ticks > SANTA_MAX_TICKS ||
    typeof value.input !== 'string' ||
    value.input.length > 800000 ||
    !/^[A-Za-z0-9_-]+$/.test(value.input) ||
    elapsedMs < Math.floor(((value.ticks - 1) * 1000) / 60) ||
    elapsedMs > Math.floor((value.ticks * 1000) / 60)
  )
    invalid();
  const compressed = Buffer.from(value.input, 'base64url');
  if (compressed.toString('base64url') !== value.input) invalid();
  let raw;
  try {
    raw = gunzipSync(compressed, { maxOutputLength: SANTA_MAX_TICKS * 16 });
  } catch (error) {
    const invalidReplay = new XpApiError('SANTA_REPLAY_INVALID');
    invalidReplay.cause = error;
    throw invalidReplay;
  }
  if (raw.length % 16 || raw.length / 16 > value.ticks) invalid();
  const events = [];
  let previous = -1;
  for (let offset = 0; offset < raw.length; offset += 16) {
    const tick = raw.readUInt32LE(offset),
      direction = raw[offset + 4],
      touch = raw[offset + 5];
    const x = raw.readFloatLE(offset + 8),
      y = raw.readFloatLE(offset + 12);
    if (
      tick <= previous ||
      tick >= value.ticks ||
      direction > 8 ||
      touch > 1 ||
      raw.readUInt16LE(offset + 6) !== 0 ||
      (touch
        ? direction !== 4 ||
          !Number.isFinite(x) ||
          !Number.isFinite(y) ||
          x < 18 ||
          x > 702 ||
          y < 150 ||
          y > 818
        : x !== 0 || y !== 0)
    )
      invalid();
    const last = events.at(-1);
    if (
      last &&
      last.direction === direction &&
      last.touch === touch &&
      last.x === x &&
      last.y === y
    )
      invalid();
    events.push({ tick, direction, touch, x, y });
    previous = tick;
  }
  const hash = createHash('sha256')
    .update(String(value.ticks))
    .update('\0')
    .update(raw)
    .digest('hex');
  return { compressed, hash, ticks: value.ticks, events };
}

export function santaReplaySignals(events, elapsedMs, identicalRuns = 0) {
  const signals = [];
  if (elapsedMs < 30000) return signals;
  const keyboard = events.length >= 40 && events.every((event) => !event.touch);
  if (keyboard) {
    const intervals = events
      .slice(1)
      .map((event, index) => event.tick - events[index].tick);
    const frequencies = new Map();
    for (const interval of intervals)
      frequencies.set(interval, (frequencies.get(interval) ?? 0) + 1);
    const regular = [...frequencies].some(
      ([interval, count]) =>
        interval >= 6 &&
        count / intervals.length >= 0.95 &&
        events.at(-1).tick - events[0].tick >= 1800,
    );
    if (regular) signals.push('REGULAR_INPUT');
    const tokens = events
      .slice(1)
      .map((event, index) => `${event.direction}:${intervals[index]}`);
    for (
      let length = 4;
      length <= 16 && tokens.length >= length * 8;
      length += 1
    ) {
      const tail = tokens.slice(-length * 8);
      if (
        tail.every((token, index) => token === tail[index % length]) &&
        events.at(-1).tick - events[events.length - length * 8].tick >= 1800
      ) {
        signals.push('REPEATED_SEQUENCE');
        break;
      }
    }
  }
  if (events.length >= 20 && identicalRuns >= 2) signals.push('REPEATED_TRACE');
  return signals;
}

export function santaReplayReport({
  userId,
  elapsedMs,
  attempts,
  signals,
  id,
}) {
  return {
    embeds: [
      {
        title: XP_KO.santaReview.title,
        color: 0xf1c40f,
        description: XP_KO.santaReview.disclaimer,
        fields: [
          { name: XP_KO.santaReview.member, value: `<@${userId}>` },
          {
            name: XP_KO.santaReview.time,
            value: `${Math.floor(elapsedMs / 1000)}${XP_KO.santaReview.seconds}`,
          },
          { name: XP_KO.santaReview.attempts, value: String(attempts) },
          {
            name: XP_KO.santaReview.signals,
            value: signals
              .map((signal) => XP_KO.santaReview.reasons[signal])
              .join('\n'),
          },
          {
            name: XP_KO.santaReview.replay,
            value: `[${XP_KO.santaReview.open}](${santaReplayUrl(id)})`,
          },
        ],
      },
    ],
    allowed_mentions: { parse: [], replied_user: false },
  };
}
