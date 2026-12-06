import { EmbedBuilder, escapeMarkdown } from 'discord.js';
import { SLOT_SYMBOLS } from './xp-games.js';
import { XP_KO } from './xp-locale-ko.js';

function slotReels(result) {
  if (result.reels) return result.reels;
  const [first, second, third] = SLOT_SYMBOLS.map(({ id }) => id);
  if (result.outcome === 'pair') return [first, first, second];
  return result.multiplierMilli > 0
    ? [third, third, third]
    : [first, second, third];
}

export function gameReply(result, { frame, interrupted = false } = {}) {
  const spinning = frame !== undefined;
  const won = result.multiplierMilli > 0;
  const embed = new EmbedBuilder()
    .setColor(spinning ? 0xf0b232 : result.netXp > 0 ? 0x24805a : 0xb44545)
    .setTitle(
      `${result.game === 'slots' ? '🎰' : '🎡'} ${XP_KO.games[result.game].command} | ${spinning ? XP_KO.gameSpinning : won ? `×${result.multiplierMilli / 1000} ${XP_KO.gameWon}` : XP_KO.gameLost}`,
    );
  if (result.game === 'slots') {
    const reels = slotReels(result);
    embed.setDescription(`<@${result.userId}>`);
    embed.addFields(
      reels.map((id, index) => {
        const stopped = !spinning || frame >= (index + 1) * 2;
        const symbolId = stopped
          ? id
          : SLOT_SYMBOLS[(frame + index) % SLOT_SYMBOLS.length].id;
        const symbol = SLOT_SYMBOLS.find((item) => item.id === symbolId);
        if (!symbol) throw new Error('Unknown settled slot symbol.');
        return {
          name: XP_KO.gameReels[index],
          value: symbol.emoji,
          inline: true,
        };
      }),
    );
  } else {
    const items = result.display.items;
    const winner = items.findIndex((item) => item.id === result.outcome);
    if (winner < 0) throw new Error('Unknown settled wheel item.');
    const active = spinning ? (result.id + frame) % items.length : winner;
    embed.setDescription(
      items
        .map((item, index) => {
          const line = `${item.emoji} ${escapeMarkdown(item.name)} · ×${item.multiplierMilli / 1000}`;
          return index === active ? `▶ **${line}** ◀` : line;
        })
        .join('\n'),
    );
    embed.addFields({
      name: XP_KO.games.wheel.command,
      value: `<@${result.userId}>`,
    });
  }
  if (!spinning) {
    embed.addFields(
      {
        name: XP_KO.gameBetLabel,
        value: XP_KO.xpValue(result.amountXp),
        inline: true,
      },
      {
        name: XP_KO.gamePayoutLabel,
        value: XP_KO.xpValue(result.payoutXp),
        inline: true,
      },
      {
        name: XP_KO.gameNetLabel,
        value: `${result.netXp > 0 ? '+' : ''}${XP_KO.xpValue(result.netXp)}`,
        inline: true,
      },
      { name: XP_KO.gameBalanceLabel, value: XP_KO.xpValue(result.profile.xp) },
    );
    if (interrupted) embed.setFooter({ text: XP_KO.gameAnimationInterrupted });
  }
  return { embeds: [embed.toJSON()], allowedMentions: { parse: [] } };
}

export function gameAnimationFrames(result) {
  return Array.from({ length: 6 }, (_, frame) => gameReply(result, { frame }));
}
