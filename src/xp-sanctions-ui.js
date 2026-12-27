import {
  SlashCommandBuilder,
  MessageFlags,
  EmbedBuilder,
  escapeMarkdown,
} from 'discord.js';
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
    if (['kick', 'ban'].includes(key))
      command.addStringOption((option) =>
        option
          .setName(copy.reason)
          .setDescription(copy.reasonDescription)
          .setRequired(false)
          .setMinLength(1)
          .setMaxLength(500),
      );
    if (key === 'timeout')
      command.addStringOption((option) =>
        option
          .setName(copy.duration)
          .setDescription(copy.durationDescription)
          .setRequired(true)
          .setMaxLength(100),
      );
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
  event.kind === 'timeout'
    ? `${copy.duration}: ${copy.timeoutDuration(event.durationMs)} · ${copy.states[event.state]}\n${copy.timeoutEnd}: ${copy.historyTime(event.timeoutUntil)}`
    : `${copy.amount}: ${event.amount || '—'}${event.state === 'recorded' ? '' : ` · ${copy.states[event.state]}`}\n${copy.reason}: ${escapeMarkdown((copy.systemReasons[event.reason] ?? event.reason).slice(0, 60))}`;

function actionReply(result, reasonProvided) {
  const embed = new EmbedBuilder()
    .setColor(result.state === 'succeeded' ? 0x43b581 : 0xe67e22)
    .setTitle(copy.actionTitle[result.kind][result.state])
    .addFields(
      { name: copy.target, value: `<@${result.userId}>`, inline: true },
      {
        name: copy.processingResult,
        value: copy.states[result.state],
        inline: true,
      },
      {
        name: copy.reason,
        value: reasonProvided ? escapeMarkdown(result.reason) : copy.noReason,
        inline: false,
      },
    );
  if (result.errorCode)
    embed.addFields({
      name: copy.failureReason,
      value: XP_KO.errors[result.errorCode],
    });
  return {
    content: '',
    embeds: [embed.toJSON()],
    allowedMentions: { parse: [] },
  };
}

function timeoutReply(result) {
  const embed = new EmbedBuilder()
    .setColor(result.state === 'succeeded' ? 0x43b581 : 0xe67e22)
    .setTitle(copy.timeoutTitle[result.state])
    .addFields(
      { name: copy.target, value: `<@${result.userId}>`, inline: true },
      {
        name: copy.duration,
        value: copy.timeoutDuration(result.durationMs),
        inline: true,
      },
      {
        name: copy.timeoutEnd,
        value: copy.historyTime(result.timeoutUntil),
        inline: false,
      },
    );
  if (result.errorCode)
    embed.addFields({
      name: copy.processingResult,
      value: XP_KO.errors[result.errorCode],
    });
  return {
    content: '',
    embeds: [embed.toJSON()],
    allowedMentions: { parse: [] },
  };
}

function checkReply(result, checkedAt) {
  const embed = new EmbedBuilder()
    .setColor(0x43b581)
    .setTitle(copy.checkTitle)
    .setDescription(
      [
        copy.automaticPolicy(result.banThreshold),
        result.items.length ? copy.recentHistory : copy.noHistory,
      ].join('\n'),
    )
    .addFields(
      { name: copy.target, value: `<@${result.userId}>`, inline: true },
      {
        name: copy.currentWarning,
        value: copy.checkedCount(result.count, result.banThreshold),
        inline: true,
      },
      ...(result.verbalCount === undefined
        ? []
        : [
            {
              name: copy.currentVerbalWarning,
              value: copy.checkedCount(result.verbalCount, 0),
              inline: false,
            },
          ]),
      ...result.items.map((event) => ({
        name: `${event.warningType === 'verbal' ? copy.verbalKind[event.kind] : copy.kind[event.kind]} · ${copy.historyTime(event.createdAt)}`,
        value: eventLine(event),
        inline: false,
      })),
    )
    .setFooter({ text: copy.checkedAt(checkedAt) });
  return {
    content: '',
    embeds: [embed.toJSON()],
    allowedMentions: { parse: [] },
  };
}

function warningReply(result, threshold) {
  const verbal = result.warningType === 'verbal';
  const embed = new EmbedBuilder()
    .setColor(0x43b581)
    .setTitle(copy.grantedTitle[result.warningType])
    .addFields(
      { name: copy.target, value: `<@${result.userId}>`, inline: true },
      {
        name: verbal ? copy.currentVerbalWarning : copy.currentWarning,
        value: copy.grantedCount(
          result.countAfter,
          result.amount,
          verbal ? 0 : threshold,
        ),
        inline: true,
      },
      {
        name: copy.reason,
        value: escapeMarkdown(result.reason),
        inline: false,
      },
    );
  if (result.automatic)
    embed.addFields({
      name: copy.processingResult,
      value: copy.autoResult(result.automatic),
    });
  if (verbal || !threshold)
    embed.setFooter({
      text: verbal ? copy.verbalWarningHelp : copy.automaticDisabled,
    });
  return {
    content: '',
    embeds: [embed.toJSON()],
    allowedMentions: { parse: [] },
  };
}

export async function handleSanctionInteraction(
  service,
  interaction,
  tracker,
  isStopping,
) {
  const command = Object.keys(copy.commands).find(
    (key) => copy.commands[key] === interaction.commandName,
  );
  let recordedWarningType;
  let recordedTimeout = false;
  let recordedAction = false;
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
    const moderationReason = ['kick', 'ban'].includes(command)
      ? interaction.options.getString(copy.reason)
      : null;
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
      ...(command === 'timeout'
        ? { duration: interaction.options.getString(copy.duration, true) }
        : {}),
      ...(['kick', 'ban'].includes(command)
        ? { reason: moderationReason }
        : {}),
    });
    if (command === 'warn') {
      recordedWarningType = result.warningType;
      await interaction.editReply(
        warningReply(result, service.settings().value.banThreshold),
      );
      return;
    }
    if (command === 'check') {
      await interaction.editReply(checkReply(result, service.e.clock()));
      return;
    }
    if (command === 'timeout') {
      recordedTimeout = true;
      await interaction.editReply(timeoutReply(result));
      return;
    }
    if (['kick', 'ban'].includes(command)) {
      recordedAction = true;
      await interaction.editReply(
        actionReply(result, typeof moderationReason === 'string'),
      );
      return;
    }
    let content = copy.result(result, command);
    if (result.automatic) content += `\n${copy.autoResult(result.automatic)}`;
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
    const failure = XP_KO.errors[error.code] ?? XP_KO.errors.SANCTION_FAILED;
    const content = recordedWarningType
      ? `${copy.grantDisplayFailed[recordedWarningType]}\n${failure}`
      : recordedTimeout
        ? `${copy.timeoutDisplayFailed}\n${failure}`
        : recordedAction
          ? `${copy.actionDisplayFailed}\n${failure}`
          : failure;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({
        content,
        embeds: [],
        allowedMentions: { parse: [] },
      });
    } else {
      await interaction.reply({
        content,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }
  }
}
