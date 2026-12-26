import { SlashCommandBuilder, MessageFlags, escapeMarkdown } from 'discord.js';
import { XpError } from './xp-errors.js';
import { XP_KO } from './xp-locale-ko.js';
import { assertXpDiscordEpoch } from './xp-data-epoch.js';
import { recordXpDiagnostic } from './xp-audit.js';

const copy = XP_KO.sanctions;
export function sanctionCommands() {
  return Object.entries(copy.commands).map(([key, name]) => {
    const command = new SlashCommandBuilder()
      .setName(name)
      .setDescription(copy.descriptions[key]);
    command.addUserOption((option) =>
      option
        .setName(copy.target)
        .setDescription(copy.targetDescription)
        .setRequired(key !== 'check'),
    );
    if (['warn', 'deduct'].includes(key)) {
      command.addIntegerOption((option) =>
        option
          .setName(copy.amount)
          .setDescription(copy.amountDescription)
          .setRequired(true)
          .setMinValue(1)
          .setMaxValue(1000),
      );
      command.addStringOption((option) =>
        option
          .setName(copy.reason)
          .setDescription(copy.reasonDescription)
          .setRequired(true)
          .setMaxLength(500),
      );
      command.addStringOption((option) =>
        option
          .setName(copy.warningType)
          .setDescription(copy.warningTypeDescription)
          .addChoices(
            { name: copy.warningTypes.warn, value: 'warn' },
            { name: copy.warningTypes.verbal, value: 'verbal' },
          ),
      );
    }
    return command.toJSON();
  });
}

export function isSanctionInteraction(interaction) {
  return (
    interaction.isChatInputCommand?.() &&
    Object.values(copy.commands).includes(interaction.commandName)
  );
}

const eventLine = (event) =>
  `${event.warningType === 'verbal' ? copy.verbalKind[event.kind] : copy.kind[event.kind]} · ${event.amount || '—'} · ${escapeMarkdown((copy.systemReasons[event.reason] ?? event.reason).slice(0, 60))} · ${copy.states[event.state]}`;
export async function handleSanctionInteraction(
  service,
  interaction,
  tracker,
  isStopping,
) {
  const command = Object.keys(copy.commands).find(
    (key) => copy.commands[key] === interaction.commandName,
  );
  try {
    await interaction.deferReply(
      command === 'check' ? { flags: MessageFlags.Ephemeral } : {},
    );
    if (
      isStopping() ||
      !tracker.active ||
      interaction.guildId !== service.e.guildId
    ) {
      throw new XpError('UNAVAILABLE');
    }
    assertXpDiscordEpoch(service.db, service.e.guildId, interaction);
    const actor = await service.e.trusted(interaction.user.id);
    const result = await service.execute(command, actor, {
      userId:
        interaction.options.getUser(copy.target)?.id ?? interaction.user.id,
      requestId: interaction.id,
      ...(['warn', 'deduct'].includes(command)
        ? {
            amount: interaction.options.getInteger(copy.amount, true),
            reason: interaction.options.getString(copy.reason, true),
            warningType:
              interaction.options.getString(copy.warningType) ?? 'warn',
          }
        : {}),
    });
    let content;
    if (command === 'check') {
      content = [
        copy.checkResult(
          result.userId,
          result.count,
          result.banThreshold,
          result.verbalCount,
        ),
        ...(result.items.length
          ? [copy.recentHistory, ...result.items.map(eventLine)]
          : [copy.noHistory]),
      ].join('\n');
    } else {
      content = copy.result(result, command);
      if (result.automatic) content += `\n${copy.autoResult(result.automatic)}`;
    }
    await interaction.editReply({
      content: content.slice(0, 2000),
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    recordXpDiagnostic(
      service.e.store,
      service.e.guildId,
      {
        source: 'sanctions',
        code: error.code ?? 'SANCTION_FAILED',
        level: 'error',
        actorId: interaction.user.id,
        interactionId: interaction.id,
      },
      error,
    );
    const content = XP_KO.errors[error.code] ?? XP_KO.errors.SANCTION_FAILED;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content, allowedMentions: { parse: [] } });
    } else {
      await interaction.reply({
        content,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }
  }
}
