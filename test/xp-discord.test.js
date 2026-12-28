import { expect } from 'chai';
import { rejects } from 'node:assert/strict';
import { describe, it } from 'mocha';
import {
  ChannelType,
  PermissionFlagsBits,
  PermissionsBitField,
  Routes,
} from 'discord.js';
import sinon from 'sinon';
import {
  createXpDiscord,
  createXpGuildAdmin,
  normalizeDiscordMember,
} from '../src/xp-discord.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XpStore } from '../src/xp-store.js';
import { XpError } from '../src/xp-errors.js';
import { diagnosticError } from '../src/xp-audit.js';
import { DEFAULT_BLOCKED_ROLE_PERMISSIONS } from '../src/xp-role-policy.js';

describe('Owner guild administration Discord adapter', () => {
  it('welcomes with literal channel names and explicitly allowed recipient and shared-role notifications', async () => {
    const sent = [];
    let reads = 0;
    const recipient = '333333333333333333';
    const sharedRole = '555555555555555555';
    const channel = {
      id: '888888888888888888',
      guildId,
      name: 'room_$&',
      type: ChannelType.GuildText,
      isThread: () => false,
      permissionsFor: () =>
        new PermissionsBitField([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
        ]),
    };
    const guild = {
      available: true,
      roles: { cache: new Map([[sharedRole, { mentionable: true }]]) },
      members: {
        fetchMe: async () => {
          reads += 1;
          return {};
        },
      },
    };
    const discord = createXpDiscord(
      {
        isReady: () => true,
        guilds: { cache: new Map([[guildId, guild]]) },
        channels: {
          fetch: async () => {
            reads += 1;
            return channel;
          },
        },
        rest: {
          post: async (...args) => {
            sent.push(args);
            return { id: channel.id };
          },
        },
      },
      guildId,
    );
    await discord.personalRoleWelcome(
      channel.id,
      recipient,
      sharedRole,
      '{유저}님 {채널}에 어서오세요! @everyone <@&1448364184684200097>',
      'w123',
      () => true,
    );
    expect(reads).to.equal(2);
    expect(sent[0][1].body.content).to.equal(
      `<@${recipient}>님 room\\_$&에 어서오세요! @everyone <@&1448364184684200097>`,
    );
    expect(sent[0][1].body.content).not.to.include(`<#${channel.id}>`);
    expect(sent[0][1].body.allowed_mentions).to.deep.equal({
      parse: [],
      users: [recipient],
      roles: [],
      replied_user: false,
    });
    expect(sent[0][1].body.enforce_nonce).to.equal(true);
    channel.name = 'room_{역할}_$&';
    await discord.personalRoleWelcome(
      channel.id,
      recipient,
      sharedRole,
      '{유저} {채널} {역할} {역할} @everyone <@&1448364184684200097>',
      'w124',
      () => true,
    );
    expect(reads).to.equal(4);
    expect(sent[1][1].body.content).to.equal(
      `<@${recipient}> room\\_{역할}\\_$& <@&${sharedRole}> <@&${sharedRole}> @everyone <@&1448364184684200097>`,
    );
    expect(sent[1][1].body.allowed_mentions).to.deep.equal({
      parse: [],
      users: [recipient],
      roles: [sharedRole],
      replied_user: false,
    });
    guild.roles.cache.get(sharedRole).mentionable = false;
    await rejects(
      discord.personalRoleWelcome(
        channel.id,
        recipient,
        sharedRole,
        '{역할}',
        'w125',
        () => true,
      ),
      { message: 'PERSONAL_ROLE_WELCOME_MENTION' },
    );
    expect(sent).to.have.length(2);
    channel.permissionsFor = () =>
      new PermissionsBitField([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.MentionEveryone,
      ]);
    await discord.personalRoleWelcome(
      channel.id,
      recipient,
      sharedRole,
      '{역할}',
      'w125',
      () => true,
    );
    expect(sent[2][1].body.allowed_mentions.roles).to.deep.equal([sharedRole]);
    await rejects(
      discord.personalRoleWelcome(
        channel.id,
        recipient,
        sharedRole,
        '{유저}',
        'w123',
        () => false,
      ),
      { message: 'PERSONAL_ROLE_WELCOME_CANCELLED' },
    );
    expect(sent).to.have.length(3);
  });
  it('posts personal-role channel notices as new messages with only the configured role mention, including threads', async () => {
    const administrator = '1448364184684200097';
    const messages = [];
    const self = {};
    const channel = {
      id: '888888888888888888',
      guildId,
      type: ChannelType.GuildText,
      isThread: () => false,
      permissionsFor: () =>
        new PermissionsBitField([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.EmbedLinks,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.SendMessagesInThreads,
        ]),
    };
    const guild = { available: true, members: { fetchMe: async () => self } };
    const client = {
      isReady: () => true,
      guilds: { cache: new Map([[guildId, guild]]) },
      channels: { fetch: async () => channel },
      rest: {
        post: async (...args) => {
          messages.push(args);
          return { id: channel.id };
        },
      },
    };
    const discord = createXpDiscord(client, guildId);
    const body = {
      content: `<@&${administrator}>`,
      allowed_mentions: {
        parse: ['everyone'],
        users: [XP_OWNER_ID],
        roles: [guildId],
      },
    };
    await discord.personalRoleNotice(channel.id, body, 'p123456789012345678');
    channel.type = ChannelType.PublicThread;
    channel.isThread = () => true;
    await discord.personalRoleNotice(channel.id, body, 'p123456789012345678');
    expect(messages).to.have.length(2);
    expect(messages[0][0]).to.equal(`/channels/${channel.id}/messages`);
    expect(messages[0][1].body.allowed_mentions).to.deep.equal({
      parse: [],
      roles: [administrator],
      replied_user: false,
    });
    expect(messages[1][1].body.nonce).to.equal(messages[0][1].body.nonce);
    expect(messages[1][1].body.enforce_nonce).to.equal(true);
    channel.guildId = XP_OWNER_ID;
    let caught;
    try {
      await discord.personalRoleNotice(channel.id, body, 'p123456789012345678');
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).to.equal('PERSONAL_ROLE_NOTICE_CHANNEL');
    expect(messages).to.have.length(2);
  });
  it('fetches destination guild and owner freshly and registers commands only in the specified guild', async () => {
    const calls = [];
    const guild = {
      id: guildId,
      name: '서버',
      memberCount: 123,
      available: true,
      members: {
        fetch: async (options) => {
          calls.push(['owner', options]);
          return { user: { bot: false } };
        },
      },
    };
    const client = {
      isReady: () => true,
      guilds: {
        cache: new Map([[guildId, guild]]),
        fetch: async (options) => {
          calls.push(['guild', options]);
          return guild;
        },
      },
      rest: {
        put: async (...args) => {
          calls.push(['commands', ...args]);
        },
      },
    };
    const admin = createXpGuildAdmin(client, '555555555555555555');
    expect(await admin.inspect(guildId)).to.deep.equal({
      guildId,
      guildName: '서버',
      memberCount: 123,
    });
    expect(calls[0]).to.deep.equal(['guild', { guild: guildId, force: true }]);
    expect(calls[1]).to.deep.equal([
      'owner',
      { user: XP_OWNER_ID, force: true, cache: false },
    ]);
    await admin.commands(guildId, [{ name: '출석' }]);
    expect(calls[2]).to.deep.equal([
      'commands',
      `/applications/555555555555555555/guilds/${guildId}/commands`,
      { body: [{ name: '출석' }] },
    ]);
  });

  it('reports absent bot access and owner membership without masking unexpected Discord errors', async () => {
    const guild = {
      available: true,
      members: {
        fetch: async () => {
          throw Object.assign(new Error(), { code: 10007 });
        },
      },
    };
    const client = {
      isReady: () => true,
      guilds: { fetch: async () => guild },
    };
    const admin = createXpGuildAdmin(client, '555555555555555555');
    let caught;
    try {
      await admin.inspect(guildId);
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).to.equal('GUILD_OWNER_REQUIRED');
    client.guilds.fetch = async () => {
      throw Object.assign(new Error(), { code: 10004 });
    };
    try {
      await admin.inspect(guildId);
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).to.equal('GUILD_UNAVAILABLE');
    client.guilds.fetch = async () => {
      throw new Error('provider failure');
    };
    try {
      await admin.inspect(guildId);
    } catch (error) {
      caught = error;
    }
    expect(caught?.message).to.equal('provider failure');
  });
});

const guildId = '111111111111111111';
const userId = '222222222222222222';
const roleId = '333333333333333333';
const unsafeId = '444444444444444444';
const permissions = (...values) => new PermissionsBitField(values);

function fixture(store) {
  const calls = [];
  const role = {
    id: roleId,
    name: '역할',
    position: 2,
    managed: false,
    permissions: permissions(),
  };
  const dangerous = {
    id: unsafeId,
    name: '관리',
    position: 1,
    managed: false,
    permissions: permissions(PermissionFlagsBits.ManageRoles),
  };
  const self = {
    permissions: permissions(
      PermissionFlagsBits.ManageRoles,
      PermissionFlagsBits.ManageNicknames,
    ),
    roles: {
      highest: { comparePositionTo: (item) => (item.id === roleId ? 1 : -1) },
    },
  };
  const guild = {
    id: guildId,
    available: true,
    roles: {
      async fetch() {
        return new Map([
          [role.id, role],
          [dangerous.id, dangerous],
        ]);
      },
    },
    members: {
      me: self,
      async list() {
        return new Map([
          [member.id, member],
          [bot.id, bot],
        ]);
      },
      async fetchMe() {
        return self;
      },
      async fetch(input) {
        calls.push(input);
        return input.user
          ? member
          : new Map([
              [member.id, member],
              [bot.id, bot],
            ]);
      },
    },
  };
  const member = {
    id: userId,
    user: { bot: false, username: 'name' },
    guild,
    roles: {
      cache: new Map([[roleId, role]]),
      async add(id) {
        calls.push(['addRole', id]);
      },
    },
    joinedTimestamp: 12,
    displayName: '별명',
    nickname: '별명',
    manageable: true,
    async setNickname(name) {
      calls.push(['nickname', name]);
    },
  };
  const bot = { ...member, id: '555555555555555555', user: { bot: true } };
  const client = {
    user: { id: bot.id },
    isReady: () => true,
    guilds: { cache: new Map([[guildId, guild]]) },
    application: { id: '777777777777777777' },
    rest: {
      async put(route, { signal }) {
        signal.throwIfAborted();
        calls.push(['addRole', route.split('/').at(-1)]);
      },
      async delete(route, { signal }) {
        signal.throwIfAborted();
        calls.push(['removeRole', route.split('/').at(-1)]);
        member.roles.cache.delete(route.split('/').at(-1));
      },
      async patch(route, { body, signal }) {
        signal.throwIfAborted();
        calls.push(['nickname', body.nick]);
      },
    },
  };
  return {
    discord: createXpDiscord(client, guildId, store),
    calls,
    member,
    guild,
    client,
    role,
    bot,
  };
}

describe('Trusted Discord economy adapter', () => {
  for (const position of [1, 20]) {
    it(`creates a zero-permission shared role and places it above the lower marker from position ${position}`, async () => {
      const { discord, guild, client, role } = fixture();
      const createdId = '999999999999999991';
      const lower = { ...role, id: '1559964813814272020', position: 10 };
      const created = {
        ...role,
        id: createdId,
        name: 'Example 나눔',
        position,
        permissions: permissions(),
      };
      guild.members.me.roles.highest.comparePositionTo = () => 1;
      guild.roles.fetch = async () =>
        new Map([
          [role.id, role],
          [lower.id, lower],
          [created.id, created],
        ]);
      const post = sinon.spy(async (route, options) => {
        expect(route).to.equal(Routes.guildRoles(guildId));
        expect(options.body).to.deep.equal({
          name: 'Example 나눔',
          permissions: '0',
          hoist: false,
          mentionable: false,
        });
        return { id: createdId };
      });
      client.rest.post = post;
      const patch = sinon.stub(client.rest, 'patch').resolves([]);
      const onCreated = sinon.spy();
      await discord.createSharedPersonalRole('Example 나눔', {
        requestId: '888888888888888888',
        guard() {},
        onCreated,
      });
      expect(post.callCount).to.equal(1);
      expect(onCreated.firstCall.args).to.deep.equal([createdId]);
      await discord.positionCreatedPersonalRole(createdId, { guard() {} });
      expect(patch.firstCall.args[0]).to.equal(Routes.guildRoles(guildId));
      expect(patch.firstCall.args[1].body).to.deep.equal([
        { id: createdId, position: position < lower.position ? 10 : 11 },
      ]);
    });
  }

  it('reads current modal names and colors from the Gateway role cache without REST calls or stale snapshots', () => {
    const { discord, guild, role, calls } = fixture();
    guild.roles.cache = new Map([[role.id, role]]);
    role.colors = { primaryColor: 0x0012ab, secondaryColor: 0xcd3400 };
    const fetchRoles = sinon.spy(guild.roles, 'fetch');
    expect(discord.personalRoleAppearance(roleId)).to.deep.equal({
      name: role.name,
      primaryColor: 0x0012ab,
      secondaryColor: 0xcd3400,
    });
    role.color = 0;
    role.name = '새 역할 이름';
    delete role.colors;
    expect(discord.personalRoleAppearance(roleId)).to.deep.equal({
      name: '새 역할 이름',
      primaryColor: 0,
      secondaryColor: null,
    });
    guild.roles.cache.delete(roleId);
    expect(() => discord.personalRoleAppearance(roleId)).to.throw(
      'PERSONAL_ROLE_STALE',
    );
    expect(fetchRoles.callCount).to.equal(0);
    expect(calls).to.deep.equal([]);
  });

  it('counts all shared-role holders including bots without changing ordinary human-only member lists', async () => {
    const { discord, member } = fixture();
    member.user.username = '.sample.user.';
    const holders = await discord.personalRoleMembers(roleId);
    expect(holders).to.have.length(2);
    expect(holders[0]).to.include({
      displayName: '별명',
      username: '.sample.user.',
    });
    expect(holders.map((member) => member.bot)).to.deep.equal([false, true]);
    expect(await discord.members(roleId)).to.have.length(1);
  });

  it('pages fresh shared-role holders through REST without gateway requests or a first-page cap', async () => {
    const { discord, guild, member } = fixture();
    const gateway = sinon.spy(guild.members, 'fetch');
    const first = Array.from({ length: 1000 }, (_, index) => ({
      ...member,
      id: String(600000000000000000n + BigInt(index)),
      roles: { cache: new Map(index === 999 ? [[roleId, {}]] : []) },
    }));
    const last = {
      ...member,
      id: '600000000000001000',
      user: { ...member.user, bot: true },
    };
    const list = sinon.stub(guild.members, 'list');
    list.onFirstCall().resolves(new Map(first.map((item) => [item.id, item])));
    list.onSecondCall().resolves(new Map([[last.id, last]]));
    expect(
      (await discord.personalRoleMembers(roleId)).map(({ userId: id, bot }) => [
        id,
        bot,
      ]),
    ).to.deep.equal([
      [first.at(-1).id, false],
      [last.id, true],
    ]);
    expect(list.firstCall.args[0]).to.deep.equal({
      limit: 1000,
      after: undefined,
      cache: false,
    });
    expect(list.secondCall.args[0]).to.deep.equal({
      limit: 1000,
      after: first.at(-1).id,
      cache: false,
    });
    expect(gateway.called).to.equal(false);
  });

  it('rejects incomplete or nonadvancing holder pages instead of returning a partial quota count', async () => {
    const { discord, guild, member } = fixture();
    const first = Array.from({ length: 1000 }, (_, index) => ({
      ...member,
      id: String(600000000000000000n + BigInt(index)),
    }));
    const page = new Map(first.map((item) => [item.id, item]));
    const list = sinon.stub(guild.members, 'list');
    list.onFirstCall().resolves(page);
    list.onSecondCall().rejects(new Error('REST unavailable'));
    let caught;
    try {
      await discord.personalRoleMembers(roleId);
    } catch (error) {
      caught = error;
    }
    expect(caught?.message).to.equal('REST unavailable');
    list.reset();
    list.resolves(page);
    try {
      await discord.personalRoleMembers(roleId);
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).to.equal('UNAVAILABLE');
    expect(list.callCount).to.equal(2);
  });

  it('retains gateway rate-limit identity and retry delay without recording member-request payloads', () => {
    const error = Object.assign(new Error('private request details'), {
      name: 'GatewayRateLimitError',
      data: { opcode: 8, retry_after: 12.5, meta: { nonce: 'private nonce' } },
      payload: { user_ids: [userId] },
    });
    const detail = diagnosticError(error);
    expect(detail).to.include({
      name: 'GatewayRateLimitError',
      code: 'GATEWAY_RATE_LIMITED',
      retryAfterMs: 12500,
    });
    expect(JSON.stringify(detail)).not.to.include('private');
    expect(detail).not.to.have.property('payload');
    expect(detail).not.to.have.property('data');
  });

  it('keeps the personal-role exception scoped and rechecks dangerous permissions before grants', async () => {
    const store = new XpStore(':memory:');
    try {
      const { discord, role } = fixture(store);
      store.updateSettings(
        guildId,
        'personalroles',
        {
          owners: [
            {
              userId,
              personalRoleId: roleId,
              sharedRoleId: null,
              maxRecipients: 0,
            },
          ],
        },
        0,
        { userId: XP_OWNER_ID, roleIds: [], roles: await discord.roles() },
        Date.now(),
      );
      const safeRole = (await discord.roles()).find(
        (item) => item.id === roleId,
      );
      let caught;
      try {
        await discord.addRole(userId, roleId, { role: safeRole });
      } catch (error) {
        caught = error;
      }
      expect(caught?.code).to.equal('UNSAFE_ROLE');
      const guard = sinon.spy();
      await discord.addRole(userId, roleId, {
        role: safeRole,
        personalRole: true,
        guard,
      });
      expect(guard.calledOnce).to.equal(true);
      role.permissions = permissions(PermissionFlagsBits.Administrator);
      try {
        await discord.addRole(userId, roleId, {
          role: safeRole,
          personalRole: true,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught?.code).to.equal('UNSAFE_ROLE');
    } finally {
      store.close();
    }
  });

  it('sends exact guarded color/icon patches and an absolute two-role position swap', async () => {
    const store = new XpStore(':memory:');
    try {
      const { discord, role, guild, client } = fixture(store);
      const above = { ...role, id: unsafeId, position: 3 };
      guild.roles.fetch = async () =>
        new Map([
          [role.id, role],
          [above.id, above],
        ]);
      guild.members.me.roles.highest.comparePositionTo = () => 1;
      const sent = [];
      client.rest.patch = async (route, { body }) => {
        sent.push({ route, body });
      };
      const body = {
        colors: { primary_color: 1, secondary_color: 2, tertiary_color: null },
        icon: null,
      };
      await discord.editPersonalRole(roleId, body, { guard: () => {} });
      expect(sent[0]).to.deep.equal({
        route: `/guilds/${guildId}/roles/${roleId}`,
        body,
      });
      const guard = sinon.spy();
      await discord.promotePersonalRole(roleId, unsafeId, { guard });
      expect(guard.calledTwice).to.equal(true);
      expect(sent[1]).to.deep.equal({
        route: `/guilds/${guildId}/roles`,
        body: [
          { id: roleId, position: 3 },
          { id: unsafeId, position: 2 },
        ],
      });
    } finally {
      store.close();
    }
  });

  it('preserves author-only mention notifications and silent role tags in forum notices sent to Discord', async () => {
    const { discord, client } = fixture();
    let sent;
    client.rest.post = async (route, { body }) => {
      expect(route).to.equal(`/channels/${roleId}/messages`);
      sent = body;
      return { id: '888888888888888888' };
    };
    const body = {
      content: `<@${userId}>, 반응 15개 보상 1000xp와 <@&${roleId}> 지급해드렸습니다!`,
      allowed_mentions: { parse: [], users: [userId] },
    };
    await discord.forumNotice(roleId, body, 'silent-notice');
    expect(sent).to.deep.equal({
      ...body,
      nonce: 'silent-notice',
      enforce_nonce: true,
    });
  });

  it('normalizes video-only forum posts for reward eligibility and detects when the video is removed', async () => {
    const { discord, client } = fixture();
    const postId = '888888888888888888';
    const message = {
      author: { id: userId, bot: false },
      attachments: [
        { content_type: 'video/quicktime', filename: 'recording.mov' },
      ],
      embeds: [],
      reactions: [],
    };
    client.rest.get = async (route) => {
      if (route === `/channels/${postId}`)
        return { guild_id: guildId, parent_id: roleId };
      expect(route).to.equal(`/channels/${postId}/messages/${postId}`);
      return message;
    };
    expect(await discord.forumPost(postId)).to.deep.equal({
      id: postId,
      deleted: false,
      parentId: roleId,
      authorId: userId,
      authorBot: false,
      hasMedia: true,
      reactions: [],
    });
    message.attachments = [];
    expect((await discord.forumPost(postId)).hasMedia).to.equal(false);
    message.embeds = [{ type: 'video' }];
    expect((await discord.forumPost(postId)).hasMedia).to.equal(true);
  });

  it('creates and edits managed embeds without mentions and checks channel guild permissions', async () => {
    const { discord, client } = fixture();
    const calls = [];
    const channel = {
      guildId,
      type: ChannelType.GuildText,
      permissionsFor: () =>
        permissions(
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
        ),
    };
    client.channels = { fetch: async () => channel };
    client.rest.post = client.rest.patch = async (route, request) => {
      calls.push({ route, body: request.body });
      return { id: userId };
    };
    const body = {
      embeds: [{ title: '공지' }],
      allowed_mentions: { parse: ['everyone'] },
    };
    await discord.managedEmbedMessage(
      'create',
      roleId,
      null,
      body,
      'unique-nonce',
    );
    await discord.managedEmbedMessage('edit', roleId, userId, body);
    expect(calls[0].route).to.equal(`/channels/${roleId}/messages`);
    expect(calls[0].body).to.include({
      nonce: 'unique-nonce',
      enforce_nonce: true,
    });
    expect(calls[1].route).to.equal(`/channels/${roleId}/messages/${userId}`);
    for (const call of calls)
      expect(call.body.allowed_mentions).to.deep.equal({
        parse: [],
        replied_user: false,
      });
    channel.guildId = userId;
    await discord
      .managedEmbedMessage('create', roleId, null, body, 'nonce')
      .then(
        () => expect.fail('Expected a guild permission error'),
        (error) => expect(error.code).to.equal('LOG_CHANNEL'),
      );
    expect(calls).to.have.length(2);
  });

  it('removes managed messages idempotently after channel deletion without hiding access errors', async () => {
    const { discord, client } = fixture();
    for (const code of [10003, 10008, 50013]) {
      client.rest.delete = async () => {
        throw Object.assign(new Error('Discord failure'), { code });
      };
      if (code === 50013) {
        await discord.managedEmbedMessage('delete', roleId, userId).then(
          () => expect.fail('Expected a Discord access error'),
          (error) => expect(error.code).to.equal(code),
        );
      } else
        expect(
          await discord.managedEmbedMessage('delete', roleId, userId),
        ).to.equal(null);
    }
  });

  it('lists only server text/announcement channels in category order, caches reads and freshly checks permissions for log posts', async () => {
    const { discord, guild, client } = fixture();
    const channel = {
      id: roleId,
      guildId,
      name: '▸역할구매로그',
      type: ChannelType.GuildText,
      rawPosition: 2,
      parent: { name: '기록', rawPosition: 1 },
      permissionsFor: () =>
        permissions(
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
        ),
    };
    const other = {
      ...channel,
      id: unsafeId,
      type: ChannelType.GuildAnnouncement,
      rawPosition: 1,
    };
    const voice = { ...channel, id: userId, type: ChannelType.GuildVoice };
    let reads = 0;
    guild.channels = {
      fetch: async () => {
        reads += 1;
        return new Map([
          [channel.id, channel],
          [other.id, other],
          [voice.id, voice],
        ]);
      },
    };
    const posted = [];
    client.channels = { fetch: async () => channel };
    client.rest.post = async (path, request) => {
      posted.push({ path, request });
      return { id: userId };
    };
    const list = await discord.channels({ cached: true });
    expect(list.map((item) => item.id)).to.deep.equal([unsafeId, roleId]);
    expect(list[1]).to.include({
      name: '▸역할구매로그',
      categoryName: '기록',
      sendable: true,
    });
    await discord.channels({ cached: true });
    expect(reads).to.equal(1);
    discord.invalidateReadCache();
    await discord.channels({ cached: true });
    expect(reads).to.equal(2);
    await discord.logMessage(
      channel.id,
      {
        embeds: [{ title: '구매 완료' }],
        allowed_mentions: { parse: ['everyone'] },
      },
      'xl1',
    );
    expect(posted[0].request.body).to.include({
      nonce: 'xl1',
      enforce_nonce: true,
    });
    expect(posted[0].request.body.allowed_mentions).to.deep.equal({
      parse: [],
      replied_user: false,
    });
    for (const patch of [
      { guildId: userId },
      { type: ChannelType.PublicThread },
      { type: ChannelType.GuildForum },
      {
        permissionsFor: () =>
          permissions(
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
          ),
      },
    ]) {
      client.channels.fetch = async () => ({ ...channel, ...patch });
      let error;
      try {
        await discord.logMessage(channel.id, {}, 'xl1');
      } catch (caught) {
        error = caught;
      }
      expect(error.code).to.equal('LOG_CHANNEL');
    }
    expect(posted).to.have.length(1);
    client.channels.fetch = async () => {
      throw Object.assign(new Error('deleted'), { code: 10003 });
    };
    try {
      await discord.logChannel(channel.id);
    } catch (error) {
      expect(error.code).to.equal('LOG_CHANNEL');
    }
  });

  it('checks raffle channel guild and send/embed permissions before reserving experience', async () => {
    const { discord, client } = fixture();
    const channel = {
      guildId,
      isTextBased: () => true,
      isThread: () => false,
      permissionsFor: () => ({ has: () => true }),
    };
    client.channels = { fetch: async () => channel };
    await discord.raffleChannel(roleId);
    channel.guildId = '999999999999999999';
    let caught;
    try {
      await discord.raffleChannel(roleId);
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).to.equal('RAFFLE_CHANNEL');
    channel.guildId = guildId;
    channel.permissionsFor = () => ({ has: () => false });
    caught = null;
    try {
      await discord.raffleChannel(roleId);
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).to.equal('RAFFLE_CHANNEL');
  });

  it('uses stable Discord nonces, updates results and only replaces genuinely deleted messages', async () => {
    const { discord, client } = fixture();
    const calls = [];
    client.rest.post = async (route, { body }) => {
      calls.push({ route, body });
      return { id: userId };
    };
    client.rest.patch = async (route, { body }) => {
      calls.push({ route, body });
      return { id: userId };
    };
    const raffle = {
      id: 'a'.repeat(22),
      channel_id: roleId,
      message_id: null,
      state: 'announcing',
    };
    const body = { components: [], allowed_mentions: { parse: [] } };
    await discord.raffleMessage(raffle, body);
    await discord.raffleMessage(raffle, body);
    expect(calls[0].body).to.include({
      nonce: `r${raffle.id}`,
      enforce_nonce: true,
    });
    expect(calls[1].body.nonce).to.equal(calls[0].body.nonce);
    raffle.message_id = userId;
    raffle.state = 'cancelled';
    await discord.raffleMessage(raffle, body);
    expect(calls[2].route).to.equal(`/channels/${roleId}/messages/${userId}`);
    client.rest.patch = async () => {
      throw Object.assign(new Error('deleted'), { code: 10008 });
    };
    await discord.raffleMessage(raffle, body);
    expect(calls[3].body.nonce).to.equal(`e${raffle.id}`);
    client.rest.patch = async () => {
      throw new Error('offline');
    };
    let caught;
    try {
      await discord.raffleMessage(raffle, body);
    } catch (error) {
      caught = error;
    }
    expect(caught?.message).to.equal('offline');
    expect(calls).to.have.length(4);
  });

  it('closes the existing raffle silently and posts a new winner-only mention with a stable retry nonce', async () => {
    const { discord, client } = fixture();
    const calls = [];
    client.rest.patch = async (route, { body }) => {
      calls.push({ method: 'patch', route, body });
      return { id: userId };
    };
    let fail = true;
    client.rest.post = async (route, { body }) => {
      calls.push({ method: 'post', route, body });
      if (fail) {
        fail = false;
        throw new Error('connection lost after sending');
      }
      return { id: unsafeId };
    };
    const raffle = {
      id: 'b'.repeat(22),
      channel_id: roleId,
      message_id: userId,
      state: 'completed',
    };
    const body = {
      content: `<@${userId}>`,
      embeds: [{ title: '경험치 추첨 결과' }],
      components: [],
      allowed_mentions: { parse: [], users: [userId] },
    };
    let caught;
    try {
      await discord.raffleMessage(raffle, body);
    } catch (error) {
      caught = error;
    }
    expect(caught?.message).to.equal('connection lost after sending');
    expect(await discord.raffleMessage(raffle, body)).to.deep.equal({
      id: unsafeId,
    });
    expect(calls.map(({ method }) => method)).to.deep.equal([
      'patch',
      'post',
      'patch',
      'post',
    ]);
    for (const index of [0, 2]) {
      expect(calls[index].route).to.equal(
        `/channels/${roleId}/messages/${userId}`,
      );
      expect(calls[index].body).to.deep.equal({
        ...body,
        content: null,
        allowed_mentions: { parse: [] },
      });
    }
    for (const index of [1, 3]) {
      expect(calls[index].route).to.equal(`/channels/${roleId}/messages`);
      expect(calls[index].body).to.deep.equal({
        ...body,
        nonce: `e${raffle.id}`,
        enforce_nonce: true,
      });
    }
  });

  it('does not invalidate actor or role reads for repeated unrelated member updates', async () => {
    const { discord, guild, member } = fixture();
    const memberFetch = guild.members.fetch;
    const rolesFetch = guild.roles.fetch;
    let memberReads = 0;
    let roleReads = 0;
    guild.members.fetch = async (input) => {
      memberReads += 1;
      discord.invalidateReadCache('666666666666666666');
      return memberFetch(input);
    };
    guild.roles.fetch = async () => {
      roleReads += 1;
      discord.invalidateReadCache('666666666666666666');
      return rolesFetch();
    };
    expect(
      (await discord.member(userId, { cached: true })).roleIds,
    ).to.deep.equal([...member.roles.cache.keys()]);
    await discord.roles({ cached: true });
    discord.invalidateReadCache('666666666666666666');
    await discord.member(userId, { cached: true });
    await discord.roles({ cached: true });
    expect(memberReads).to.equal(1);
    expect(roleReads).to.equal(1);
  });

  it('does not retain revoked roles after member-event invalidation', async () => {
    const { discord, member } = fixture();
    expect(
      (await discord.member(userId, { cached: true })).roleIds,
    ).to.deep.equal([roleId]);
    member.roles.cache.clear();
    discord.invalidateReadCache();
    expect(
      (await discord.member(userId, { cached: true })).roleIds,
    ).to.deep.equal([]);
  });

  it('uses the latest member event after both read attempts were invalidated', async () => {
    const { discord, guild, member } = fixture();
    let reads = 0;
    guild.members.fetch = async () => {
      reads += 1;
      const old = {
        ...member,
        roles: { ...member.roles, cache: new Map([[roleId, {}]]) },
      };
      if (reads === 1) discord.invalidateReadCache(userId);
      else {
        member.roles.cache.clear();
        member.nickname = '최신 이름';
        discord.observeMember(member);
      }
      return old;
    };
    const value = await discord.member(userId, { cached: true });
    expect(value.roleIds).to.deep.equal([]);
    expect(value.nickname).to.equal('최신 이름');
    value.roleIds.push(unsafeId);
    expect(
      (await discord.member(userId, { cached: true })).roleIds,
    ).to.deep.equal([]);
    expect(reads).to.equal(2);
    await discord.member(userId);
    expect(reads).to.equal(3);
  });

  it('invalidates role metadata when the bot member changes but not for other members', async () => {
    const { discord, guild, member, bot } = fixture();
    const fetch = sinon.spy(guild.roles, 'fetch');
    expect((await discord.roles({ cached: true }))[0].manageable).to.equal(
      true,
    );
    discord.observeMember(member);
    await discord.roles({ cached: true });
    expect(fetch.callCount).to.equal(1);
    guild.members.me.permissions = permissions();
    discord.observeMember(bot);
    expect((await discord.roles({ cached: true }))[0].manageable).to.equal(
      false,
    );
    expect(fetch.callCount).to.equal(2);
    expect(() =>
      discord.observeMember({ ...member, guild: { id: 'other' } }),
    ).to.throw('INVALID_MEMBER');
  });

  it('invalidates but does not cache incomplete member-available events', async () => {
    const { discord, guild, member } = fixture();
    const fetch = sinon.spy(guild.members, 'fetch');
    await discord.member(userId, { cached: true });
    const incomplete = {
      ...member,
      joinedTimestamp: null,
      roles: { ...member.roles, cache: new Map([[unsafeId, {}]]) },
    };
    expect(discord.observeMember(incomplete)).to.equal(null);
    expect(
      (await discord.member(userId, { cached: true })).roleIds,
    ).to.deep.equal([roleId]);
    expect(fetch.callCount).to.equal(2);
    expect(discord.observeMember({ ...member, partial: true })).to.equal(null);
  });

  it('discards snapshots cached during role and nickname writes after those writes settle', async () => {
    for (const action of ['addRole', 'setNickname']) {
      const { discord, client, member, guild, role } = fixture();
      member.roles.cache.clear();
      const fetchRoles = sinon.spy(guild.roles, 'fetch');
      await discord.member(userId, { cached: true });
      await discord.roles({ cached: true });
      const method = action === 'addRole' ? 'put' : 'patch';
      client.rest[method] = async () => {
        await discord.member(userId, { cached: true });
        if (action === 'addRole') member.roles.cache.set(roleId, role);
        else member.nickname = '새 별명';
      };
      await discord[action](userId, action === 'addRole' ? roleId : '새 별명');
      const current = await discord.member(userId, { cached: true });
      if (action === 'addRole') expect(current.roleIds).to.deep.equal([roleId]);
      else expect(current.nickname).to.equal('새 별명');
      await discord.roles({ cached: true });
      expect(fetchRoles.callCount).to.equal(1);
    }
  });

  it('shares read lookups, isolates returned values and expires them after five seconds', async () => {
    const clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] });
    try {
      const { discord, calls } = fixture();
      const values = await Promise.all(
        Array.from({ length: 10 }, () =>
          discord.member(userId, { cached: true }),
        ),
      );
      expect(calls).to.have.length(1);
      values[0].roleIds.push(unsafeId);
      expect(
        (await discord.member(userId, { cached: true })).roleIds,
      ).to.deep.equal([roleId]);
      await discord.member(userId);
      expect(calls).to.have.length(2);
      clock.setSystemTime(6000);
      await discord.member(userId, { cached: true });
      expect(calls).to.have.length(3);
    } finally {
      clock.restore();
    }
  });

  it('shares read-only role snapshots but always fetches fresh roles for mutations', async () => {
    const { discord, guild, role } = fixture();
    const roles = sinon.spy(guild.roles, 'fetch');
    const self = sinon.spy(guild.members, 'fetchMe');
    await Promise.all(
      Array.from({ length: 6 }, () => discord.roles({ cached: true })),
    );
    expect(roles.calledOnce).to.equal(true);
    expect(self.calledOnce).to.equal(true);
    role.name = '변경된 역할';
    expect((await discord.roles())[0].name).to.equal(role.name);
    expect(roles.callCount).to.equal(2);
    discord.invalidateReadCache();
    expect((await discord.roles({ cached: true }))[0].name).to.equal(role.name);
    expect(roles.callCount).to.equal(3);
  });

  it('shares server and application emoji metadata for one minute and invalidates it after uploads', async () => {
    const { discord, guild, client } = fixture();
    client.rest.get = sinon.stub().resolves({
      items: [{ id: userId, name: 'app_dance', animated: true }],
    });
    client.rest.post = sinon.stub().resolves({
      id: userId,
      name: 'uploaded',
      animated: false,
    });
    const clock = sinon.useFakeTimers({ now: 0, toFake: ['Date'] });
    guild.emojis = {
      fetch: sinon.stub().resolves(
        new Map([
          [
            roleId,
            { id: roleId, name: 'dance', animated: true, available: true },
          ],
          [
            unsafeId,
            {
              id: unsafeId,
              name: 'unavailable',
              animated: false,
              available: false,
            },
          ],
        ]),
      ),
    };
    try {
      const values = await Promise.all(
        Array.from({ length: 3 }, () => discord.emojis({ cached: true })),
      );
      expect(guild.emojis.fetch.calledOnce).to.equal(true);
      expect(values[0]).to.deep.equal([
        { id: roleId, name: 'dance', animated: true, source: 'guild' },
        {
          id: userId,
          name: 'app_dance',
          animated: true,
          source: 'application',
        },
      ]);
      expect(client.rest.get.calledOnce).to.equal(true);
      expect(client.rest.get.firstCall.args[0]).to.equal(
        '/applications/777777777777777777/emojis',
      );
      values[0][0].name = 'modified';
      clock.setSystemTime(20000);
      expect((await discord.emojis({ cached: true }))[0].name).to.equal(
        'dance',
      );
      expect(guild.emojis.fetch.calledOnce).to.equal(true);
      clock.setSystemTime(60001);
      await discord.emojis({ cached: true });
      expect(guild.emojis.fetch.callCount).to.equal(2);
      discord.invalidateReadCache();
      await discord.emojis({ cached: true });
      expect(guild.emojis.fetch.callCount).to.equal(3);
      expect(
        await discord.createApplicationEmoji('uploaded', 'image-data'),
      ).to.deep.equal({
        id: userId,
        name: 'uploaded',
        animated: false,
        source: 'application',
      });
      expect(client.rest.post.firstCall.args[0]).to.equal(
        '/applications/777777777777777777/emojis',
      );
      expect(client.rest.post.firstCall.args[1].body).to.deep.equal({
        name: 'uploaded',
        image: 'image-data',
      });
      await discord.emojis({ cached: true });
      expect(client.rest.get.callCount).to.equal(4);
      client.rest.post.rejects(new Error('Discord unavailable'));
      try {
        await discord.createApplicationEmoji('failed', 'image-data');
        expect.fail('Failed uploads must be reported.');
      } catch (error) {
        expect(error.message).to.equal('Discord unavailable');
      }
      await discord.emojis({ cached: true });
      expect(client.rest.get.callCount).to.equal(5);
      client.isReady = () => false;
      try {
        await discord.emojis({ cached: true });
        expect.fail('Disconnected guild metadata must not be served.');
      } catch (error) {
        expect(error.message).to.include('unavailable');
      }
    } finally {
      clock.restore();
    }
  });

  it('retries invalidated reads using the newer shared lookup without returning revoked roles', async () => {
    const { discord, guild, member } = fixture();
    const releases = [];
    guild.members.fetch = () => {
      const snapshot = {
        ...member,
        roles: { ...member.roles, cache: new Map(member.roles.cache) },
      };
      return new Promise((resolve) => releases.push(() => resolve(snapshot)));
    };
    const old = discord.member(userId, { cached: true });
    member.roles.cache.clear();
    discord.invalidateReadCache();
    const current = discord.member(userId, { cached: true });
    releases[0]();
    const shared = discord.member(userId, { cached: true });
    expect(releases).to.have.length(2);
    releases[1]();
    const values = await Promise.all([old, current, shared]);
    for (const value of values) expect(value.roleIds).to.deep.equal([]);
    values[0].roleIds.push(unsafeId);
    expect(values[1].roleIds).to.deep.equal([]);
    expect(
      (await discord.member(userId, { cached: true })).roleIds,
    ).to.deep.equal([]);
    expect(releases).to.have.length(2);
  });

  it('bounds invalidation retries and never caches repeatedly invalidated snapshots', async () => {
    const { discord, guild, member } = fixture();
    let reads = 0;
    let invalidate = true;
    guild.members.fetch = async () => {
      reads += 1;
      if (invalidate) discord.invalidateReadCache();
      return member;
    };
    await discord.member(userId, { cached: true }).then(
      () =>
        expect.fail('Continuously invalidated metadata must fail explicitly.'),
      (error) => expect(error.code).to.equal('UNAVAILABLE'),
    );
    expect(reads).to.equal(2);
    invalidate = false;
    expect(
      (await discord.member(userId, { cached: true })).roleIds,
    ).to.deep.equal([roleId]);
    await discord.member(userId, { cached: true });
    expect(reads).to.equal(3);
  });

  it('does not repeat fresh mutation lookups or disguise provider errors during a retry', async () => {
    const { discord, guild, member } = fixture();
    let reads = 0;
    guild.members.fetch = async () => {
      reads += 1;
      discord.invalidateReadCache();
      return member;
    };
    await discord.member(userId);
    expect(reads).to.equal(1);
    guild.members.fetch = async () => {
      reads += 1;
      if (reads === 2) {
        discord.invalidateReadCache();
        return member;
      }
      throw new Error('offline');
    };
    await discord.member(userId, { cached: true }).then(
      () => expect.fail('A provider error must remain visible.'),
      (error) => expect(error.message).to.equal('offline'),
    );
    expect(reads).to.equal(3);
  });

  it('rejects an in-flight result if Discord disconnects before it resolves', async () => {
    const { discord, guild, member, client } = fixture();
    let release;
    guild.members.fetch = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const pending = discord.member(userId, { cached: true });
    client.isReady = () => false;
    release(member);
    await pending.then(
      () => expect.fail('Disconnected metadata must not be returned.'),
      (error) =>
        expect(error.message).to.equal('Discord guild is unavailable.'),
    );
  });

  it('does not cache missing members or failed requests', async () => {
    const { discord, guild, member } = fixture();
    let calls = 0;
    guild.members.fetch = async () => {
      calls += 1;
      if (calls === 1)
        throw Object.assign(new Error('missing'), { code: 10007 });
      if (calls === 2) throw new Error('offline');
      return member;
    };
    expect(await discord.member(userId, { cached: true })).to.equal(null);
    await discord.member(userId, { cached: true }).then(
      () => expect.fail('Provider failures must be visible.'),
      (error) => expect(error.message).to.equal('offline'),
    );
    expect((await discord.member(userId, { cached: true })).userId).to.equal(
      userId,
    );
    expect(calls).to.equal(3);
  });

  it('bounds read-cache entries instead of retaining every user indefinitely', async () => {
    const { discord, guild, member } = fixture();
    let calls = 0;
    guild.members.fetch = async ({ user }) => {
      calls += 1;
      return { ...member, id: user };
    };
    const users = Array.from({ length: 257 }, (_, index) =>
      String(700000000000000000n + BigInt(index)),
    );
    for (const id of users) await discord.member(id, { cached: true });
    expect(calls).to.equal(257);
    await discord.member(users[0], { cached: true });
    expect(calls).to.equal(258);
    await discord.member(users.at(-1), { cached: true });
    expect(calls).to.equal(258);
  });

  it('invalidates cached metadata on mutation attempts and refuses cached reads while disconnected', async () => {
    const { discord, calls, client } = fixture();
    await discord.member(userId, { cached: true });
    await discord.addRole(userId, roleId, { joinedAt: 12 });
    await discord.member(userId, { cached: true });
    expect(calls.filter((call) => !Array.isArray(call))).to.have.length(3);
    client.isReady = () => false;
    await discord.member(userId, { cached: true }).then(
      () => expect.fail('Disconnected sessions must not use cached metadata.'),
      (error) =>
        expect(error.message).to.equal('Discord guild is unavailable.'),
    );
  });

  it('forces fresh uncached member fetches and exposes normalized membership', async () => {
    const { discord, calls } = fixture();
    expect(await discord.member(userId)).to.deep.equal({
      userId,
      roleIds: [roleId],
      bot: false,
      joinedAt: 12,
      displayName: '별명',
      nickname: '별명',
      avatarUrl: null,
      manageable: true,
    });
    expect(calls[0]).to.deep.equal({ user: userId, force: true, cache: false });
  });

  it('uses guild avatars before user/default avatars and requests bounded static PNGs', async () => {
    const { discord, member } = fixture();
    const options = { extension: 'png', size: 128, forceStatic: true };
    member.displayAvatarURL = (actual) => {
      expect(actual).to.deep.equal(options);
      return 'guild-avatar';
    };
    member.user.displayAvatarURL = () => {
      throw new Error('Guild avatar must take precedence.');
    };
    expect((await discord.member(userId)).avatarUrl).to.equal('guild-avatar');
    delete member.displayAvatarURL;
    member.user.displayAvatarURL = (actual) => {
      expect(actual).to.deep.equal(options);
      return 'user-avatar';
    };
    expect((await discord.member(userId)).avatarUrl).to.equal('user-avatar');
    delete member.user.displayAvatarURL;
    expect((await discord.member(userId)).avatarUrl).to.equal(null);
  });

  it('treats unknown members as absent but does not hide Discord outages', async () => {
    const { discord, guild } = fixture();
    guild.members.fetch = async () => {
      throw Object.assign(new Error('missing'), { code: 10007 });
    };
    expect(await discord.member(userId)).to.equal(null);
    guild.members.fetch = async () => {
      throw new Error('offline');
    };
    let caught;
    try {
      await discord.member(userId);
    } catch (error) {
      caught = error;
    }
    expect(caught?.message).to.equal('offline');
  });

  it('classifies dangerous and hierarchy-blocked roles using the current bot member', async () => {
    const { discord } = fixture();
    expect(await discord.roles()).to.deep.equal([
      {
        id: roleId,
        name: '역할',
        color: 0,
        iconAvailable: false,
        gradientAvailable: false,
        position: 2,
        managed: false,
        permissionBits: '0',
        dangerous: false,
        manageable: true,
      },
      {
        id: unsafeId,
        name: '관리',
        color: 0,
        iconAvailable: false,
        gradientAvailable: false,
        position: 1,
        managed: false,
        permissionBits: String(PermissionFlagsBits.ManageRoles),
        dangerous: true,
        manageable: false,
      },
    ]);
  });

  it('reclassifies cached raw roles immediately when the owner changes the guild policy', async () => {
    const store = new XpStore(':memory:');
    try {
      const { discord, guild, role } = fixture(store);
      role.permissions = permissions(PermissionFlagsBits.MentionEveryone);
      const fetch = sinon.spy(guild.roles, 'fetch');
      expect((await discord.roles({ cached: true }))[0].dangerous).to.equal(
        true,
      );
      store.updateSettings(
        guildId,
        'rolepolicy',
        {
          blockedPermissions: DEFAULT_BLOCKED_ROLE_PERMISSIONS.filter(
            (id) => id !== 'MentionEveryone',
          ),
        },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        1,
      );
      expect((await discord.roles({ cached: true }))[0].dangerous).to.equal(
        false,
      );
      store.updateSettings(
        guildId,
        'rolepolicy',
        {
          blockedPermissions: [...DEFAULT_BLOCKED_ROLE_PERMISSIONS],
        },
        1,
        { userId: XP_OWNER_ID, roleIds: [] },
        2,
      );
      expect((await discord.roles({ cached: true }))[0].dangerous).to.equal(
        true,
      );
      expect(fetch.callCount).to.equal(1);
    } finally {
      store.close();
    }
  });

  it('rechecks policy after the final member fetch and before dispatching a role grant', async () => {
    const store = new XpStore(':memory:');
    try {
      store.updateSettings(
        guildId,
        'rolepolicy',
        { blockedPermissions: [] },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        1,
      );
      const { discord, guild, role, calls } = fixture(store);
      role.permissions = permissions(PermissionFlagsBits.MentionEveryone);
      const snapshot = (await discord.roles())[0];
      const fetch = guild.members.fetch;
      guild.members.fetch = async (input) => {
        const result = await fetch(input);
        store.updateSettings(
          guildId,
          'rolepolicy',
          { blockedPermissions: ['MentionEveryone'] },
          1,
          { userId: XP_OWNER_ID, roleIds: [] },
          2,
        );
        return result;
      };
      let caught;
      try {
        await discord.addRole(userId, roleId, { joinedAt: 12, role: snapshot });
      } catch (error) {
        caught = error;
      }
      expect(caught?.code).to.equal('UNSAFE_ROLE');
      expect(
        calls.filter((call) => Array.isArray(call) && call[0] === 'addRole'),
      ).to.deep.equal([]);
    } finally {
      store.close();
    }
  });

  it('applies policy updates made while an asynchronous role read is still in flight', async () => {
    const store = new XpStore(':memory:');
    try {
      const { discord, guild, role } = fixture(store);
      role.permissions = permissions(PermissionFlagsBits.MentionEveryone);
      let release;
      let started;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      const reading = new Promise((resolve) => {
        started = resolve;
      });
      const fetch = guild.roles.fetch;
      guild.roles.fetch = async () => {
        started();
        await pending;
        return fetch();
      };
      const result = discord.roles({ cached: true });
      await reading;
      store.updateSettings(
        guildId,
        'rolepolicy',
        { blockedPermissions: [] },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        1,
      );
      release();
      expect((await result)[0].dangerous).to.equal(false);
    } finally {
      store.close();
    }
  });

  it('returns only current humans and applies optional role filters', async () => {
    const { discord, member } = fixture();
    expect(await discord.members(roleId)).to.deep.equal([
      normalizeDiscordMember(member),
    ]);
    expect(await discord.members(unsafeId)).to.deep.equal([]);
  });

  it('checks join generation immediately before role and nickname side effects', async () => {
    const { discord, calls } = fixture();
    for (const action of [
      () => discord.addRole(userId, roleId, { joinedAt: 1 }),
      () => discord.removeRole(userId, roleId, { joinedAt: 1 }),
      () => discord.setNickname(userId, '이름', { joinedAt: 1 }),
    ]) {
      let caught;
      try {
        await action();
      } catch (error) {
        caught = error;
      }
      expect(caught?.message).to.equal('STALE_MEMBER');
    }
    expect(calls.filter(Array.isArray)).to.have.length(0);
    await discord.addRole(userId, roleId, { joinedAt: 12 });
    await discord.setNickname(userId, null, { joinedAt: 12 });
    expect(calls.filter(Array.isArray)).to.deep.equal([
      ['addRole', roleId],
      ['nickname', null],
    ]);
  });

  it('fences role removals after member lookup, uses the role DELETE endpoint and invalidates cached membership', async () => {
    const { discord, calls, client } = fixture();
    expect((await discord.member(userId)).roleIds).to.deep.equal([roleId]);
    let guardCalls = 0;
    const guard = () => {
      guardCalls += 1;
      throw new XpError('LEVEL_ROLE_STALE');
    };
    for (const action of ['addRole', 'removeRole']) {
      let caught;
      try {
        await discord[action](userId, roleId, { joinedAt: 12, guard });
      } catch (error) {
        caught = error;
      }
      expect(caught?.message).to.equal('LEVEL_ROLE_STALE');
    }
    expect(guardCalls).to.equal(2);
    expect(calls.filter(Array.isArray)).to.have.length(0);
    const original = client.rest.delete;
    let path;
    client.rest.delete = (route, options) => {
      path = route;
      return original(route, options);
    };
    await discord.removeRole(userId, roleId, { joinedAt: 12 });
    expect(path).to.equal(
      `/guilds/${guildId}/members/${userId}/roles/${roleId}`,
    );
    expect(calls.filter(Array.isArray)).to.deep.equal([['removeRole', roleId]]);
    expect((await discord.member(userId)).roleIds).to.deep.equal([]);
  });

  it('reports nickname permission failures and refuses disconnected guild calls', async () => {
    const { discord, member, guild, client } = fixture();
    guild.members.me.permissions = permissions();
    expect(normalizeDiscordMember(member).manageable).to.equal(false);
    client.isReady = () => false;
    let caught;
    try {
      await discord.member(userId);
    } catch (error) {
      caught = error;
    }
    expect(caught?.message).to.equal('Discord guild is unavailable.');
  });
});
