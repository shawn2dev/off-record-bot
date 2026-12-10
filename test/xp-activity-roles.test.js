import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { XpStore } from '../src/xp-store.js';
import { XpTracker } from '../src/xp-tracker.js';
import { XpEconomy } from '../src/xp-economy.js';
import { defaultXpSettings, XP_OWNER_ID } from '../src/xp-settings.js';

const guildId = '111111111111111111';
const userId = '222222222222222222';
const roleId = '333333333333333333';
const otherRoleId = '444444444444444444';
const actor = { userId: XP_OWNER_ID, roleIds: [] };

describe('Activity reward role exclusions', () => {
  let store;
  let economy;
  beforeEach(() => {
    store = new XpStore(':memory:');
    for (const id of [userId, XP_OWNER_ID]) store.activate(guildId, id, 0, 1);
  });
  afterEach(async () => {
    await economy?.close();
    economy = null;
    store.close();
  });
  const save = (patch, timestamp = 0, member = actor, version = null) =>
    store.updateSettings(
      guildId,
      'activity',
      patch,
      version ?? store.settings(guildId, 'activity').version,
      member,
      timestamp,
    );
  const observe = (roles, timestamp = 0, id = userId) =>
    store.observeMemberRoles(guildId, id, roles, timestamp);
  const member = (roles = [], id = userId) => ({
    id,
    guild: { id: guildId },
    joinedTimestamp: 1,
    user: { bot: false },
    roles: { cache: new Map(roles.map((role) => [role, {}])) },
  });

  it('normalizes old activity rows without a migration, rewrite, version bump or audit entry', () => {
    save({ messageXp: 8 });
    const legacy = { ...defaultXpSettings('activity'), messageXp: 8 };
    delete legacy.excludedRoleIds;
    const json = JSON.stringify(legacy);
    store.database.prepare('UPDATE xp_settings SET value_json = ?').run(json);
    const schema = store.database
      .prepare('PRAGMA user_version')
      .get().user_version;
    expect(store.settings(guildId, 'activity')).to.deep.equal({
      version: 1,
      value: { ...legacy, excludedRoleIds: [] },
    });
    expect(
      store.database.prepare('SELECT value_json FROM xp_settings').get()
        .value_json,
    ).to.equal(json);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_audit').get().n,
    ).to.equal(1);
    expect(
      store.database.prepare('PRAGMA user_version').get().user_version,
    ).to.equal(schema);
    save({ voiceXp: 0 });
    expect(
      store.settings(guildId, 'activity').value.excludedRoleIds,
    ).to.deep.equal([]);
  });

  it('validates distinct snowflake strings, limits and authorization before any voice settlement', () => {
    observe([]);
    store.voice(guildId, userId, 'voice', 1, 0);
    for (const excludedRoleIds of [
      null,
      roleId,
      {},
      [roleId, roleId],
      [Number(roleId)],
      ['bad-role'],
      Array.from({ length: 101 }, (_, index) =>
        String(BigInt(roleId) + BigInt(index)),
      ),
    ])
      expect(() => save({ excludedRoleIds }, 300000)).to.throw(
        'INVALID_SETTINGS',
      );
    expect(() =>
      save({ excludedRoleIds: [roleId] }, 300000, { userId, roleIds: [] }),
    ).to.throw('FORBIDDEN');
    expect(() =>
      save({ excludedRoleIds: [roleId] }, 300000, actor, 9),
    ).to.throw('SETTINGS_CONFLICT');
    expect(store.session(guildId, userId).updatedAt).to.equal(0);
    expect(store.profile(guildId, userId).xp).to.equal(0);
    expect(store.activityRoleStatus(guildId, userId)).to.equal('allowed');
    expect(store.settings(guildId, 'activity').version).to.equal(0);
  });

  it('excludes any selected role, retains activity statistics and does not consume message cooldown', () => {
    save({ excludedRoleIds: [roleId, otherRoleId] });
    observe([otherRoleId]);
    expect(store.message(guildId, userId, 'excluded', 1000)).to.equal(0);
    store.voice(guildId, userId, 'voice', 1, 0);
    store.checkpoint(450000);
    expect(store.profile(guildId, userId)).to.include({
      xp: 0,
      messages: 1,
      voiceMs: 450000,
    });
    expect(store.member(guildId, userId).last_message_at).to.equal(null);
    observe([], 450001);
    expect(store.message(guildId, userId, 'eligible', 450001)).to.equal(4000);
    expect(store.message(guildId, userId, 'excluded', 450002)).to.equal(0);
  });

  it('blocks attendance before any record, summary, XP or day consumption, even with zero rewards', () => {
    save({ excludedRoleIds: [roleId] });
    observe([roleId]);
    store.updateSettings(guildId, 'attendance', { rewardXp: 0 }, 0, actor, 0);
    expect(() => store.checkIn(guildId, userId, 1000)).to.throw(
      'REWARD_ROLE_EXCLUDED',
    );
    for (const table of ['xp_attendance', 'xp_attendance_summary', 'xp_ledger'])
      expect(
        store.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
      ).to.equal(0);
    observe([], 1001);
    expect(store.checkIn(guildId, userId, 1001)).to.include({
      awarded: true,
      rewardXp: 0,
      total: 1,
      streak: 1,
    });
    observe([roleId], 1002);
    expect(() => store.checkIn(guildId, userId, 1002)).to.throw(
      'REWARD_ROLE_EXCLUDED',
    );
    expect(store.attendanceProfile(guildId, userId, 1002)).to.include({
      total: 1,
      streak: 1,
    });
  });

  it('does not alter previous attendance and allows a later same-day check-in after role removal', () => {
    observe([]);
    expect(store.checkIn(guildId, userId, 0).total).to.equal(1);
    save({ excludedRoleIds: [roleId] }, 1);
    observe([roleId], 1);
    expect(() => store.checkIn(guildId, userId, 86400000)).to.throw(
      'REWARD_ROLE_EXCLUDED',
    );
    expect(store.attendanceProfile(guildId, userId, 86400000)).to.include({
      total: 1,
    });
    observe([], 86400001);
    expect(store.checkIn(guildId, userId, 86400001)).to.include({
      total: 2,
      streak: 2,
      rewardXp: 500,
    });
  });

  it('fails closed with an explicit error on unknown roles instead of creating attendance', () => {
    save({ excludedRoleIds: [roleId] });
    expect(store.canEarnActivityXp(guildId, userId)).to.equal(false);
    expect(store.message(guildId, userId, 'unknown', 0)).to.equal(0);
    store.voice(guildId, userId, 'voice', 1, 0);
    store.checkpoint(300000);
    expect(() => store.checkIn(guildId, userId, 0)).to.throw(
      'MEMBER_ROLES_UNAVAILABLE',
    );
    expect(store.profile(guildId, userId)).to.include({
      xp: 0,
      messages: 1,
      voiceMs: 300000,
    });
    expect(() => observe(null, 300001)).to.throw('MEMBER_ROLES_UNAVAILABLE');
    observe([], 300001);
    expect(store.checkIn(guildId, userId, 300001).awarded).to.equal(true);
  });

  it('guards automatic ledger entries even in an owner transaction, but not other XP kinds', () => {
    save({ excludedRoleIds: [roleId] });
    for (const id of [userId, XP_OWNER_ID]) {
      observe([roleId], 0, id);
      for (const kind of ['message', 'voice', 'attendance'])
        expect(() =>
          store.transaction(
            () =>
              store.applyXp(guildId, id, 1000, {
                key: `${kind}:${id}`,
                kind,
                timestamp: 0,
              }),
            XP_OWNER_ID,
          ),
        ).to.throw('REWARD_ROLE_EXCLUDED');
      expect(() => store.checkIn(guildId, id, 0)).to.throw(
        'REWARD_ROLE_EXCLUDED',
      );
      for (const kind of ['adjust', 'gift_receive', 'game_payout', 'raffle'])
        store.transaction(() =>
          store.applyXp(guildId, id, 10000, {
            key: `${kind}:${id}`,
            kind,
            timestamp: 0,
          }),
        );
      for (const kind of ['gift_send', 'purchase', 'game_bet'])
        store.transaction(() =>
          store.applyXp(guildId, id, -1000, {
            key: `${kind}:${id}`,
            kind,
            timestamp: 0,
          }),
        );
      expect(store.profile(guildId, id).xp).to.equal(37);
    }
  });

  it('settles mature eligible voice intervals and discards carry across role addition and removal', () => {
    save({ excludedRoleIds: [roleId] });
    observe([]);
    store.voice(guildId, userId, 'voice', 0.5, 0);
    observe([roleId], 450000);
    expect(store.profile(guildId, userId).xp).to.equal(10);
    expect(store.session(guildId, userId)).to.include({
      elapsedMs: 0,
      weightedMs: 0,
    });
    observe([], 1050000);
    store.checkpoint(1349999);
    expect(store.profile(guildId, userId).xp).to.equal(10);
    store.checkpoint(1350000);
    expect(store.profile(guildId, userId)).to.include({
      xp: 20,
      voiceMs: 1350000,
    });
  });

  it('settles using old settings and starts a fresh interval only for affected members', () => {
    observe([roleId]);
    observe([], 0, XP_OWNER_ID);
    for (const id of [userId, XP_OWNER_ID])
      store.voice(guildId, id, 'voice', 1, 0);
    save({ excludedRoleIds: [roleId] }, 450000);
    expect(store.profile(guildId, userId).xp).to.equal(20);
    expect(store.session(guildId, userId).elapsedMs).to.equal(0);
    expect(store.session(guildId, XP_OWNER_ID).elapsedMs).to.equal(150000);
    save({ excludedRoleIds: [] }, 1050000);
    store.checkpoint(1349999);
    expect(store.profile(guildId, userId).xp).to.equal(20);
    store.checkpoint(1350000);
    expect(store.profile(guildId, userId).xp).to.equal(40);
    expect(store.profile(guildId, XP_OWNER_ID).xp).to.equal(80);
  });

  it('does not award delayed excluded messages after changing roles or settings', () => {
    save({ excludedRoleIds: [roleId] });
    observe([roleId]);
    observe([], 10000);
    expect(store.message(guildId, userId, 'delayed-role', 9999)).to.equal(0);
    expect(store.message(guildId, userId, 'current-role', 10000)).to.equal(
      4000,
    );
    observe([roleId], 20000);
    save({ excludedRoleIds: [] }, 30000);
    expect(store.message(guildId, userId, 'delayed-settings', 29999)).to.equal(
      0,
    );
    expect(store.message(guildId, userId, 'current-settings', 30000)).to.equal(
      4000,
    );
    expect(store.profile(guildId, userId).messages).to.equal(4);
  });

  it('does not replay unknown-role messages after clearing the policy or late role initialization', () => {
    save({ excludedRoleIds: [roleId] });
    expect(store.message(guildId, userId, 'unknown-receipt', 5000)).to.equal(0);
    save({ excludedRoleIds: [] }, 10000);
    expect(store.message(guildId, userId, 'unknown-receipt', 10001)).to.equal(
      0,
    );
    expect(store.message(guildId, userId, 'delayed-unknown', 9999)).to.equal(0);
    observe([], 10001);
    expect(store.message(guildId, userId, 'delayed-known', 9999)).to.equal(0);
    expect(store.message(guildId, userId, 'eligible-known', 10001)).to.equal(
      4000,
    );
  });

  it('ignores stale REST snapshots including same-millisecond races with gateway updates', async () => {
    save({ excludedRoleIds: [roleId] });
    observe([], 100);
    let resolve;
    economy = new XpEconomy(store, {
      guildId,
      clock: () => 100,
      discord: {
        member: () =>
          new Promise((done) => {
            resolve = done;
          }),
      },
    });
    const pending = economy.trusted(userId);
    observe([roleId], 100);
    resolve({ userId, joinedAt: 1, bot: false, roleIds: [] });
    await pending;
    expect(() => store.checkIn(guildId, userId, 100)).to.throw(
      'REWARD_ROLE_EXCLUDED',
    );
    observe([], 99);
    expect(store.activityRoleStatus(guildId, userId)).to.equal('excluded');
  });

  it('refreshes attendance eligibility from trusted member reads without requiring a message or voice event', async () => {
    save({ excludedRoleIds: [roleId] });
    let roles = [roleId];
    let now = 100;
    economy = new XpEconomy(store, {
      guildId,
      clock: () => now,
      discord: {
        member: async () => ({
          userId,
          joinedAt: 1,
          bot: false,
          roleIds: roles,
        }),
      },
    });
    await economy.trusted(userId);
    expect(() => store.checkIn(guildId, userId, now)).to.throw(
      'REWARD_ROLE_EXCLUDED',
    );
    roles = [];
    now += 1;
    await economy.trusted(userId);
    expect(store.checkIn(guildId, userId, now).awarded).to.equal(true);
  });

  it('rewards solo voice without bypassing excluded roles in AFK and clears roles on suspension', () => {
    save({ excludedRoleIds: [roleId] });
    const excluded = member([roleId]);
    const eligible = member([], XP_OWNER_ID);
    const states = [excluded, eligible].map((item) => ({
      id: item.id,
      member: item,
      channelId: item.id === userId ? 'afk' : `voice-${item.id}`,
      selfMute: false,
      serverMute: false,
    }));
    const guild = {
      id: guildId,
      afkChannelId: 'afk',
      voiceStates: { cache: new Map(states.map((state) => [state.id, state])) },
    };
    const tracker = new XpTracker(store, guildId);
    tracker.start(guild, [excluded, eligible].values(), 0);
    tracker.checkpoint(300000);
    expect(store.profile(guildId, userId).xp).to.equal(0);
    expect(store.profile(guildId, XP_OWNER_ID).xp).to.equal(20);
    tracker.suspend();
    expect(store.activityRoleStatus(guildId, userId)).to.equal('unknown');
    tracker.start(guild, [excluded, eligible], 600000);
    tracker.checkpoint(900000);
    expect(store.profile(guildId, userId)).to.include({
      xp: 0,
      voiceMs: 600000,
    });
    expect(store.profile(guildId, XP_OWNER_ID).xp).to.equal(40);
    tracker.leave({ ...excluded, guild }, 900000);
    expect(store.activityRoleStatus(guildId, userId)).to.equal('unknown');
  });

  it('observes message member roles without allowing an older message to overwrite a newer role event', () => {
    save({ excludedRoleIds: [roleId] });
    const tracker = new XpTracker(store, guildId);
    tracker.active = true;
    const message = {
      guildId,
      author: { id: userId, bot: false },
      id: 'excluded-message',
      member: member([roleId]),
    };
    expect(tracker.message(message, 1000)).to.equal(0);
    tracker.member(member([]), 2000);
    expect(tracker.message({ ...message, id: 'stale-message' }, 1500)).to.equal(
      0,
    );
    expect(
      tracker.message(
        { ...message, id: 'current-message', member: member([]) },
        2000,
      ),
    ).to.equal(4000);
  });

  it('does not replace authoritative roles with Discord caches overwritten by an older REST response', () => {
    save({ excludedRoleIds: [roleId] });
    const tracker = new XpTracker(store, guildId);
    tracker.active = true;
    tracker.member(member([roleId]), 1000);
    const stale = member([]);
    expect(
      tracker.message(
        {
          guildId,
          author: { id: userId, bot: false },
          id: 'stale-cache',
          member: stale,
        },
        2000,
      ),
    ).to.equal(0);
    const state = {
      id: userId,
      member: stale,
      channelId: 'voice',
      selfMute: false,
      serverMute: false,
    };
    const guild = {
      id: guildId,
      voiceStates: { cache: new Map([[userId, state]]) },
    };
    tracker.refresh(guild, new Set(['voice']), 2000);
    tracker.checkpoint(302000);
    expect(store.activityRoleStatus(guildId, userId)).to.equal('excluded');
    expect(store.profile(guildId, userId)).to.include({ xp: 0, messages: 1 });
    tracker.member(member([]), 302001);
    expect(
      tracker.message(
        {
          guildId,
          author: { id: userId, bot: false },
          id: 'after-update',
          member: stale,
        },
        302001,
      ),
    ).to.equal(4000);
  });

  it('removes deleted Discord roles from live eligibility without rewriting configured role IDs', () => {
    save({ excludedRoleIds: [roleId, otherRoleId] });
    observe([roleId, otherRoleId]);
    store.voice(guildId, userId, 'voice', 1, 0);
    store.removeActivityRole(guildId, roleId, 450000);
    expect(store.activityRoleStatus(guildId, userId)).to.equal('excluded');
    store.removeActivityRole(guildId, otherRoleId, 600000);
    expect(store.activityRoleStatus(guildId, userId)).to.equal('allowed');
    store.checkpoint(899999);
    expect(store.profile(guildId, userId).xp).to.equal(0);
    store.checkpoint(900000);
    expect(store.profile(guildId, userId).xp).to.equal(20);
    expect(
      store.settings(guildId, 'activity').value.excludedRoleIds,
    ).to.deep.equal([roleId, otherRoleId]);
    expect(store.checkIn(guildId, userId, 900000).awarded).to.equal(true);
  });
});
