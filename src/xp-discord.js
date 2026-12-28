import {
  ChannelType,
  ApplicationCommandType,
  MessageFlags,
  PermissionFlagsBits,
  Routes,
  escapeMarkdown,
} from 'discord.js';
import { XpError } from './xp-errors.js';
import { createHash } from 'node:crypto';
import { XP_OWNER_ID } from './xp-settings.js';
import { forumPostHasMedia } from './xp-forum-rewards.js';
import { sealQuizToken, openQuizToken, quizCommand } from './xp-quiz.js';
import {
  PERSONAL_ROLE_CHANNEL_ADMIN_ROLE_ID,
  validPersonalRoleWelcome,
} from './xp-personal-roles.js';

function mentionRoles(body) {
  const roles = (body.allowed_mentions?.roles ?? []).filter((id) =>
    /^\d{17,20}$/.test(id),
  );
  return roles.length
    ? { parse: [], replied_user: false, roles }
    : { parse: [], replied_user: false };
}
import {
  DEFAULT_BLOCKED_ROLE_PERMISSIONS,
  blockedRolePermissions,
  assertSafeShopRole,
} from './xp-role-policy.js';

export function createXpGuildAdmin(client, applicationId, store) {
  return {
    name: (guildId) => client.guilds.cache.get(guildId)?.name ?? guildId,
    async inspect(guildId) {
      let guild;
      try {
        guild = await client.guilds.fetch({ guild: guildId, force: true });
        if (!guild.available || !client.isReady())
          throw new XpError('GUILD_UNAVAILABLE');
      } catch (error) {
        if ([10004, 50001, 50013].includes(error.code))
          throw new XpError('GUILD_UNAVAILABLE', { cause: error });
        throw error;
      }
      let owner;
      try {
        owner = await guild.members.fetch({
          user: XP_OWNER_ID,
          force: true,
          cache: false,
        });
      } catch (error) {
        if ([10007, 10013].includes(error.code))
          throw new XpError('GUILD_OWNER_REQUIRED', { cause: error });
        throw error;
      }
      if (owner.user.bot) throw new XpError('GUILD_OWNER_REQUIRED');
      return { guildId, guildName: guild.name, memberCount: guild.memberCount };
    },
    commands: (guildId, body) =>
      client.rest.put(Routes.applicationGuildCommands(applicationId, guildId), {
        body,
      }),
    notify: (guildId, row, body) =>
      createXpDiscord(client, guildId, store).raffleMessage(row, body),
    logMessage: (guildId, channelId, body, nonce) =>
      createXpDiscord(client, guildId, store).logMessage(
        channelId,
        body,
        nonce,
      ),
  };
}

export function normalizeDiscordMember(member) {
  return {
    userId: member.id,
    roleIds: [...member.roles.cache.keys()],
    bot: member.user.bot,
    joinedAt: member.joinedTimestamp,
    displayName:
      member.nickname ??
      member.displayName ??
      member.user.globalName ??
      member.user.username,
    nickname: member.nickname ?? null,
    avatarUrl:
      member.displayAvatarURL?.({
        extension: 'png',
        size: 128,
        forceStatic: true,
      }) ??
      member.user.displayAvatarURL?.({
        extension: 'png',
        size: 128,
        forceStatic: true,
      }) ??
      null,
    manageable:
      member.manageable &&
      Boolean(
        member.guild.members.me?.permissions.has(
          PermissionFlagsBits.ManageNicknames,
        ),
      ),
  };
}

export function createXpDiscord(client, guildId, store) {
  const readCache = new Map();
  const readInFlight = new Map();
  let revision = 0;
  const invalidateReadCache = (userId) => {
    revision += 1;
    const keys =
      userId === undefined
        ? new Set([...readCache.keys(), ...readInFlight.keys()])
        : new Set([`member:${userId}`]);
    if (userId !== undefined && userId === client.user?.id) {
      keys.add('roles');
      keys.add('channels');
    }
    for (const key of keys) {
      const pending = readInFlight.get(key);
      if (pending) pending.valid = false;
      readCache.delete(key);
      readInFlight.delete(key);
    }
  };
  const cacheRead = (key, value) => {
    if (readCache.size >= 256 && !readCache.has(key))
      readCache.delete(readCache.keys().next().value);
    readCache.set(key, {
      value: structuredClone(value),
      expiresAt: Date.now() + (key === 'emojis' ? 60000 : 5000),
    });
  };
  const bounded = async (action) => {
    let timer;
    const controller = new AbortController();
    try {
      return await Promise.race([
        action(controller.signal),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('Discord request timed out.'));
          }, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const guild = () => {
    const value = client.guilds.cache.get(guildId);
    if (!client.isReady() || !value?.available)
      throw new Error('Discord guild is unavailable.');
    return value;
  };
  const read = async (key, load, cached) => {
    guild();
    if (!cached) return load();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      guild();
      const existing = readCache.get(key);
      if (existing?.expiresAt > Date.now())
        return structuredClone(existing.value);
      readCache.delete(key);
      let pending = readInFlight.get(key);
      if (!pending) {
        pending = { valid: true, readers: 0, promise: null };
        readInFlight.set(key, pending);
        pending.promise = load().then((value) => {
          guild();
          if (pending.valid && value !== null) cacheRead(key, value);
          return value;
        });
      }
      pending.readers += 1;
      try {
        const value = await pending.promise;
        guild();
        if (pending.valid) return structuredClone(value);
      } finally {
        pending.readers -= 1;
        if (!pending.readers && readInFlight.get(key) === pending)
          readInFlight.delete(key);
      }
    }
    const latest = readCache.get(key);
    if (latest?.expiresAt > Date.now()) return structuredClone(latest.value);
    throw new XpError('UNAVAILABLE');
  };
  const fetchMember = async (userId) => {
    const observedAt = Date.now();
    const observedRevision = revision;
    try {
      const member = normalizeDiscordMember(
        await bounded(() =>
          guild().members.fetch({ user: userId, force: true, cache: false }),
        ),
      );
      if (observedRevision === revision)
        store?.rememberMemberNames(guildId, [member], observedAt);
      return member;
    } catch (error) {
      if (error.code === 10007 || error.code === 10013) return null;
      throw error;
    }
  };
  const fetchRoles = async () => {
    const currentGuild = guild();
    const [roles, self] = await bounded(() =>
      Promise.all([
        currentGuild.roles.fetch(),
        currentGuild.members.fetchMe({ force: true }),
      ]),
    );
    return [...roles.values()].filter(Boolean).map((role) => ({
      id: role.id,
      name: role.name,
      color: role.color ?? 0,
      iconAvailable: currentGuild.features?.includes('ROLE_ICONS') === true,
      gradientAvailable:
        currentGuild.features?.includes('ENHANCED_ROLE_COLORS') === true,
      position: role.position,
      managed: role.managed,
      permissionBits: role.permissions.bitfield.toString(),
      manageable:
        role.id !== guildId &&
        !role.managed &&
        self.permissions.has(PermissionFlagsBits.ManageRoles) &&
        self.roles.highest.comparePositionTo(role) > 0,
    }));
  };
  const logPermissions = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ];
  const logType = (channel) =>
    [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(
      channel?.type,
    );
  const canLog = (channel, self) =>
    channel?.guildId === guildId &&
    logType(channel) &&
    Boolean(channel.permissionsFor(self)?.has(logPermissions));
  const fetchChannels = async () => {
    const current = guild();
    const [channels, self] = await bounded(() =>
      Promise.all([
        current.channels.fetch(),
        current.members.fetchMe({ force: true }),
      ]),
    );
    return [...channels.values()]
      .filter((channel) => logType(channel))
      .map((channel) => ({
        id: channel.id,
        name: channel.name,
        type: channel.type,
        position: channel.rawPosition,
        categoryName: channel.parent?.name ?? null,
        categoryPosition: channel.parent?.rawPosition ?? -1,
        sendable: canLog(channel, self),
      }))
      .sort(
        (a, b) =>
          a.categoryPosition - b.categoryPosition ||
          a.position - b.position ||
          (BigInt(a.id) < BigInt(b.id)
            ? -1
            : BigInt(a.id) > BigInt(b.id)
              ? 1
              : 0),
      );
  };
  const checkLogChannel = async (channelId) => {
    try {
      const [channel, self] = await bounded(() =>
        Promise.all([
          client.channels.fetch(channelId, { force: true }),
          guild().members.fetchMe({ force: true }),
        ]),
      );
      if (!canLog(channel, self)) throw new XpError('LOG_CHANNEL');
    } catch (error) {
      if ([10003, 50001, 50013].includes(error.code))
        throw new XpError('LOG_CHANNEL', { cause: error });
      throw error;
    }
  };
  const personalRoleChannel = async (channelId, embeds, mentionRoleId) => {
    const [channel, self] = await bounded(() =>
      Promise.all([
        client.channels.fetch(channelId, { force: true }),
        guild().members.fetchMe({ force: true }),
      ]),
    );
    if (
      channel?.guildId !== guildId ||
      (!logType(channel) && !channel?.isThread?.()) ||
      !channel
        .permissionsFor(self)
        ?.has([
          PermissionFlagsBits.ViewChannel,
          ...(embeds ? [PermissionFlagsBits.EmbedLinks] : []),
          channel.isThread?.()
            ? PermissionFlagsBits.SendMessagesInThreads
            : PermissionFlagsBits.SendMessages,
        ])
    )
      throw new XpError('PERSONAL_ROLE_NOTICE_CHANNEL');
    if (
      mentionRoleId &&
      !channel.permissionsFor(self)?.has(PermissionFlagsBits.MentionEveryone) &&
      !guild().roles.cache.get(mentionRoleId)?.mentionable
    )
      throw new XpError('PERSONAL_ROLE_WELCOME_MENTION');
    return channel;
  };
  return {
    invalidateReadCache,
    personalRoleAppearance(roleId) {
      const role = guild().roles.cache.get(roleId);
      if (!role) throw new XpError('PERSONAL_ROLE_STALE');
      return {
        name: role.name,
        primaryColor: role.colors?.primaryColor ?? role.color,
        secondaryColor: role.colors?.secondaryColor ?? null,
      };
    },
    profileRoles() {
      return [...guild().roles.cache.values()].map((role) => ({
        id: role.id,
        name: role.name,
        position: role.position,
        color: role.color,
        iconUrl:
          role.iconURL?.({ extension: 'png', size: 64, forceStatic: true }) ??
          null,
        unicodeEmoji: role.unicodeEmoji ?? null,
      }));
    },
    observeMember(member) {
      if (member.guild.id !== guildId) throw new XpError('INVALID_MEMBER');
      const value = normalizeDiscordMember(member);
      invalidateReadCache(value.userId);
      // Incomplete Gateway events must not become authorization snapshots.
      if (member.partial || !Number.isSafeInteger(value.joinedAt)) return null;
      cacheRead(`member:${value.userId}`, value);
      return value;
    },
    async sanction(
      kind,
      userId,
      reason,
      guard,
      { joinedAt = null, until = null } = {},
    ) {
      if (!['kick', 'ban', 'timeout'].includes(kind))
        throw new XpError('INVALID_ACTION');
      const currentGuild = guild();
      if (userId === client.user.id || userId === currentGuild.ownerId)
        throw new XpError('SANCTION_TARGET_PROTECTED');
      if (kind === 'ban') {
        try {
          await bounded(() =>
            currentGuild.bans.fetch({
              user: userId,
              force: true,
              cache: false,
            }),
          );
          guard();
          return;
        } catch (error) {
          if (error.code !== 10026) throw error;
        }
      }
      const [target, self] = await bounded(() =>
        Promise.all([
          currentGuild.members
            .fetch({ user: userId, force: true, cache: false })
            .catch((error) => {
              if (error.code === 10007) return null;
              throw error;
            }),
          currentGuild.members.fetchMe({ force: true }),
        ]),
      );
      if (
        !self.permissions.has(
          kind === 'kick'
            ? PermissionFlagsBits.KickMembers
            : kind === 'timeout'
              ? PermissionFlagsBits.ModerateMembers
              : PermissionFlagsBits.BanMembers,
        )
      )
        throw new XpError('SANCTION_BOT_PERMISSION');
      if (
        ['kick', 'timeout'].includes(kind) &&
        target &&
        joinedAt !== null &&
        target.joinedTimestamp !== joinedAt
      )
        throw new XpError('SANCTION_TARGET_CHANGED');
      if (kind === 'timeout' && !target)
        throw new XpError('SANCTION_TARGET_CHANGED');
      if (
        target &&
        !(kind === 'kick'
          ? target.kickable
          : kind === 'timeout'
            ? target.moderatable
            : target.bannable)
      )
        throw new XpError('SANCTION_TARGET_PROTECTED');
      guard();
      const auditReason = reason.slice(0, 500);
      if (kind === 'timeout') {
        if (!Number.isSafeInteger(until))
          throw new XpError('SANCTION_TIMEOUT_INVALID');
        const updated = await bounded(() =>
          target.disableCommunicationUntil(until, auditReason),
        );
        if (updated.communicationDisabledUntilTimestamp !== until)
          throw new XpError('SANCTION_DELIVERY_FAILED');
        invalidateReadCache(userId);
      } else if (kind === 'kick') {
        if (target)
          await bounded(() => currentGuild.members.kick(userId, auditReason));
      } else {
        await bounded(() =>
          currentGuild.members.ban(userId, {
            reason: auditReason,
            deleteMessageSeconds: 0,
          }),
        );
        await bounded(() =>
          currentGuild.bans.fetch({ user: userId, force: true, cache: false }),
        );
      }
    },
    async member(userId, { cached = false } = {}) {
      return read(`member:${userId}`, () => fetchMember(userId), cached);
    },
    async roles({ cached = false } = {}) {
      const roles = await read('roles', fetchRoles, cached);
      const blocked = store
        ? store.settings(guildId, 'rolepolicy').value.blockedPermissions
        : DEFAULT_BLOCKED_ROLE_PERMISSIONS;
      return roles.map((role) => ({
        ...role,
        dangerous:
          blockedRolePermissions(role.permissionBits, blocked).length > 0,
      }));
    },
    channels: ({ cached = false } = {}) =>
      read('channels', fetchChannels, cached),
    emojis: ({ cached = false } = {}) =>
      read(
        'emojis',
        async () => {
          const [emojis, application] = await Promise.all([
            bounded(() => guild().emojis.fetch()),
            bounded((signal) =>
              client.rest.get(Routes.applicationEmojis(client.application.id), {
                signal,
              }),
            ),
          ]);
          return [
            ...[...emojis.values()]
              .filter((emoji) => emoji.name && emoji.available !== false)
              .map((emoji) => ({ ...emoji, source: 'guild' })),
            ...application.items.map((emoji) => ({
              ...emoji,
              source: 'application',
            })),
          ].map((emoji) => ({
            id: emoji.id,
            name: emoji.name,
            animated: Boolean(emoji.animated),
            source: emoji.source,
          }));
        },
        cached,
      ),
    async createApplicationEmoji(name, image) {
      guild();
      try {
        const emoji = await bounded((signal) =>
          client.rest.post(Routes.applicationEmojis(client.application.id), {
            body: { name, image },
            signal,
          }),
        );
        if (!/^\d{17,20}$/.test(emoji.id) || typeof emoji.name !== 'string')
          throw new Error('Invalid application emoji response.');
        return {
          id: emoji.id,
          name: emoji.name,
          animated: Boolean(emoji.animated),
          source: 'application',
        };
      } finally {
        invalidateReadCache();
      }
    },
    logChannel: checkLogChannel,
    async managedEmbedMessage(action, channelId, messageId, body, nonce) {
      if (!['create', 'edit', 'delete'].includes(action))
        throw new XpError('INVALID_EMBED');
      if (action === 'delete') guild();
      else await checkLogChannel(channelId);
      if (action === 'create') {
        return bounded((signal) =>
          client.rest.post(Routes.channelMessages(channelId), {
            body: {
              ...body,
              allowed_mentions: { parse: [], replied_user: false },
              nonce,
              enforce_nonce: true,
            },
            signal,
          }),
        );
      }
      const route = Routes.channelMessage(channelId, messageId);
      if (action === 'delete') {
        try {
          return await bounded((signal) =>
            client.rest.delete(route, { signal }),
          );
        } catch (error) {
          if ([10003, 10008].includes(error.code)) return null;
          throw error;
        }
      }
      return bounded((signal) =>
        client.rest.patch(route, {
          body: {
            ...body,
            allowed_mentions: { parse: [], replied_user: false },
          },
          signal,
        }),
      );
    },
    async personalRoleNotice(channelId, body, nonce) {
      await personalRoleChannel(channelId, true);
      return bounded((signal) =>
        client.rest.post(Routes.channelMessages(channelId), {
          body: {
            ...body,
            allowed_mentions: {
              parse: [],
              roles: [PERSONAL_ROLE_CHANNEL_ADMIN_ROLE_ID],
              replied_user: false,
            },
            nonce,
            enforce_nonce: true,
          },
          signal,
        }),
      );
    },
    async personalRoleWelcome(
      channelId,
      userId,
      roleId,
      template,
      nonce,
      isCurrent,
    ) {
      if (
        typeof userId !== 'string' ||
        !/^\d{17,20}$/.test(userId) ||
        typeof roleId !== 'string' ||
        !/^\d{17,20}$/.test(roleId) ||
        !validPersonalRoleWelcome(template)
      )
        throw new XpError('PERSONAL_ROLE_WELCOME_INVALID');
      const mentionRole = template.includes('{역할}');
      const channel = await personalRoleChannel(
        channelId,
        false,
        mentionRole ? roleId : undefined,
      );
      if (isCurrent && !isCurrent())
        throw new XpError('PERSONAL_ROLE_WELCOME_CANCELLED');
      const replacements = {
        '{유저}': `<@${userId}>`,
        '{채널}': escapeMarkdown(channel.name),
        '{역할}': `<@&${roleId}>`,
      };
      const content = template.replace(
        /\{(?:유저|채널|역할)\}/g,
        (token) => replacements[token],
      );
      if (!content.trim() || content.length > 2000)
        throw new XpError('PERSONAL_ROLE_WELCOME_INVALID');
      return bounded((signal) =>
        client.rest.post(Routes.channelMessages(channelId), {
          body: {
            content,
            nonce,
            enforce_nonce: true,
            allowed_mentions: {
              parse: [],
              users: [userId],
              roles: mentionRole ? [roleId] : [],
              replied_user: false,
            },
          },
          signal,
        }),
      );
    },
    async logMessage(channelId, body, nonce) {
      await checkLogChannel(channelId);
      return bounded((signal) =>
        client.rest.post(Routes.channelMessages(channelId), {
          body: {
            ...body,
            allowed_mentions: mentionRoles(body),
            nonce,
            enforce_nonce: true,
          },
          signal,
        }),
      );
    },
    async forumNotice(postId, body, nonce) {
      guild();
      return bounded((signal) =>
        client.rest.post(Routes.channelMessages(postId), {
          body: { ...body, nonce, enforce_nonce: true },
          signal,
        }),
      );
    },
    sealQuizToken: (token) => sealQuizToken(token, client.token),
    async syncQuizCommand(enabled) {
      guild();
      const applicationId = client.application?.id;
      if (!applicationId) throw new XpError('DISCORD_UNAVAILABLE');
      const definition = quizCommand();
      const route = Routes.applicationGuildCommands(applicationId, guildId);
      if (enabled) {
        await bounded((signal) =>
          client.rest.post(route, { body: definition, signal }),
        );
        return;
      }
      const commands = await bounded((signal) =>
        client.rest.get(route, { signal }),
      );
      const command = commands.find(
        (item) =>
          item.type === ApplicationCommandType.ChatInput &&
          item.name === definition.name,
      );
      if (command) {
        guild();
        await bounded((signal) =>
          client.rest.delete(
            Routes.applicationGuildCommand(applicationId, guildId, command.id),
            { signal },
          ),
        );
      }
    },
    async quizHintMessage(action, hint, response) {
      const token = openQuizToken(hint.token_cipher, client.token);
      const route = Routes.webhookMessage(
        hint.application_id,
        token,
        hint.message_id,
      );
      if (action === 'delete')
        return bounded((signal) =>
          client.rest.delete(route, { auth: false, signal }),
        );
      const body = { embeds: response.embeds, allowed_mentions: { parse: [] } };
      return bounded((signal) =>
        client.rest.patch(route, { auth: false, body, signal }),
      );
    },
    async forums() {
      const current = guild();
      const [channels, self] = await bounded(() =>
        Promise.all([
          current.channels.fetch(),
          current.members.fetchMe({ force: true }),
        ]),
      );
      return [...channels.values()]
        .filter((channel) =>
          [ChannelType.GuildForum, ChannelType.GuildMedia].includes(
            channel?.type,
          ),
        )
        .map((channel) => ({
          id: channel.id,
          name: channel.name,
          type: channel.type,
          categoryName: channel.parent?.name ?? null,
          position: channel.rawPosition,
          categoryPosition: channel.parent?.rawPosition ?? -1,
          readable: Boolean(
            channel
              .permissionsFor(self)
              ?.has([
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.ReadMessageHistory,
              ]),
          ),
        }))
        .sort(
          (a, b) =>
            a.categoryPosition - b.categoryPosition || a.position - b.position,
        );
    },
    async messageContentAccess() {
      guild();
      const application = await bounded((signal) =>
        client.rest.get(Routes.currentApplication(), { signal }),
      );
      // GatewayMessageContent (1 << 19) or GatewayMessageContentLimited (1 << 18).
      return Boolean(Number(application?.flags ?? 0) & ((1 << 19) | (1 << 18)));
    },
    async forumPost(postId) {
      guild();
      try {
        const [thread, message] = await bounded((signal) =>
          Promise.all([
            client.rest.get(Routes.channel(postId), { signal }),
            client.rest.get(Routes.channelMessage(postId, postId), { signal }),
          ]),
        );
        if (thread.guild_id !== guildId) return { deleted: true };
        return {
          id: postId,
          deleted: false,
          parentId: thread.parent_id ?? null,
          authorId: message.author.id,
          authorBot: Boolean(message.author.bot),
          hasMedia: forumPostHasMedia(message),
          reactions: (message.reactions ?? []).map((reaction) => ({
            emoji: reaction.emoji.id
              ? `${reaction.emoji.animated ? 'a:' : ''}${reaction.emoji.name ?? '_'}:${reaction.emoji.id}`
              : encodeURIComponent(reaction.emoji.name),
            count: reaction.count,
            burst: (reaction.count_details?.burst ?? 0) > 0,
          })),
        };
      } catch (error) {
        if ([10003, 10008].includes(error.code)) return { deleted: true };
        throw error;
      }
    },
    async reactionUsers(postId, emoji, { type = 0, after } = {}) {
      guild();
      const query = new URLSearchParams({ limit: '100', type: String(type) });
      if (after) query.set('after', after);
      const users = await bounded((signal) =>
        client.rest.get(Routes.channelMessageReaction(postId, postId, emoji), {
          query,
          signal,
        }),
      );
      return users.map((user) => ({ id: user.id, bot: Boolean(user.bot) }));
    },
    async members(roleId) {
      const observedAt = Date.now();
      const members = await bounded(() =>
        guild().members.fetch({ withPresences: false, time: 4000 }),
      );
      store?.rememberMemberNames(
        guildId,
        [...members.values()].map(normalizeDiscordMember),
        observedAt,
      );
      return [...members.values()]
        .filter(
          (member) =>
            !member.user.bot && (!roleId || member.roles.cache.has(roleId)),
        )
        .map(normalizeDiscordMember);
    },
    async raffleChannel(channelId) {
      const channel = await bounded(() => client.channels.fetch(channelId));
      const permissions = channel?.permissionsFor?.(guild().members.me);
      if (
        channel?.guildId !== guildId ||
        !channel.isTextBased() ||
        !permissions?.has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.EmbedLinks,
          channel.isThread()
            ? PermissionFlagsBits.SendMessagesInThreads
            : PermissionFlagsBits.SendMessages,
        ])
      )
        throw new XpError('RAFFLE_CHANNEL');
      return channel;
    },
    async pvpChannel(channelId, game) {
      try {
        const channel = await this.raffleChannel(channelId);
        if (
          game === 'dice' &&
          !channel
            .permissionsFor(guild().members.me)
            ?.has(PermissionFlagsBits.AttachFiles)
        )
          throw new XpError('PVP_DICE_IMAGE_PERMISSION');
      } catch (error) {
        if (error instanceof XpError && error.code === 'RAFFLE_CHANNEL')
          throw new XpError('PVP_CHANNEL', { cause: error });
        throw error;
      }
    },
    async pvpMessage(match, body, files = []) {
      guild();
      const componentsV2 = Boolean(body.flags & MessageFlags.IsComponentsV2);
      if (match.message_id) {
        try {
          return await bounded((signal) =>
            client.rest.patch(
              Routes.channelMessage(match.channel_id, match.message_id),
              {
                body: componentsV2
                  ? { ...body, content: null, embeds: [] }
                  : body,
                files,
                signal,
              },
            ),
          );
        } catch (error) {
          if (error.code !== 10008) throw error;
          console.warn('XP PVP message was deleted; posting a replacement.');
        }
      }
      return bounded((signal) =>
        client.rest.post(Routes.channelMessages(match.channel_id), {
          body: {
            ...body,
            nonce: createHash('sha256')
              .update(
                `${match.id}:${match.revision}:${files.some(({ name }) => name.endsWith('.gif')) ? 'animation' : 'message'}${componentsV2 ? ':v2' : ''}`,
              )
              .digest('hex')
              .slice(0, 24),
            enforce_nonce: true,
          },
          signal,
          files,
        }),
      );
    },
    async raffleMessage(raffle, body) {
      guild();
      const announceWinner = raffle.state === 'completed';
      if (raffle.message_id) {
        try {
          const updated = await bounded((signal) =>
            client.rest.patch(
              Routes.channelMessage(raffle.channel_id, raffle.message_id),
              {
                body: announceWinner
                  ? { ...body, content: null, allowed_mentions: { parse: [] } }
                  : body,
                signal,
              },
            ),
          );
          if (!announceWinner) return updated;
        } catch (error) {
          if (error.code !== 10008) throw error;
          console.warn('XP raffle message was deleted; posting a replacement.');
        }
      }
      return bounded((signal) =>
        client.rest.post(Routes.channelMessages(raffle.channel_id), {
          body: {
            ...body,
            nonce: `${['completed', 'cancelled'].includes(raffle.state) ? 'e' : 'r'}${raffle.id}`,
            enforce_nonce: true,
          },
          signal,
        }),
      );
    },
    async addRole(userId, roleId, expected = {}) {
      const currentRole = expected.personalRole
        ? (await this.roles()).find((role) => role.id === roleId)
        : expected.role;
      await bounded(async (signal) => {
        const member = await guild()
          .members.fetch({
            user: userId,
            force: true,
            cache: false,
          })
          .finally(() => invalidateReadCache(userId));
        if (
          expected.joinedAt !== undefined &&
          member.joinedTimestamp !== expected.joinedAt
        )
          throw new XpError('STALE_MEMBER');
        signal.throwIfAborted();
        expected.guard?.();
        if (expected.role)
          assertSafeShopRole(currentRole, guildId, store, {
            allowPersonalRole: expected.personalRole === true,
          });
        await client.rest
          .put(Routes.guildMemberRole(guildId, userId, roleId), {
            signal,
          })
          .finally(() => invalidateReadCache(userId));
      });
    },
    async removeRole(userId, roleId, expected = {}) {
      const currentRole = expected.personalRole
        ? (await this.roles()).find((role) => role.id === roleId)
        : expected.role;
      await bounded(async (signal) => {
        const member = await guild()
          .members.fetch({ user: userId, force: true, cache: false })
          .finally(() => invalidateReadCache(userId));
        if (
          expected.joinedAt !== undefined &&
          member.joinedTimestamp !== expected.joinedAt
        )
          throw new XpError('STALE_MEMBER');
        signal.throwIfAborted();
        expected.guard?.();
        if (expected.role)
          assertSafeShopRole(currentRole, guildId, store, {
            allowPersonalRole: expected.personalRole === true,
          });
        await client.rest
          .delete(Routes.guildMemberRole(guildId, userId, roleId), { signal })
          .finally(() => invalidateReadCache(userId));
      });
    },
    async setNickname(userId, nickname, expected = {}) {
      await bounded(async (signal) => {
        const member = await guild()
          .members.fetch({
            user: userId,
            force: true,
            cache: false,
          })
          .finally(() => invalidateReadCache(userId));
        if (
          expected.joinedAt !== undefined &&
          member.joinedTimestamp !== expected.joinedAt
        )
          throw new XpError('STALE_MEMBER');
        signal.throwIfAborted();
        await client.rest
          .patch(Routes.guildMember(guildId, userId), {
            body: { nick: nickname },
            signal,
          })
          .finally(() => invalidateReadCache(userId));
      });
    },
    async personalRoleMembers(roleId) {
      const holders = [];
      let after;
      for (;;) {
        const members = [
          ...(
            await bounded(() =>
              guild().members.list({ limit: 1000, after, cache: false }),
            )
          ).values(),
        ];
        holders.push(
          ...members
            .filter((member) => member.roles.cache.has(roleId))
            .map((member) => ({
              ...normalizeDiscordMember(member),
              username: member.user.username,
            })),
        );
        if (members.length < 1000) return holders;
        const next = members.at(-1).id;
        if (after && BigInt(next) <= BigInt(after))
          throw new XpError('UNAVAILABLE');
        after = next;
      }
    },
    async editPersonalRole(roleId, body, expected) {
      assertSafeShopRole(
        (await this.roles()).find((role) => role.id === roleId),
        guildId,
        store,
        { allowPersonalRole: true },
      );
      await bounded(async (signal) => {
        expected.guard();
        await client.rest.patch(Routes.guildRole(guildId, roleId), {
          body,
          signal,
        });
      });
      invalidateReadCache();
    },
    async createSharedPersonalRole(name, expected) {
      expected.guard();
      const role = await bounded(async (signal) => {
        expected.guard();
        return client.rest.post(Routes.guildRoles(guildId), {
          body: { name, permissions: '0', hoist: false, mentionable: false },
          reason: `personalrole:creation:${expected.requestId}`,
          signal,
        });
      }).finally(() => invalidateReadCache());
      if (!/^\d{17,20}$/.test(role?.id ?? '')) throw new XpError('UNAVAILABLE');
      expected.onCreated(role.id);
      return role.id;
    },
    async positionCreatedPersonalRole(roleId, expected) {
      const roles = await this.roles();
      expected.guard(roles);
      const role = roles.find((item) => item.id === roleId);
      const lower = roles.find((item) => item.id === '1559964813814272020');
      if (!role?.manageable || !lower?.manageable || lower.position < 1)
        throw new XpError('UNSAFE_ROLE');
      await bounded(async (signal) => {
        expected.guard(roles);
        await client.rest.patch(Routes.guildRoles(guildId), {
          body: [
            {
              id: roleId,
              position:
                lower.position + (role.position >= lower.position ? 1 : 0),
            },
          ],
          signal,
        });
      }).finally(() => invalidateReadCache());
      return this.roles();
    },
    async deleteCreatedPersonalRole(roleId, expected) {
      await bounded(async (signal) => {
        expected.guard();
        try {
          await client.rest.delete(Routes.guildRole(guildId, roleId), {
            signal,
          });
        } catch (error) {
          if (error.code !== 10011 && error.status !== 404) throw error;
        }
      }).finally(() => invalidateReadCache());
    },
    async promotePersonalRole(roleId, aboveId, expected) {
      const roles = await this.roles();
      const role = roles.find((item) => item.id === roleId);
      const above = roles.find((item) => item.id === aboveId);
      if (!role?.manageable || !above?.manageable)
        throw new XpError('UNSAFE_ROLE');
      expected.guard(roles);
      await bounded(async (signal) => {
        expected.guard(roles);
        await client.rest.patch(Routes.guildRoles(guildId), {
          body: [
            { id: roleId, position: above.position },
            { id: aboveId, position: role.position },
          ],
          signal,
        });
      });
      invalidateReadCache();
    },
  };
}
