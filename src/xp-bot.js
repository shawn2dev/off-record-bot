import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  Client,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  escapeMarkdown,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Options,
  REST,
  Routes,
  SlashCommandBuilder,
} from 'discord.js';
import { XpStore } from './xp-store.js';
import {
  assertXpMigrationReady,
  assertXpDiscordEpoch,
} from './xp-data-epoch.js';
import { XpTracker } from './xp-tracker.js';
import { createAutoReplier } from './xp-auto-replies.js';
import { XP_KO } from './xp-locale-ko.js';
import {
  attendanceEmbedColor,
  attendanceImage,
  attendancePhase,
} from './xp-attendance-image.js';
import { compactXpEmbed, gameRecordFields } from './xp-embed.js';
import {
  gameAnimationFramesAsync,
  uploadedSlotAttachment,
} from './xp-game-ui.js';
import {
  GAME_ANIMATION_INTERVAL_MS,
  CASINO_BAN_ROLE_ID,
  SLOT_ANIMATION_FRAME_COUNT,
  XP_PVP_GAMES,
  XP_GAMES,
} from './xp-games.js';
import { WHEEL_ANIMATION_MS } from './xp-wheel-image.js';
import { XpError } from './xp-errors.js';
import { XpCommandQueue } from './xp-command-queue.js';
import { recordXpDiagnostic } from './xp-audit.js';
import { isQuizInteraction, quizCommand } from './xp-quiz.js';
import {
  personalRoleCommand,
  isPersonalRoleInteraction,
  handlePersonalRoleInteraction,
} from './xp-personal-roles-ui.js';
import {
  sanctionCommands,
  isSanctionInteraction,
  handleSanctionInteraction,
} from './xp-sanctions-ui.js';
import { XpEconomy } from './xp-economy.js';
import {
  XpProfile,
  parseProfileButton,
  profileGiftsReply,
} from './xp-profile.js';
import {
  createXpDiscord,
  createXpGuildAdmin,
  normalizeDiscordMember,
} from './xp-discord.js';
import { activeXpGuild, XpGuildControl } from './xp-guild-control.js';
import {
  economyCommands,
  economyReply,
  gameRecordsReply,
  isEconomyCommand,
} from './xp-economy-ui.js';
import { readXpApiConfig, startXpApi } from './xp-api.js';
import { readXpOwnerId } from './xp-settings.js';
import { XP_OWNER_ID } from './xp-settings.js';
import {
  isRpsInteraction,
  parseRpsButton,
  handleRpsInteraction,
} from './xp-rps-ui.js';
import { XpHosting, recoverHostingRestore } from './xp-hosting.js';
import { editFinalXpReply, isTransientReplyError } from './xp-replies.js';
import {
  withXpLogSource,
  setXpLogSourceVisibility,
  captureXpLogMessage,
} from './xp-logs.js';

const rankingKinds = ['xp', 'total', 'streak'];

export function xpRankingButtons() {
  const labels = [
    XP_KO.xpRankingButton,
    XP_KO.attendanceTotalButton,
    XP_KO.attendanceStreakButton,
  ];
  return [
    new ActionRowBuilder()
      .addComponents(
        rankingKinds.map((kind, index) =>
          new ButtonBuilder()
            .setCustomId(`xp:ranking:${kind}`)
            .setLabel(labels[index])
            .setStyle(ButtonStyle.Secondary),
        ),
      )
      .toJSON(),
  ];
}

export function xpRankingReply(store, guildId, userId, kind, timestamp) {
  if (!rankingKinds.includes(kind)) throw new XpError('INVALID_RANKING');
  const embed = new EmbedBuilder().setColor(0x24805a);
  if (kind === 'xp') {
    const members = store.leaderboard(guildId);
    const profile = store.profile(guildId, userId);
    embed
      .setTitle(XP_KO.leaderboardTitle)
      .setDescription(
        members.map(XP_KO.leaderboardEntry).join('\n') ||
          XP_KO.emptyLeaderboard,
      )
      .addFields({
        name: XP_KO.ownRankLabel,
        value:
          profile.rank === null
            ? XP_KO.unranked
            : XP_KO.rankValue(profile.rank),
      });
  } else {
    const members = store.attendanceLeaderboard(guildId, kind, timestamp);
    const profile = store.attendanceProfile(guildId, userId, timestamp);
    const rank = kind === 'total' ? profile.totalRank : profile.streakRank;
    embed
      .setTitle(
        kind === 'total'
          ? XP_KO.attendanceTotalTitle
          : XP_KO.attendanceStreakTitle,
      )
      .setDescription(
        members
          .map((member) => XP_KO.attendanceEntry(member, kind))
          .join('\n') || XP_KO.emptyLeaderboard,
      )
      .addFields({
        name: XP_KO.ownRankLabel,
        value: rank === null ? XP_KO.unranked : XP_KO.rankValue(rank),
      });
  }
  return {
    embeds: [compactXpEmbed(embed.toJSON(), { separator: '\n\n' })],
    components: xpRankingButtons(),
    allowedMentions: { parse: [] },
  };
}

export function readXpConfig(environment = process.env) {
  const token = environment.XP_DISCORD_TOKEN;
  if (!token || token === 'replace-me')
    throw new Error('Set XP_DISCORD_TOKEN.');
  for (const name of ['XP_APPLICATION_ID', 'XP_GUILD_ID']) {
    if (!/^\d{17,20}$/.test(environment[name] ?? ''))
      throw new Error(`Set a valid ${name}.`);
  }
  readXpOwnerId(environment);
  const nicknamePaused = environment.XP_NICKNAME_PAUSED ?? 'false';
  if (!['true', 'false'].includes(nicknamePaused))
    throw new Error('XP_NICKNAME_PAUSED must be true or false.');
  return {
    token,
    applicationId: environment.XP_APPLICATION_ID,
    guildId: environment.XP_GUILD_ID,
    databasePath: environment.XP_DATABASE_PATH || 'storage/xp.sqlite',
    nicknamePaused: nicknamePaused === 'true',
  };
}

export function xpCommands({ quizEnabled = false } = {}) {
  const profile = new SlashCommandBuilder()
    .setName(XP_KO.profileCommand)
    .setDescription(XP_KO.profileDescription);
  profile.addUserOption((option) =>
    option
      .setName(XP_KO.memberOption)
      .setDescription(XP_KO.profileViewMemberDescription),
  );
  profile.addIntegerOption((option) =>
    option
      .setName(XP_KO.profileTargetOption)
      .setDescription(XP_KO.profileTargetDescription)
      .setMinValue(0)
      .setMaxValue(Number.MAX_SAFE_INTEGER),
  );
  profile.addIntegerOption((option) =>
    option
      .setName(XP_KO.daysOption)
      .setDescription(XP_KO.profileDaysDescription)
      .setMinValue(1)
      .setMaxValue(30),
  );
  const leaderboard = new SlashCommandBuilder()
    .setName(XP_KO.leaderboardCommand)
    .setDescription(XP_KO.leaderboardDescription);
  const stats = new SlashCommandBuilder()
    .setName(XP_KO.statsCommand)
    .setDescription(XP_KO.statsDescription);
  stats.addIntegerOption((option) =>
    option
      .setName(XP_KO.daysOption)
      .setDescription(XP_KO.daysDescription)
      .setMinValue(1)
      .setMaxValue(30),
  );
  stats.addUserOption((option) =>
    option
      .setName(XP_KO.memberOption)
      .setDescription(XP_KO.statsMemberDescription),
  );
  stats.addBooleanOption((option) =>
    option
      .setName(XP_KO.statsAllOption)
      .setDescription(XP_KO.statsAllDescription),
  );
  const attendance = new SlashCommandBuilder()
    .setName(XP_KO.attendanceCommand)
    .setDescription(XP_KO.attendanceDescription);
  return [
    ...[profile, leaderboard, stats, attendance].map((command) =>
      command.toJSON(),
    ),
    ...economyCommands(),
    personalRoleCommand(),
    ...sanctionCommands(),
    ...(quizEnabled ? [quizCommand()] : []),
  ];
}

export function xpReply(store, interaction, timestamp) {
  const guildId = interaction.guildId;
  const userName = (user) => {
    const member =
      user.id === interaction.user.id
        ? interaction.member
        : interaction.options.getMember?.(XP_KO.memberOption);
    if (member)
      return (
        member.nickname ??
        member.nick ??
        member.displayName ??
        user.globalName ??
        user.username
      );
    return (
      store.memberNames(guildId, [user.id])[user.id] ??
      user.globalName ??
      user.username
    );
  };
  const embed = new EmbedBuilder().setColor(0x24805a);
  if (interaction.commandName === XP_KO.rankCommand) {
    const user =
      interaction.options.getUser(XP_KO.memberOption) ?? interaction.user;
    const profile = store.profile(guildId, user.id);
    embed.setTitle(XP_KO.profileTitle(userName(user))).addFields(
      { name: XP_KO.xpLabel, value: XP_KO.xpValue(profile.xp), inline: true },
      {
        name: XP_KO.levelLabel,
        value: XP_KO.numberValue(profile.level),
        inline: true,
      },
      {
        name: XP_KO.rankLabel,
        value:
          profile.rank === null
            ? XP_KO.unranked
            : XP_KO.rankValue(profile.rank),
        inline: true,
      },
      {
        name: XP_KO.nextLevelLabel,
        value: XP_KO.remainingXp(profile.remainingXp),
        inline: true,
      },
      {
        name: XP_KO.messagesLabel,
        value: XP_KO.numberValue(profile.messages),
        inline: true,
      },
      {
        name: XP_KO.voiceLabel,
        value: XP_KO.voiceTime(profile.voiceMs),
        inline: true,
      },
    );
  } else if (interaction.commandName === XP_KO.levelCommand) {
    const user =
      interaction.options.getUser(XP_KO.memberOption) ?? interaction.user;
    const target = store.levelTarget(
      guildId,
      user.id,
      interaction.options.getInteger(XP_KO.levelTargetOption),
    );
    embed
      .setTitle(XP_KO.levelTargetTitle(userName(user)))
      .setDescription(
        [
          XP_KO.levelTargetGauge(target),
          ...(target.completed ? [XP_KO.levelTargetCompleted] : []),
        ].join('\n'),
      )
      .addFields(
        {
          name: XP_KO.levelCurrentXpLabel,
          value: XP_KO.xpValue(target.currentXp),
        },
        {
          name: XP_KO.levelTargetXpLabel,
          value: XP_KO.xpValue(target.targetXp),
        },
        {
          name: XP_KO.levelRemainingXpLabel,
          value: XP_KO.xpValue(target.remainingXp),
        },
        {
          name: XP_KO.levelProgressLabel,
          value: XP_KO.levelTargetPercent(target),
        },
      )
      .setFooter({
        text: XP_KO.levelTipsText(store.levelTips(guildId, user.id, timestamp)),
      });
  } else if (interaction.commandName === XP_KO.leaderboardCommand) {
    return xpRankingReply(store, guildId, interaction.user.id, 'xp', timestamp);
  } else if (interaction.commandName === XP_KO.statsCommand) {
    const selectedDays = interaction.options.getInteger(XP_KO.daysOption);
    const all = interaction.options.getBoolean?.(XP_KO.statsAllOption);
    if (all && selectedDays !== null)
      throw new XpError('INVALID_STATS_OPTIONS');
    const days = all ? null : (selectedDays ?? 7);
    const user = interaction.options.getUser(XP_KO.memberOption);
    const stats = store.stats(guildId, user?.id, days, timestamp);
    embed
      .setTitle(
        XP_KO.statsTitle(user ? userName(user) : XP_KO.serverName, days),
      )
      .addFields(
        {
          name: XP_KO.messagesLabel,
          value: XP_KO.numberValue(stats.messages),
          inline: true,
        },
        {
          name: XP_KO.voiceLabel,
          value: XP_KO.voiceTime(stats.voiceMs),
          inline: true,
        },
        {
          name: XP_KO.earnedXpLabel,
          value: XP_KO.xpValue(stats.earnedXp),
          inline: true,
        },
        {
          name: XP_KO.participantsLabel,
          value: XP_KO.numberValue(stats.participants),
          inline: true,
        },
      );
    if (!user) {
      const records = store.gameRecords(
        guildId,
        null,
        days === null ? null : { days, timestamp },
      );
      return {
        embeds: [
          {
            ...compactXpEmbed(embed.toJSON()),
            fields: gameRecordFields(records),
            footer: {
              text:
                days === null ? XP_KO.historyHelp : XP_KO.statsGameRecordsHelp,
            },
          },
        ],
        allowedMentions: { parse: [] },
      };
    }
  } else if (interaction.commandName === XP_KO.attendanceCommand) {
    const result = store.checkIn(guildId, interaction.user.id, timestamp);
    const calendar = store.attendanceCalendar(
      guildId,
      interaction.user.id,
      timestamp,
    );
    const phase = attendancePhase(timestamp);
    embed
      .setColor(attendanceEmbedColor(phase))
      .setTitle(XP_KO.attendanceTitle)
      .addFields(
        {
          name: XP_KO.attendanceTotalLabel,
          value: XP_KO.attendanceCount(result.total, result.totalRank),
          inline: true,
        },
        {
          name: XP_KO.attendanceStreakLabel,
          value: XP_KO.attendanceCount(result.streak, result.streakRank),
          inline: true,
        },
      );
    embed.setImage('attachment://attendance.png');
    return {
      content: result.awarded
        ? XP_KO.attendanceAward(result.rewardXp)
        : XP_KO.attendanceAlready,
      embeds: [compactXpEmbed(embed.toJSON())],
      files: [
        {
          attachment: attendanceImage({
            ...calendar,
            streak: result.streak,
            total: result.total,
            phase,
          }),
          name: 'attendance.png',
        },
      ],
      components: xpRankingButtons(),
      allowedMentions: { parse: [] },
    };
  } else {
    throw new Error('Unknown XP command.');
  }
  return {
    embeds: [compactXpEmbed(embed.toJSON())],
    allowedMentions: { parse: [] },
  };
}

export function handleXpInteraction(
  interaction,
  store,
  tracker,
  isStopping = () => false,
  economy = null,
  runtimeContext = () => ({}),
  profile = null,
  commandQueue = null,
) {
  return withXpLogSource(interaction, () =>
    executeXpInteraction(
      interaction,
      store,
      tracker,
      isStopping,
      economy,
      runtimeContext,
      profile,
      commandQueue,
    ),
  );
}

async function executeXpInteraction(
  interaction,
  store,
  tracker,
  isStopping = () => false,
  economy = null,
  runtimeContext = () => ({}),
  profile = null,
  commandQueue = null,
) {
  const startedAt = Date.now();
  if (isSanctionInteraction(interaction)) {
    setXpLogSourceVisibility(
      interaction.commandName !== XP_KO.sanctions.commands.check,
    );
    if (!economy) {
      await interaction.reply({
        content: XP_KO.errors.UNAVAILABLE,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    return handleSanctionInteraction(
      economy.sanctions,
      interaction,
      tracker,
      isStopping,
    );
  }
  if (isPersonalRoleInteraction(interaction)) {
    setXpLogSourceVisibility(true);
    if (!economy) {
      await interaction.reply({
        content: XP_KO.errors.UNAVAILABLE,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    return handlePersonalRoleInteraction(
      economy.personalRoles,
      interaction,
      tracker,
      isStopping,
    );
  }
  if (isQuizInteraction(interaction)) {
    setXpLogSourceVisibility(false);
    if (!economy) {
      await interaction.reply({
        content: XP_KO.errors.QUIZ_UNAVAILABLE,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    return economy.quiz.handle(interaction, tracker, isStopping);
  }
  const traceId = interaction.id ?? randomUUID();
  const isCommand = interaction.isChatInputCommand();
  const isRankingButton =
    interaction.isButton?.() &&
    /^xp:ranking:(xp|total|streak)$/.test(interaction.customId);
  const isProfileButton =
    interaction.isButton?.() && interaction.customId?.startsWith('xp:profile:');
  const updateGiftPage =
    isProfileButton &&
    (interaction.customId.startsWith('xp:profile:gifts-page:') ||
      (interaction.customId.startsWith('xp:profile:gifts:') &&
        interaction.message?.embeds?.some(
          (embed) => embed.title === XP_KO.profileGiftsTitle,
        )));
  const isEconomyComponent =
    interaction.customId?.startsWith('xe:') &&
    (interaction.isButton?.() || interaction.isStringSelectMenu?.());
  const isShopComponent =
    isEconomyComponent &&
    /^xe:(page|select|buy|confirm|cancel):/.test(interaction.customId);
  const isShopInteraction =
    isShopComponent ||
    (isCommand && interaction.commandName === XP_KO.shopCommand);
  const updateShop =
    (isShopComponent ||
      (isEconomyComponent && interaction.customId.startsWith('xe:casino:'))) &&
    interaction.customId.split(':')[2] === interaction.user.id &&
    interaction.message?.flags?.has(MessageFlags.Ephemeral);
  const gameCommand =
    isCommand &&
    XP_GAMES.find(
      (game) => XP_KO.games[game].command === interaction.commandName,
    );
  const rpsButton = parseRpsButton(interaction.customId);
  const disabledGame = Boolean(
    (gameCommand || isRpsInteraction(interaction)) &&
    !store.settings(tracker.guildId, 'games').value[gameCommand || 'rps']
      .enabled,
  );
  const privateGameComponent = Boolean(
    isEconomyComponent &&
    /^xe:(p:|rps:|slot-table:|wheel-table:)/.test(interaction.customId) &&
    interaction.message?.flags?.has(MessageFlags.Ephemeral),
  );
  const updateRps = Boolean(
    rpsButton?.userId === interaction.user.id &&
    (!disabledGame || privateGameComponent),
  );
  const updatePrivatePvp =
    privateGameComponent && /^xe:p:/.test(interaction.customId);
  const heavyCommand = Boolean(
    gameCommand ||
    (isCommand &&
      [XP_KO.profileCommand, XP_KO.attendanceCommand].includes(
        interaction.commandName,
      )) ||
    /^xe:(rps:|p:(select|join|decide):|slot-table:)/.test(
      interaction.customId ?? '',
    ),
  );
  if (!isCommand && !isRankingButton && !isProfileButton && !isEconomyComponent)
    return;
  interaction.xpFinalResponse = false;
  let reconcileReply = false;
  let queuePlaceholder = false;
  const prepareReply = (response) =>
    queuePlaceholder &&
    typeof response === 'object' &&
    response.content === undefined
      ? { content: '', ...response }
      : response;
  const finalReply = async (response, { error = false } = {}) => {
    interaction.xpFinalResponse = true;
    const message =
      (updateGiftPage || updateRps || updatePrivatePvp) && error
        ? await interaction.followUp({
            ...(typeof response === 'string'
              ? { content: response }
              : response),
            flags: MessageFlags.Ephemeral,
          })
        : await editFinalXpReply(interaction, prepareReply(response), {
            reconcile: reconcileReply,
            onRetry: (error, attempt) =>
              diagnostic(
                { code: 'REPLY_RETRY', level: 'notice', attempt },
                error,
              ),
          });
    captureXpLogMessage(message);
    return message;
  };
  let phase = 'acknowledgement';
  let acknowledgementMs;
  let acknowledgementAgeMs;
  let outcome = 'COMPLETED';
  let outcomeLevel = 'info';
  let recorded = false;
  const diagnostic = (context, error) =>
    recordXpDiagnostic(
      store,
      tracker.guildId,
      {
        ...runtimeContext(),
        source: 'interaction',
        traceId,
        actorId: interaction.user.id,
        interactionId: interaction.id,
        channelId: interaction.channelId,
        command: isCommand ? interaction.commandName : undefined,
        component: isCommand ? undefined : interaction.customId?.split(':')[0],
        componentAction: isCommand
          ? undefined
          : interaction.customId?.split(':')[1],
        elapsedMs: Date.now() - startedAt,
        interactionAgeMs: Number.isFinite(interaction.createdTimestamp)
          ? Date.now() - interaction.createdTimestamp
          : undefined,
        receivedAt: startedAt,
        acknowledgementMs,
        acknowledgementAgeMs,
        phase,
        deferred: interaction.deferred === true,
        replied: interaction.replied === true,
        trackingActive: tracker.active === true,
        stopping: isStopping(),
        ...context,
      },
      error,
    );
  if (isStopping()) {
    diagnostic({ code: 'STOPPING', level: 'notice' });
    return;
  }
  let settledGame = null;
  let gameReplySent = false;
  let releaseCommand;
  try {
    const ephemeral =
      disabledGame ||
      privateGameComponent ||
      Boolean(rpsButton && rpsButton.userId !== interaction.user.id) ||
      interaction.ephemeral === true ||
      isShopInteraction ||
      (isCommand &&
        interaction.commandName === XP_KO.casinoBanCommand &&
        interaction.options.getString(XP_KO.casinoActionOption) ===
          'release') ||
      interaction.customId?.startsWith('xe:casino:') ||
      interaction.customId?.startsWith('xe:p:') ||
      (isCommand &&
        XP_PVP_GAMES.some(
          (game) => XP_KO.games[game].command === interaction.commandName,
        )) ||
      /^xe:r(join|draw):/.test(interaction.customId ?? '');
    setXpLogSourceVisibility(Boolean(ephemeral));
    const acknowledgeHere = !interaction.deferred && !interaction.replied;
    if (acknowledgeHere) {
      if (updateShop || updateGiftPage || updateRps || updatePrivatePvp)
        await interaction.deferUpdate();
      else
        await interaction.deferReply(
          ephemeral ? { flags: MessageFlags.Ephemeral } : undefined,
        );
    }
    if (acknowledgeHere) {
      acknowledgementMs = Date.now() - startedAt;
      acknowledgementAgeMs = Number.isFinite(interaction.createdTimestamp)
        ? Date.now() - interaction.createdTimestamp
        : acknowledgementMs;
    }
    phase = 'execute';
    if (isStopping()) {
      outcome = 'STOPPING';
      outcomeLevel = 'notice';
      return;
    }
    if (interaction.guildId !== tracker.guildId || !tracker.active) {
      outcome = 'TRACKING_UNAVAILABLE';
      outcomeLevel = 'warning';
      phase = 'unavailable-reply';
      await finalReply(XP_KO.trackingUnavailable, { error: true });
      return;
    }
    assertXpDiscordEpoch(store.database, tracker.guildId, interaction);
    if (disabledGame && interaction.user.id !== XP_OWNER_ID)
      throw new XpError('DISABLED');
    if (commandQueue && heavyCommand) {
      phase = 'queue';
      releaseCommand = await commandQueue.acquire({
        onWait: async () => {
          if (
            !(updateShop || updateGiftPage || updateRps || updatePrivatePvp)
          ) {
            // The first follow-up after deferReply otherwise inherits its visibility.
            await interaction.editReply({
              content: XP_KO.commandQueueProcessing,
              allowedMentions: { parse: [] },
            });
            queuePlaceholder = true;
          }
          await interaction.followUp({
            content: XP_KO.commandQueueWaiting,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
        },
        onWaitError: (error) =>
          diagnostic(
            { code: 'COMMAND_QUEUE_NOTICE_FAILED', level: 'warning' },
            error,
          ),
      });
      if (isStopping()) throw new XpError('COMMAND_QUEUE_CLOSED');
      if (interaction.guildId !== tracker.guildId || !tracker.active)
        throw new XpError('UNAVAILABLE');
      assertXpDiscordEpoch(store.database, tracker.guildId, interaction);
      if (
        gameCommand &&
        !store.settings(tracker.guildId, 'games').value[gameCommand].enabled !==
          disabledGame
      )
        throw new XpError('COMMAND_QUEUE_CHANGED');
      phase = 'execute';
    }
    const timestamp = Date.now();
    if (economy && isRpsInteraction(interaction)) {
      await handleRpsInteraction(economy, interaction, {
        images: profile,
        reply: finalReply,
      });
      return;
    }
    if (
      economy &&
      (isEconomyComponent || isEconomyCommand(interaction.commandName))
    ) {
      const response = await economyReply(economy, interaction, {
        onGame: async (result, signal) => {
          let stage = 'render';
          try {
            for (const frame of await gameAnimationFramesAsync(result, {
              signal,
            })) {
              if (isStopping() || signal.aborted) return false;
              stage = 'upload';
              const message = await interaction.editReply(prepareReply(frame));
              if (result.game === 'slots') {
                stage = 'acknowledgement';
                uploadedSlotAttachment(result, message);
              }
              stage = 'wait';
              await delay(
                result.game === 'slots'
                  ? GAME_ANIMATION_INTERVAL_MS * SLOT_ANIMATION_FRAME_COUNT
                  : WHEEL_ANIMATION_MS,
                undefined,
                { signal },
              );
            }
            return true;
          } catch (error) {
            if (stage === 'upload' && isTransientReplyError(error))
              reconcileReply = true;
            outcome = 'ANIMATION_INTERRUPTED';
            outcomeLevel = 'warning';
            diagnostic(
              {
                source: 'game',
                code: outcome,
                level: outcomeLevel,
                phase: stage,
                game: result.game,
              },
              error,
            );
            return false;
          }
        },
        onGameReply: async (response, result) => {
          phase = 'result-reply';
          settledGame = result;
          if (!isStopping()) {
            await finalReply(response);
            gameReplySent = true;
          }
        },
      });
      if (!isStopping() && !gameReplySent) {
        phase = 'reply';
        await finalReply(response);
      }
      return;
    }
    if (economy) await economy.trusted(interaction.user.id);
    if (
      isCommand ||
      isProfileButton ||
      interaction.customId === 'xp:ranking:xp'
    ) {
      tracker.checkpoint(timestamp);
    }
    phase = 'reply';
    if (isCommand && interaction.commandName === XP_KO.profileCommand) {
      if (!profile) throw new XpError('PROFILE_UNAVAILABLE');
      await finalReply(await profile.reply(interaction, timestamp));
      return;
    }
    if (isProfileButton) {
      const selected = parseProfileButton(interaction.customId);
      if (selected.action === 'games' || selected.action === 'period-games') {
        if (!economy) throw new XpError('PROFILE_UNAVAILABLE');
        const days = selected.action === 'period-games' ? selected.days : null;
        await finalReply(
          gameRecordsReply(
            await economy.execute('game.records', interaction.user.id, {
              userId: selected.userId,
              ...(days === null ? {} : { days }),
            }),
            selected.userId,
            days,
          ),
        );
      } else if (
        selected.action === 'gifts' ||
        selected.action === 'gifts-page'
      ) {
        await finalReply(
          profileGiftsReply(
            store,
            interaction.guildId,
            selected.userId,
            selected.page,
          ),
        );
      } else if (selected.action === 'ranking') {
        await finalReply(
          xpRankingReply(
            store,
            interaction.guildId,
            interaction.user.id,
            'xp',
            timestamp,
          ),
        );
      } else {
        await finalReply(
          xpReply(
            store,
            {
              guildId: interaction.guildId,
              user: interaction.user,
              commandName: XP_KO.statsCommand,
              options: {
                getInteger: () => selected.days,
                getBoolean: () => false,
                getUser: () => null,
              },
            },
            timestamp,
          ),
        );
      }
      return;
    }
    await finalReply(
      isRankingButton
        ? xpRankingReply(
            store,
            interaction.guildId,
            interaction.user.id,
            interaction.customId.slice('xp:ranking:'.length),
            timestamp,
          )
        : xpReply(store, interaction, timestamp),
    );
  } catch (error) {
    const primary = diagnostic({}, error);
    recorded = true;
    if (error.code === 'REPLY_DELIVERY_FAILED') throw error;
    if (
      !isStopping() ||
      [
        'COMMAND_QUEUE_CLOSED',
        'COMMAND_QUEUE_TIMEOUT',
        'COMMAND_QUEUE_FULL',
      ].includes(error.code)
    ) {
      const response = {
        content: settledGame
          ? `${XP_KO.gameAnimationInterrupted}\n${XP_KO.gameCompactResult({
              ...settledGame,
              outcomeLabel: escapeMarkdown(
                settledGame.display?.items.find(
                  (item) => item.id === settledGame.outcome,
                )?.name ??
                  XP_KO.gameOutcomes[settledGame.outcome] ??
                  settledGame.outcome,
              ),
            })}`
          : error instanceof XpError
            ? (XP_KO.errors[error.code] ?? XP_KO.commandFailure)
            : XP_KO.commandFailure,
        ...(settledGame
          ? {
              embeds: [],
              components: [],
              attachments: [],
              allowedMentions: { parse: [] },
            }
          : {}),
      };
      await (
        interaction.deferred
          ? finalReply(response, { error: true })
          : interaction.reply(
              isShopInteraction || updateGiftPage
                ? { ...response, flags: MessageFlags.Ephemeral }
                : response,
            )
      ).catch((replyError) =>
        diagnostic(
          {
            code: 'ERROR_RESPONSE_FAILED',
            level: 'error',
            phase: 'error-reply',
            relatedAuditId: primary.id,
          },
          replyError,
        ),
      );
    }
  } finally {
    releaseCommand?.();
    if (!recorded)
      diagnostic({
        code:
          acknowledgementAgeMs >= 2500 && outcome === 'COMPLETED'
            ? 'SLOW_ACKNOWLEDGEMENT'
            : outcome,
        level:
          acknowledgementAgeMs >= 2500 && outcomeLevel === 'info'
            ? 'warning'
            : outcomeLevel,
      });
  }
}

export async function run() {
  const initial = readXpConfig();
  if (process.argv.includes('--check-config')) {
    readXpApiConfig(process.env, initial);
    console.log('XP configuration is valid. No Discord connection was opened.');
    return;
  }
  if (process.argv.includes('--register')) {
    const store = new XpStore(initial.databasePath);
    try {
      const { guildId } = activeXpGuild(store, initial.guildId);
      const rest = new REST({ version: '10' }).setToken(initial.token);
      await rest.put(
        Routes.applicationGuildCommands(initial.applicationId, guildId),
        {
          body: xpCommands({
            quizEnabled: store.settings(guildId, 'quiz').value.enabled,
          }),
        },
      );
    } finally {
      store.close();
    }
    console.log('XP guild commands registered.');
    return;
  }
  let restart;
  recoverHostingRestore(initial.databasePath);
  do {
    const store = new XpStore(initial.databasePath);
    const { guildId } = activeXpGuild(store, initial.guildId);
    // A server change rebuilds every guild-bound service, not just the API setting.
    restart = await runXpRuntime({ ...initial, guildId }, store);
  } while (restart);
}

export async function runXpRuntime(
  config,
  store,
  {
    makeClient = (options) => new Client(options),
    makeApi = startXpApi,
    environment = process.env,
  } = {},
) {
  try {
    assertXpMigrationReady(store.database, config.guildId);
  } catch (error) {
    store.close();
    throw error;
  }
  const apiConfig = readXpApiConfig(environment, config);
  const hosting =
    config.databasePath && config.databasePath !== ':memory:'
      ? new XpHosting({
          databasePath: config.databasePath,
          store,
          guildId: config.guildId,
          applicationId: config.applicationId,
        })
      : null;
  const client = makeClient({
    rest: { timeout: 4000, retries: 0, rejectOnRateLimit: () => true },
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildExpressions,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent,
    ],
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 0,
      ReactionManager: 0,
      PresenceManager: 0,
      GuildMemberManager: {
        maxSize: 100,
        keepOverLimit: (member) =>
          member.id === member.client.user?.id ||
          Boolean(member.voice.channelId),
      },
    }),
    allowedMentions: { parse: [], repliedUser: false },
  });
  const tracker = new XpTracker(store, config.guildId);
  let stopping = false;
  let switching = false;
  let restart = false;
  let restore;
  let resolveStopped;
  const stopped = new Promise((resolve) => {
    resolveStopped = resolve;
  });
  let stopTask;
  const interactions = new Set();
  let initializing = false;
  let generation = 0;
  let timer;
  let workerTimer;
  let api;
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 100 });
  eventLoopDelay.enable();
  const discord = createXpDiscord(client, config.guildId, store);
  const profile = new XpProfile({
    store,
    discord,
    onWarning: (error) =>
      runtimeDiagnostic(
        { code: 'PROFILE_MEDIA_FAILED', level: 'warning' },
        error,
      ),
  });
  const commandQueue = new XpCommandQueue();
  const economyAvailable = () =>
    tracker.active && !stopping && client.isReady();
  const isAvailable = () => economyAvailable() && !switching;
  const economy = new XpEconomy(store, {
    guildId: config.guildId,
    discord,
    isAvailable: economyAvailable,
    nicknamePaused: config.nicknamePaused,
  });
  economy.quiz.requestCommandSync();
  if (config.nicknamePaused)
    console.warn('XP nickname processing is paused by XP_NICKNAME_PAUSED.');
  const guildControl = new XpGuildControl({
    store,
    economy,
    admin: createXpGuildAdmin(client, config.applicationId, store),
    commands: (guildId) =>
      xpCommands({
        quizEnabled: store.settings(guildId, 'quiz').value.enabled,
      }),
    pause: async (drain) => {
      if (hosting?.busy) throw new XpError('HOST_BUSY');
      switching = true;
      commandQueue.cancelPending();
      await drain();
      await Promise.allSettled([...interactions]);
      await economy.idle();
    },
    resume: () => {
      switching = false;
    },
  });
  const stopRuntime = async () => {
    stopping = true;
    commandQueue.close();
    discord.invalidateReadCache();
    clearInterval(timer);
    clearInterval(workerTimer);
    eventLoopDelay.disable();
    try {
      tracker.checkpoint(Date.now());
      tracker.suspend();
    } finally {
      try {
        try {
          await api?.close();
        } finally {
          await Promise.allSettled([...interactions]);
          try {
            await guildControl.running;
            await economy.close();
          } finally {
            await profile.close();
          }
        }
      } finally {
        try {
          try {
            store.close();
          } finally {
            await client.destroy();
          }
        } finally {
          process.removeListener('SIGTERM', signalStop);
          process.removeListener('SIGINT', signalStop);
        }
      }
    }
    if (restore) await hosting.install(restore);
  };
  const stop = () => {
    stopTask ??= stopRuntime().then(
      () => resolveStopped(restart),
      (error) => {
        resolveStopped(false);
        throw error;
      },
    );
    return stopTask;
  };
  const runtimeDiagnostic = (context, error) =>
    recordXpDiagnostic(
      store,
      config.guildId,
      {
        source: 'runtime',
        clientReady: client.isReady(),
        trackingActive: tracker.active,
        stopping,
        switching,
        gatewayPingMs: client.ws?.ping,
        eventLoopDelayMs: eventLoopDelay.max / 1e6,
        ...context,
      },
      error,
    );
  const fail = (error) => {
    runtimeDiagnostic({ code: 'RUNTIME_STOPPED', level: 'error' }, error);
    process.exitCode = 1;
    void stop().catch((caught) =>
      runtimeDiagnostic({ code: 'SHUTDOWN_FAILED', level: 'error' }, caught),
    );
  };
  const protect =
    (action) =>
    (...args) => {
      if (stopping || switching) return;
      try {
        action(...args);
      } catch (error) {
        fail(error);
      }
    };
  const suspend = protect((context = {}) => {
    generation += 1;
    discord.invalidateReadCache();
    tracker.suspend();
    runtimeDiagnostic({
      source: 'gateway',
      code: 'TRACKING_SUSPENDED',
      level: 'warning',
      ...context,
    });
  });
  const bootstrap = async () => {
    if (
      stopping ||
      switching ||
      initializing ||
      tracker.active ||
      !client.isReady()
    )
      return;
    initializing = true;
    discord.invalidateReadCache();
    const currentGeneration = generation;
    try {
      if (client.application.id !== config.applicationId) {
        console.error('XP application ID does not match the bot token.');
        fail();
        return;
      }
      const guild = client.guilds.cache.get(config.guildId);
      if (!guild?.available) throw new Error('Guild is unavailable.');
      const observedAt = Date.now();
      const members = await guild.members.fetch({
        withPresences: false,
        time: 30000,
      });
      if (
        stopping ||
        currentGeneration !== generation ||
        !client.isReady() ||
        !guild.available
      )
        return;
      try {
        store.rememberMemberNames(
          config.guildId,
          [...members.values()].map(normalizeDiscordMember),
          observedAt,
        );
        tracker.start(guild, members.values(), Date.now(), observedAt);
        economy.casino.reconcile(
          [...members.values()].map(normalizeDiscordMember),
        );
      } catch (error) {
        fail(error);
        return;
      }
      runtimeDiagnostic({ source: 'gateway', code: 'TRACKING_ACTIVE' });
      hosting?.confirmStartup();
      void economy.tick().catch(fail);
    } catch (error) {
      runtimeDiagnostic(
        {
          source: 'gateway',
          code: 'BOOTSTRAP_FAILED',
          level: 'error',
          phase: 'bootstrap',
        },
        error,
      );
      if (hosting?.pendingRestore) {
        // A restored database is not committed until Discord synchronization succeeds.
        fail(error);
      }
    } finally {
      initializing = false;
    }
  };
  client.once(Events.ClientReady, () => {
    void bootstrap();
  });
  client.on(Events.ShardDisconnect, (event, shardId) =>
    suspend({
      event: 'disconnect',
      closeCode: event.code,
      shardId,
    }),
  );
  client.on(Events.ShardReconnecting, (shardId) =>
    suspend({ event: 'reconnecting', shardId }),
  );
  client.on(Events.ShardResume, (shardId) => {
    runtimeDiagnostic({
      source: 'gateway',
      code: 'GATEWAY_RESUMED',
      event: 'resume',
      shardId,
    });
    void bootstrap();
  });
  client.on(Events.GuildUnavailable, (guild) => {
    if (guild.id === config.guildId) suspend();
  });
  client.on(Events.GuildAvailable, (guild) => {
    if (guild.id === config.guildId) void bootstrap();
  });
  client.on(Events.GuildDelete, (guild) => {
    if (guild.id === config.guildId) suspend();
  });
  client.on(Events.Invalidated, fail);
  client.on(Events.Error, (error) =>
    runtimeDiagnostic(
      { source: 'gateway', code: 'CLIENT_ERROR', level: 'error' },
      error,
    ),
  );
  client.on(Events.ShardError, (error, shardId) =>
    runtimeDiagnostic(
      { source: 'gateway', code: 'SHARD_ERROR', level: 'error', shardId },
      error,
    ),
  );
  const autoReply = createAutoReplier();
  client.on(
    Events.MessageCreate,
    protect((message) => {
      tracker.message(message, message.createdTimestamp);
      if (
        !tracker.active ||
        message.guildId !== config.guildId ||
        message.author.bot ||
        message.webhookId
      )
        return;
      const text = autoReply(message);
      if (!text || store.botStatus(config.guildId).paused) return;
      message
        .reply({
          content: text,
          allowedMentions: { parse: [], repliedUser: false },
          failIfNotExists: false,
        })
        .catch((error) => {
          // Channels where the bot cannot speak are expected; skip them quietly.
          if ([50001, 50013].includes(error?.code)) return;
          runtimeDiagnostic(
            { code: 'AUTO_REPLY_FAILED', level: 'warning' },
            error,
          );
        });
    }),
  );
  // Forum posts use the thread ID as their starter message ID.
  client.on(
    Events.Raw,
    protect((packet) => {
      const data = packet?.d;
      if (!tracker.active || data?.guild_id !== config.guildId) return;
      const parentId = (id) => client.channels.cache.get(id)?.parentId ?? null;
      if (
        [
          'MESSAGE_REACTION_ADD',
          'MESSAGE_REACTION_REMOVE',
          'MESSAGE_REACTION_REMOVE_ALL',
          'MESSAGE_REACTION_REMOVE_EMOJI',
        ].includes(packet.t) &&
        data.message_id === data.channel_id
      )
        economy.forum.signal(data.channel_id, parentId(data.channel_id));
      else if (
        ['MESSAGE_UPDATE', 'MESSAGE_DELETE'].includes(packet.t) &&
        data.id === data.channel_id
      )
        economy.forum.signal(data.channel_id, parentId(data.channel_id), {
          content: true,
        });
      else if (
        packet.t === 'MESSAGE_DELETE_BULK' &&
        data.ids?.includes(data.channel_id)
      )
        economy.forum.signal(data.channel_id, parentId(data.channel_id), {
          content: true,
        });
      else if (packet.t === 'THREAD_DELETE')
        economy.forum.signal(data.id, data.parent_id ?? null, {
          content: true,
        });
    }),
  );
  client.on(
    Events.VoiceStateUpdate,
    protect((oldState, newState) =>
      tracker.voice(oldState, newState, Date.now()),
    ),
  );
  client.on(
    Events.GuildMemberRemove,
    protect((member) => {
      if (member.guild.id === config.guildId)
        discord.invalidateReadCache(member.id);
      tracker.leave(member, Date.now());
      if (member.guild.id === config.guildId)
        economy.casino.observe({
          userId: member.id,
          bot: member.user.bot,
          roleIds: [],
        });
    }),
  );
  client.on(
    Events.GuildMemberAdd,
    protect((member) => {
      if (member.guild.id === config.guildId) discord.observeMember(member);
      if (member.guild.id === config.guildId)
        store.rememberMemberNames(config.guildId, [
          normalizeDiscordMember(member),
        ]);
      if (member.guild.id === config.guildId && !member.user.bot)
        store.activate(
          config.guildId,
          member.id,
          Date.now(),
          member.joinedTimestamp,
        );
      if (member.guild.id === config.guildId)
        economy.casino.observe(normalizeDiscordMember(member));
      const observed = store.activityMembers.has(
        `${member.guild.id}:${member.id}`,
      );
      tracker.member(member, Date.now());
      if (
        !observed &&
        tracker.active &&
        member.guild.id === config.guildId &&
        !member.user.bot
      )
        economy.personalRoleChanged(
          member.id,
          normalizeDiscordMember(member).roleIds,
          [],
        );
    }),
  );
  client.on(
    Events.GuildMemberAvailable,
    protect((member) => {
      if (member.guild.id !== config.guildId) return;
      const snapshot = discord.observeMember(member);
      if (snapshot) store.rememberMemberNames(config.guildId, [snapshot]);
      if (snapshot) economy.casino.observe(snapshot);
      tracker.member(member, Date.now());
    }),
  );
  client.on(
    Events.GuildMemberUpdate,
    protect((previous, member) => {
      if (member.guild.id === config.guildId) discord.observeMember(member);
      tracker.member(member, Date.now());
      if (member.guild.id === config.guildId)
        store.rememberMemberNames(config.guildId, [
          normalizeDiscordMember(member),
        ]);
      if (
        tracker.active &&
        member.guild.id === config.guildId &&
        !member.user.bot
      )
        economy.memberUpdated(
          normalizeDiscordMember(previous),
          normalizeDiscordMember(member),
        );
    }),
  );
  const invalidateRoleCache = protect((role) => {
    if (role.guild.id === config.guildId) discord.invalidateReadCache();
  });
  client.on(Events.GuildRoleCreate, invalidateRoleCache);
  client.on(
    Events.GuildRoleDelete,
    protect((role) => {
      if (role.guild.id !== config.guildId) return;
      discord.invalidateReadCache();
      store.removeActivityRole(config.guildId, role.id, Date.now());
      if (role.id === CASINO_BAN_ROLE_ID) economy.casino.roleDeleted();
    }),
  );
  client.on(Events.GuildRoleUpdate, (previous, role) =>
    invalidateRoleCache(role),
  );
  const invalidateEmojiCache = protect((emoji) => {
    if (emoji.guild.id === config.guildId) discord.invalidateReadCache();
  });
  client.on(Events.GuildEmojiCreate, invalidateEmojiCache);
  client.on(Events.GuildEmojiDelete, invalidateEmojiCache);
  client.on(Events.GuildEmojiUpdate, (previous, emoji) =>
    invalidateEmojiCache(emoji),
  );
  const invalidateChannelCache = protect((channel) => {
    if (channel.guildId === config.guildId) discord.invalidateReadCache();
  });
  client.on(Events.ChannelCreate, invalidateChannelCache);
  client.on(Events.ChannelDelete, invalidateChannelCache);
  client.on(Events.ChannelUpdate, (previous, channel) =>
    invalidateChannelCache(channel),
  );
  client.on(Events.InteractionCreate, (interaction) => {
    const task = handleXpInteraction(
      interaction,
      store,
      tracker,
      () => stopping || switching,
      economy,
      () => ({
        clientReady: client.isReady(),
        gatewayPingMs: client.ws?.ping,
        eventLoopDelayMs: eventLoopDelay.max / 1e6,
        switching,
      }),
      profile,
      commandQueue,
    );
    interactions.add(task);
    void task.then(
      () => interactions.delete(task),
      (error) => {
        interactions.delete(task);
        runtimeDiagnostic(
          {
            code: 'INTERACTION_FAILED',
            level: 'error',
            actorId: interaction.user?.id,
            interactionId: interaction.id,
          },
          error,
        );
      },
    );
  });
  const signalStop = () => {
    void stop().catch(fail);
  };
  process.once('SIGTERM', signalStop);
  process.once('SIGINT', signalStop);
  timer = setInterval(
    protect(() => {
      if (!client.isReady()) {
        if (tracker.active) suspend();
        return;
      }
      if (tracker.active) tracker.checkpoint(Date.now());
      else void bootstrap();
    }),
    60000,
  );
  workerTimer = setInterval(() => {
    if (eventLoopDelay.max / 1e6 >= 350)
      runtimeDiagnostic({
        code: 'EVENT_LOOP_DELAY',
        level: 'warning',
        rssBytes: process.memoryUsage.rss(),
      });
    eventLoopDelay.reset();
    if (isAvailable()) void economy.tick().catch(fail);
    if (!stopping && !switching && client.isReady())
      void guildControl.tick().catch(fail);
  }, 1000);
  try {
    if (apiConfig)
      api = await makeApi({
        store,
        economy,
        discord,
        config: apiConfig,
        isAvailable,
        guildControl,
        hosting,
        onDatabaseRestore: (id) => {
          if (stopping) return;
          restore = id;
          restart = true;
          switching = true;
          void stop().catch(fail);
        },
        onGuildChanged: () => {
          if (stopping) return;
          restart = true;
          void stop().catch(fail);
        },
      });
    await client.login(config.token);
  } catch {
    await stop();
    throw new Error('XP API or Discord startup failed.');
  }
  return stopped;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  run().catch((error) => {
    console.error(
      error?.code === 'MIGRATION_PENDING'
        ? 'XP startup blocked: migration completion and explicit resumption approval are required.'
        : 'XP startup failed. Check bot/API configuration, listener availability, token and Discord access.',
    );
    process.exitCode = 1;
  });
}
