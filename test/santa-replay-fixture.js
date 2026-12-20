import { gzipSync } from 'node:zlib';
import { Buffer } from 'node:buffer';

export const emptySantaReplay = (elapsedMs) => ({
  ticks: Math.max(1, Math.ceil((elapsedMs * 60) / 1000)),
  input: gzipSync(Buffer.alloc(0)).toString('base64url'),
});
export function withReplayFixture(game) {
  const finish = game.finish.bind(game);
  game.finish = (
    guildId,
    userId,
    id,
    elapsedMs,
    replay = emptySantaReplay(elapsedMs),
  ) => finish(guildId, userId, id, elapsedMs, replay);
  return game;
}
