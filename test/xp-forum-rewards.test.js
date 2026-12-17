import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import {
  forumPostHasMedia,
  validateForumRewardSettings,
} from '../src/xp-forum-rewards.js';

const guildId = '111111111111111111';
const userId = '222222222222222222';
const forumId = '333333333333333333';
const roleA = '444444444444444444';
const roleB = '555555555555555555';
const adminRole = '666666666666666666';
const logChannel = '777777777777777777';
const DISCORD_EPOCH = 1420070400000n;
const snowflakeAt = (time, n = 0) =>
  String(((BigInt(time) - DISCORD_EPOCH) << 22n) + BigInt(n));

describe('Forum reward settings validation', () => {
  it('allows the same reward role across forums but not within one forum', () => {
    const settings = {
      enabled: true,
      adminRoleIds: [],
      forums: [
        {
          channelId: forumId,
          roleMode: 'keep',
          tiers: [{ count: 10, xp: 0, roleId: roleA }],
        },
        {
          channelId: '888888888888888888',
          roleMode: 'highest',
          tiers: [{ count: 20, xp: 0, roleId: roleA }],
        },
      ],
    };
    const isObject = (value) =>
      typeof value === 'object' && value !== null && !Array.isArray(value);
    assert.equal(validateForumRewardSettings(settings, isObject), true);
    settings.forums[1].tiers.push({ count: 30, xp: 0, roleId: roleA });
    assert.equal(validateForumRewardSettings(settings, isObject), false);
  });
});

describe('Forum reaction rewards', () => {
  let store,
    economy,
    members,
    posts,
    users,
    logs,
    notices,
    now,
    access,
    fetches;
  beforeEach(() => {
    now = 1800000000000;
    access = true;
    fetches = 0;
    store = new XpStore(':memory:');
    store.database
      .prepare('UPDATE xp_history_policy SET introduced_at=?')
      .run(now);
    members = new Map(
      [XP_OWNER_ID, userId].map((id) => [
        id,
        {
          userId: id,
          bot: false,
          joinedAt: 1,
          roleIds: [],
          nickname: null,
          displayName: 'member',
          manageable: true,
        },
      ]),
    );
    for (const id of members.keys()) store.activate(guildId, id, now, 1);
    posts = new Map();
    users = new Map();
    logs = [];
    notices = [];
    const roleNames = { [roleA]: '골드', [roleB]: '다이아' };
    const roles = [roleA, roleB, adminRole].map((id) => ({
      id,
      name: roleNames[id] ?? id,
      managed: false,
      dangerous: false,
      manageable: true,
    }));
    const change = async (id, role, expected, add) => {
      expected.guard();
      const member = members.get(id);
      member.roleIds = member.roleIds
        .filter((value) => value !== role)
        .concat(add ? [role] : []);
    };
    economy = new XpEconomy(store, {
      guildId,
      clock: () => now,
      rng: () => 0,
      discord: {
        member: async (id) => structuredClone(members.get(id) ?? null),
        roles: async () => structuredClone(roles),
        addRole: (id, role, expected) => change(id, role, expected, true),
        removeRole: (id, role, expected) => change(id, role, expected, false),
        logChannel: async () => ({ id: logChannel }),
        logMessage: async (channelId, body) => {
          logs.push(body);
          return { id: snowflakeAt(now, logs.length) };
        },
        forumNotice: async (channelId, body) => {
          if (!posts.has(channelId))
            throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
          notices.push({ channelId, body });
          return { id: snowflakeAt(now, 500 + notices.length) };
        },
        forums: async () => [{ id: forumId, readable: true }],
        messageContentAccess: async () => access,
        forumPost: async (id) => {
          fetches += 1;
          return posts.has(id)
            ? {
                ...structuredClone(posts.get(id)),
                hasMedia: forumPostHasMedia(posts.get(id)),
              }
            : { deleted: true };
        },
        reactionUsers: async (id, emoji, { type, after }) => {
          const list = (users.get(`${id}:${emoji}:${type}`) ?? []).filter(
            (user) => !after || BigInt(user.id) > BigInt(after),
          );
          return list.slice(0, 100);
        },
      },
    });
  });
  afterEach(async () => {
    await economy.close();
    store.close();
  });

  const configure = (patch) =>
    economy.execute('settings.update', XP_OWNER_ID, {
      section: 'forumrewards',
      version: store.settings(guildId, 'forumrewards').version,
      patch,
    });
  const enable = (roleMode = 'keep') =>
    configure({
      enabled: true,
      adminRoleIds: [adminRole],
      forums: [
        {
          channelId: forumId,
          roleMode,
          tiers: [
            { count: 2, xp: 100, roleId: roleA },
            { count: 4, xp: 300, roleId: roleB },
          ],
        },
      ],
    });
  const reactors = (count, extra = []) =>
    Array.from({ length: count }, (_, index) => ({
      id: String(800000000000000000n + BigInt(index)),
      bot: false,
    })).concat(extra);
  const post = (
    reactions,
    {
      attachments = [{ content_type: 'image/png' }],
      embeds = [],
      created = now + 1,
    } = {},
  ) => {
    const id = snowflakeAt(created);
    posts.set(id, {
      id,
      deleted: false,
      parentId: forumId,
      authorId: userId,
      authorBot: false,
      attachments,
      embeds,
      reactions: [
        { emoji: '%F0%9F%91%8D', count: reactions.length, burst: false },
      ],
    });
    users.set(`${id}:%F0%9F%91%8D:0`, reactions);
    return id;
  };
  const process = async (id, options) => {
    economy.forum.signal(id, forumId, options);
    now += 5 * 60000;
    await economy.forum.tick();
  };
  const edited = (id) => process(id, { content: true });
  const drainRoles = async () => {
    for (let i = 0; i < 10; i += 1) await economy.tick();
    await economy.forum.running;
  };
  const balance = () =>
    Math.floor(store.member(guildId, userId).xp_milli / 1000);
  const deliveries = () =>
    store.database
      .prepare(
        "SELECT event_key, payload_json FROM xp_log_deliveries WHERE kind = 'forum' ORDER BY id",
      )
      .all();

  it('detects image and video attachments and embeds but not audio or link previews', () => {
    for (const attachment of [
      { content_type: 'image/png' },
      { filename: 'photo.JPG' },
      { content_type: 'video/quicktime', filename: 'recording.mov' },
      { content_type: 'video/mp4' },
      { filename: 'recording.MOV' },
      { filename: 'recording.MP4' },
      { filename: 'recording.webm' },
    ])
      assert.equal(
        forumPostHasMedia({ attachments: [attachment] }),
        true,
        JSON.stringify(attachment),
      );
    for (const type of ['image', 'gifv', 'video'])
      assert.equal(forumPostHasMedia({ embeds: [{ type }] }), true, type);
    assert.equal(
      forumPostHasMedia({
        attachments: [
          { filename: 'a.txt', content_type: 'text/plain' },
          { filename: 'a.mp3', content_type: 'audio/mpeg' },
        ],
        embeds: [
          { type: 'link', thumbnail: { url: 'https://example.com/a.png' } },
        ],
      }),
      false,
    );
    assert.equal(forumPostHasMedia({}), false);
  });

  it('rejects unordered tiers, duplicate roles and roles shared with other features', async () => {
    await assert.rejects(
      configure({
        enabled: true,
        adminRoleIds: [],
        forums: [
          {
            channelId: forumId,
            roleMode: 'keep',
            tiers: [
              { count: 4, xp: 1, roleId: null },
              { count: 2, xp: 1, roleId: null },
            ],
          },
        ],
      }),
      { code: 'INVALID_SETTINGS' },
    );
    await assert.rejects(
      configure({
        enabled: true,
        adminRoleIds: [],
        forums: [
          {
            channelId: forumId,
            roleMode: 'keep',
            tiers: [
              { count: 2, xp: 1, roleId: roleA },
              { count: 4, xp: 1, roleId: roleA },
            ],
          },
        ],
      }),
      { code: 'INVALID_SETTINGS' },
    );
    await economy.execute('settings.update', XP_OWNER_ID, {
      section: 'levelroles',
      version: store.settings(guildId, 'levelroles').version,
      patch: {
        enabled: true,
        rules: [{ roleId: roleA, fromLevel: 0, removeLevel: null }],
      },
    });
    await assert.rejects(enable(), { code: 'FORUM_ROLE_CONFLICT' });
  });

  it('awards each reached tier once, excluding the author and bots, and ignores older posts', async () => {
    await enable();
    const old = post(reactors(5), { created: now - 1000 });
    await process(old);
    assert.equal(balance(), 0);

    const id = post(
      reactors(2, [
        { id: userId, bot: false },
        { id: '999999999999999999', bot: true },
      ]),
    );
    await process(id);
    assert.equal(balance(), 100);
    users.set(`${id}:%F0%9F%91%8D:0`, reactors(5));
    posts.get(id).reactions[0].count = 5;
    await process(id);
    await process(id);
    assert.equal(balance(), 400);
    await drainRoles();
    assert.deepEqual(members.get(userId).roleIds.sort(), [roleA, roleB]);

    users.set(`${id}:%F0%9F%91%8D:0`, reactors(1));
    posts.get(id).reactions[0].count = 1;
    await process(id);
    await drainRoles();
    assert.equal(balance(), 400);
    assert.deepEqual(members.get(userId).roleIds.sort(), [roleA, roleB]);
    assert.deepEqual(
      deliveries().map((row) => row.event_key),
      [],
      'no log channel configured',
    );
    assert.deepEqual(
      notices.map(({ channelId, body }) => [channelId, body.content]),
      [
        [
          id,
          `<@${userId}>, 반응 2개 보상 100xp와 <@&${roleA}> 지급해드렸습니다!`,
        ],
        [
          id,
          `<@${userId}>, 반응 4개 보상 300xp와 <@&${roleB}> 지급해드렸습니다!`,
        ],
      ],
    );
    for (const { body } of notices) {
      assert.deepEqual(body.allowed_mentions, { parse: [], users: [userId] });
      assert.equal(body.flags, undefined);
    }
  });

  it('notifies the post of XP-only grants and the total XP recovered without role text', async () => {
    await configure({
      enabled: true,
      adminRoleIds: [],
      forums: [
        {
          channelId: forumId,
          roleMode: 'keep',
          tiers: [
            { count: 2, xp: 100, roleId: null },
            { count: 4, xp: 300, roleId: null },
          ],
        },
      ],
    });
    const id = post(reactors(5));
    await process(id);
    await drainRoles();
    posts.get(id).attachments = [];
    await edited(id);
    await drainRoles();

    assert.deepEqual(
      notices.map(({ channelId, body }) => [channelId, body.content]),
      [
        [id, `<@${userId}>, 반응 2개 보상 100xp 지급해드렸습니다!`],
        [id, `<@${userId}>, 반응 4개 보상 300xp 지급해드렸습니다!`],
        [id, '포스트 파일 삭제로 인해, 지급되었던 보상 400xp 회수하였습니다.'],
      ],
    );
    for (const { body } of notices.slice(0, 2)) {
      assert.deepEqual(body.allowed_mentions, { parse: [], users: [userId] });
      assert.equal(body.flags, undefined);
    }
    assert.deepEqual(notices.at(-1).body.allowed_mentions, { parse: [] });
    assert.equal(notices.at(-1).body.flags, MessageFlags.SuppressNotifications);
    assert.equal(balance(), 0);
  });

  it('keeps only the highest tier role and silently tags only that role when revoking it', async () => {
    await enable('highest');
    const id = post(reactors(4));
    await process(id);
    await drainRoles();
    assert.deepEqual(members.get(userId).roleIds, [roleB]);

    posts.get(id).attachments = [];
    await edited(id);
    await drainRoles();
    assert.deepEqual(members.get(userId).roleIds, []);
    assert.equal(
      notices.at(-1).body.content,
      `포스트 파일 삭제로 인해, 지급되었던 보상 400xp와 <@&${roleB}> 회수하였습니다.`,
    );
    assert.deepEqual(notices.at(-1).body.allowed_mentions, { parse: [] });
    assert.equal(notices.at(-1).body.flags, MessageFlags.SuppressNotifications);
  });

  it('awards video-only posts once, keeps rewards while either media type remains and revokes after the last video is removed', async () => {
    await enable();
    const video = {
      content_type: 'video/quicktime',
      filename: 'recording.mov',
    };
    const image = { content_type: 'image/png', filename: 'photo.png' };
    const id = post(reactors(4), { attachments: [video] });
    await process(id);
    await process(id);
    await drainRoles();
    assert.equal(balance(), 400);
    assert.deepEqual(members.get(userId).roleIds.sort(), [roleA, roleB]);

    for (const attachments of [
      [image, video],
      [image],
      [image, video],
      [video],
    ]) {
      posts.get(id).attachments = attachments;
      await edited(id);
      assert.equal(
        balance(),
        400,
        'remaining images or videos preserve rewards',
      );
      assert.equal(economy.forum.tracked(id).state, 'active');
    }

    posts.get(id).attachments = [
      { content_type: 'text/plain', filename: 'a.txt' },
    ];
    await edited(id);
    await drainRoles();
    assert.equal(balance(), 0);
    assert.deepEqual(members.get(userId).roleIds, []);
    assert.equal(economy.forum.tracked(id).revoke_reason, 'MEDIA_REMOVED');
    assert.equal(
      notices.at(-1).body.content,
      `포스트 파일 삭제로 인해, 지급되었던 보상 400xp와 <@&${roleA}>, <@&${roleB}> 회수하였습니다.`,
    );

    posts.get(id).attachments = [video];
    await edited(id);
    assert.equal(
      balance(),
      0,
      'restoring videos must not re-award revoked tiers',
    );
  });

  it('revokes when images are removed, recovers up to the balance, mentions admins and never re-awards', async () => {
    await economy.execute('settings.update', XP_OWNER_ID, {
      section: 'logs',
      version: store.settings(guildId, 'logs').version,
      patch: { forum: logChannel },
    });
    await enable();
    const first = post(reactors(2));
    await process(first);
    const second = post(reactors(2), { created: now + 2 });
    await process(second);
    await drainRoles();
    assert.equal(balance(), 200);
    assert.deepEqual(members.get(userId).roleIds, [roleA]);

    await economy.execute('xp.adjust', XP_OWNER_ID, {
      userId,
      amount: 150,
      operation: 'remove',
      reason: 'test',
      key: 'spend',
    });
    posts.get(first).attachments = [];
    await edited(first);
    await drainRoles();
    assert.equal(balance(), 0);
    assert.deepEqual(
      members.get(userId).roleIds,
      [roleA],
      'role stays while another post still earns it',
    );
    const revoke = deliveries().find((row) =>
      row.event_key.endsWith(`${first}:revoke`),
    );
    const payload = JSON.parse(revoke.payload_json);
    assert.equal(payload.content, `<@&${adminRole}>`);
    assert.deepEqual(payload.allowed_mentions.roles, [adminRole]);

    assert.equal(
      notices.at(-1).body.content,
      '포스트 파일 삭제로 인해, 지급되었던 보상 50xp 회수하였습니다.',
    );
    assert.deepEqual(notices.at(-1).body.allowed_mentions, { parse: [] });

    posts.get(first).attachments = [{ content_type: 'image/png' }];
    await edited(first);
    assert.equal(balance(), 0);

    posts.delete(second);
    await edited(second);
    await drainRoles();
    assert.deepEqual(members.get(userId).roleIds, []);
    const lost = store.database
      .prepare(
        'SELECT delivered_at, error_code, message_id FROM xp_log_deliveries WHERE event_key = ?',
      )
      .get(`forum:${second}:revoke:notice`);
    assert.equal(lost.error_code, '10003', 'deleted posts are not retried');
    assert.ok(lost.delivered_at);
    assert.equal(lost.message_id, null);
    assert.equal(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_forum_posts WHERE state = 'revoked'",
        )
        .get().n,
      2,
    );
  });

  it('pauses processing without content access instead of revoking', async () => {
    await enable();
    const id = post(reactors(2));
    await process(id);
    assert.equal(balance(), 100);
    access = false;
    posts.get(id).attachments = [];
    await edited(id);
    assert.equal(balance(), 100, 'stale cached access must not revoke');
    economy.forum.access = null;
    await edited(id);
    assert.equal(balance(), 100);
    access = true;
    economy.forum.access = null;
    await edited(id);
    assert.equal(balance(), 0);
  });

  it('batches reaction checks and skips reaction checks on finished posts', async () => {
    await enable();
    const id = post(reactors(4));
    economy.forum.signal(id, forumId);
    now += 60000;
    economy.forum.signal(id, forumId);
    await economy.forum.tick();
    assert.equal(fetches, 0, 'reaction checks wait for the batch window');
    now += 4 * 60000;
    await economy.forum.tick();
    assert.equal(fetches, 1);
    assert.equal(balance(), 400);

    await process(id);
    await process(id);
    assert.equal(fetches, 1, 'finished posts ignore reaction signals');

    posts.get(id).attachments = [];
    economy.forum.signal(id, forumId);
    economy.forum.signal(id, forumId, { content: true });
    now += 5000;
    await economy.forum.tick();
    assert.equal(fetches, 2, 'edits stay prompt even after reactions');
    assert.equal(balance(), 0);
  });
});
