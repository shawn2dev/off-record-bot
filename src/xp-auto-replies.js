import { XP_KO } from './xp-locale-ko.js';

const TRIGGER_TEXT = '엄';
const TRIGGER_EMOJI = '2_ryn_z5';
export const AUTO_REPLY_COOLDOWN_MS = 5000;
const customEmoji = /^<a?:(\w+):\d{17,20}>$/;

export function autoReplyText(content) {
  const text = String(content ?? '').trim();
  if (text === TRIGGER_TEXT || customEmoji.exec(text)?.[1] === TRIGGER_EMOJI)
    return XP_KO.autoReplyJun;
  return null;
}

// Returns the reply for a matching message, at most once per channel per cooldown.
export function createAutoReplier({ clock = Date.now } = {}) {
  const lastReplies = new Map();
  return (message) => {
    const text = autoReplyText(message.content);
    if (!text) return null;
    const now = clock();
    if (
      now - (lastReplies.get(message.channelId) ?? -Infinity) <
      AUTO_REPLY_COOLDOWN_MS
    )
      return null;
    if (lastReplies.size >= 1000)
      for (const [channelId, at] of lastReplies)
        if (now - at >= AUTO_REPLY_COOLDOWN_MS) lastReplies.delete(channelId);
    lastReplies.set(message.channelId, now);
    return text;
  };
}
