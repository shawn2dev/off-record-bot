import { setTimeout as delay } from 'node:timers/promises';
import { XpError } from './xp-errors.js';

export function isTransientReplyError(error) {
  return (
    ['AbortError', 'TimeoutError', 'RateLimitError'].includes(error.name) ||
    [
      'ECONNRESET',
      'ECONNREFUSED',
      'ETIMEDOUT',
      'EAI_AGAIN',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_SOCKET',
      'REPLY_STALE',
    ].includes(error.code) ||
    (error.status >= 500 && error.status <= 599) ||
    error.status === 429
  );
}

function snapshot(message) {
  const json = (value) =>
    typeof value.toJSON === 'function' ? value.toJSON() : value;
  return JSON.stringify({
    content: message.content ?? '',
    embeds: (message.embeds ?? []).map(json),
    components: (message.components ?? []).map(json),
    attachments: Array.from(message.attachments?.values() ?? [], (file) => [
      file.id,
      file.name,
    ]),
  });
}

export async function editFinalXpReply(
  interaction,
  response,
  { reconcile = false, onRetry = () => {} } = {},
) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const message = await interaction.editReply(response);
      if (reconcile) {
        const expected = snapshot(message);
        // An aborted PATCH can still land after a newer PATCH at Discord.
        for (let check = 0; check < 2; check += 1) {
          await delay(750);
          if (snapshot(await interaction.fetchReply()) !== expected)
            throw new XpError('REPLY_STALE');
        }
      }
      return message;
    } catch (error) {
      if (!isTransientReplyError(error)) throw error;
      if (attempt === 2)
        throw new XpError('REPLY_DELIVERY_FAILED', { cause: error });
      reconcile = true;
      onRetry(error, attempt + 1);
      const retryAfter = error.retryAfter ?? error.timeToReset ?? 0;
      if (!Number.isFinite(retryAfter) || retryAfter > 5000)
        throw new XpError('REPLY_DELIVERY_FAILED', { cause: error });
      await delay(Math.max(250 * (attempt + 1), retryAfter));
    }
  }
}
