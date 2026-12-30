import { XP_KO } from './xp-locale-ko.js';

export function gameRecordFields(
  records,
  totalLabel = XP_KO.gameRecordsTotalLabel,
) {
  return [
    {
      name: totalLabel,
      value: `${XP_KO.gameRecordValue(records.total)}\n\n${XP_KO.gameRecordsDivider}`,
      inline: false,
    },
    ...[
      { name: XP_KO.gameRecordsPveLabel, games: ['slots', 'wheel', 'rps'] },
      { name: XP_KO.gameRecordsPvpLabel, games: ['oddEven', 'dice'] },
    ].map(({ name, games }, index) => ({
      name,
      value:
        games
          .map((game) => {
            const record = records.games.find((item) => item.game === game);
            return `**${XP_KO.games[game].command}**\n${XP_KO.gameRecordValue(record)}`;
          })
          .join('\n\n') +
        (index === 0 ? `\n\n${XP_KO.gameRecordsDivider}` : ''),
      inline: false,
    })),
  ];
}

export function compactXpEmbed(embed, { columns = 2, separator = '\n' } = {}) {
  if (!embed.fields?.length) return embed;
  const { fields, ...result } = embed;
  const lines = [];
  let entries = [];
  const flush = () => {
    if (entries.length) lines.push(XP_KO.detailLine(...entries));
    entries = [];
  };
  for (const field of fields) {
    if (field.value.includes('\n')) {
      flush();
      lines.push(XP_KO.detailLine([field.name, field.value]));
    } else {
      entries.push([field.name, field.value]);
      if (entries.length === columns) flush();
    }
  }
  flush();
  const details = lines.join('\n');
  const description = [result.description, details]
    .filter(Boolean)
    .join(separator);
  if (description.length <= 4096) return { ...result, description };
  return {
    ...result,
    fields:
      details.length <= 1024
        ? [{ name: XP_KO.compactDetailsLabel, value: details }]
        : fields,
  };
}
