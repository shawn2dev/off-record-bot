import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  advanceVoice,
  DEFAULT_LEVEL_FORMULA,
  levelProgress,
  validLevelFormula,
  xpForLevel,
} from '../src/xp.js';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import {
  defaultXpSettings,
  validateXpSettings,
  XP_OWNER_ID,
} from '../src/xp-settings.js';
import { XpTracker } from '../src/xp-tracker.js';
import { shopReply } from '../src/xp-economy-ui.js';
import { XP_KO } from '../src/xp-locale-ko.js';

const guildId = '111111111111111111';
const userId = '222222222222222222';
const roleId = '333333333333333333';
const actor = { userId: XP_OWNER_ID, roleIds: [] };

describe('Configurable activity XP and quadratic level rules', () => {
  let store;
  beforeEach(() => {
    store = new XpStore(':memory:');
    store.activate(guildId, userId, 0, 1);
    store.activate(guildId, XP_OWNER_ID, 0, 1);
  });
  afterEach(() => store.close());
  const save = (store, patch, version = 0, timestamp = 0, member = actor) =>
    store.updateSettings(
      guildId,
      'activity',
      patch,
      version,
      member,
      timestamp,
    );

  it('keeps existing defaults without creating or rewriting a settings row', () => {
    expect(store.settings(guildId, 'activity')).to.deep.equal({
      version: 0,
      value: {
        messageXp: 4,
        messageCooldownMs: 1000,
        voiceXp: 20,
        voiceMuteReductionPercent: 50,
        levelFormula: DEFAULT_LEVEL_FORMULA,
        excludedRoleIds: [],
        levelTips: defaultXpSettings('activity').levelTips,
      },
    });
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_settings').get().n,
    ).to.equal(0);
    expect(store.message(guildId, userId, 'first', 0)).to.equal(4000);
    expect(store.message(guildId, userId, 'early', 999)).to.equal(0);
    expect(store.message(guildId, userId, 'ready', 1000)).to.equal(4000);
  });

  it('applies reward and cooldown boundaries per guild while preserving duplicate receipts and message counts', () => {
    save(store, { messageXp: 12, messageCooldownMs: 2500 });
    for (const [id, at, reward] of [
      ['one', 0, 12000],
      ['two', 2499, 0],
      ['three', 2500, 12000],
      ['four', 2501, 0],
    ])
      expect(store.message(guildId, userId, id, at)).to.equal(reward);
    expect(store.message(guildId, userId, 'three', 6000)).to.equal(0);
    expect(store.profile(guildId, userId)).to.include({ xp: 24, messages: 4 });
    expect(store.message('another-guild', userId, 'other', 0)).to.equal(4000);
    save(store, { messageXp: 0, messageCooldownMs: 0 }, 1, 3000);
    expect(store.message(guildId, userId, 'disabled', 3000)).to.equal(0);
    expect(store.message(guildId, userId, 'disabled-again', 3000)).to.equal(0);
    expect(store.profile(guildId, userId)).to.include({ xp: 24, messages: 6 });
  });

  it('exposes the default reduction on legacy settings without rewriting their row or version', () => {
    save(store, { voiceXp: 40 });
    const legacy = store.settings(guildId, 'activity').value;
    delete legacy.voiceMuteReductionPercent;
    const raw = JSON.stringify(legacy);
    store.database
      .prepare(
        "UPDATE xp_settings SET value_json = ? WHERE guild_id = ? AND section = 'activity'",
      )
      .run(raw, guildId);
    expect(store.settings(guildId, 'activity')).to.deep.equal({
      version: 1,
      value: { ...legacy, voiceMuteReductionPercent: 50 },
    });
    expect(
      store.database
        .prepare(
          "SELECT value_json FROM xp_settings WHERE guild_id = ? AND section = 'activity'",
        )
        .get(guildId).value_json,
    ).to.equal(raw);
    expect(validateXpSettings('activity', { voiceXp: 60 }, legacy)).to.include({
      voiceMuteReductionPercent: 50,
    });
  });

  it('rounds each reduced interval without changing normal or ineligible voice rewards', () => {
    for (const [reduction, expectedXp] of [
      [0, 60],
      [25, 45],
      [33, 39],
      [50, 30],
      [67, 21],
      [100, 0],
    ]) {
      const guild = `reduction-${reduction}`;
      store.updateSettings(
        guild,
        'activity',
        {
          voiceMuteReductionPercent: reduction,
        },
        0,
        actor,
        0,
      );
      store.voice(guild, 'muted', 'voice', 0.5, 0);
      store.voice(guild, 'normal', 'voice', 1, 0);
      store.voice(guild, 'ineligible', 'voice', 0, 0);
      store.checkpoint(900000);
      expect(store.member(guild, 'muted').xp_milli).to.equal(expectedXp * 1000);
      expect(store.member(guild, 'normal').xp_milli).to.equal(60000);
      expect(store.member(guild, 'ineligible').xp_milli).to.equal(0);
      expect(store.session(guild, 'muted').multiplier).to.equal(0.5);
    }
  });

  it('weights saved reduction changes prospectively and preserves muted identity through zero and full reductions', () => {
    save(store, { voiceMuteReductionPercent: 0 });
    store.voice(guildId, userId, 'voice', 0.5, 0);
    save(store, { voiceMuteReductionPercent: 100 }, 1, 120000);
    expect(store.session(guildId, userId)).to.include({
      elapsedMs: 120000,
      weightedMs: 120000,
      multiplier: 0.5,
    });
    save(store, { voiceMuteReductionPercent: 25 }, 2, 240000);
    expect(store.session(guildId, userId)).to.include({
      elapsedMs: 240000,
      weightedMs: 120000,
      multiplier: 0.5,
    });
    store.checkpoint(300000);
    expect(store.member(guildId, userId).xp_milli).to.equal(11000);
    store.checkpoint(600000);
    expect(store.member(guildId, userId).xp_milli).to.equal(26000);
    save(store, { voiceMuteReductionPercent: 0 }, 3, 600000);
    store.checkpoint(900000);
    expect(store.member(guildId, userId).xp_milli).to.equal(46000);
  });

  it('settles mature intervals at the previous reduction and tracks real mute transitions at the configured reduction', () => {
    store.voice(guildId, userId, 'voice', 0.5, 0);
    save(store, { voiceMuteReductionPercent: 25 }, 0, 300000);
    expect(store.member(guildId, userId).xp_milli).to.equal(10000);
    store.checkpoint(600000);
    expect(store.member(guildId, userId).xp_milli).to.equal(25000);
    save(store, { voiceMuteReductionPercent: 75 }, 1, 600000);
    store.voice(guildId, userId, 'voice', 1, 600000);
    store.voice(guildId, userId, 'voice', 0.5, 720000);
    store.checkpoint(900000);
    expect(store.member(guildId, userId).xp_milli).to.equal(36000);
  });

  it('retains the existing self-flag scope and muted reduction when a voice member becomes solo', () => {
    save(store, { voiceMuteReductionPercent: 25 });
    const guild = {
      id: guildId,
      afkChannelId: null,
      voiceStates: { cache: new Map() },
    };
    const first = {
      id: userId,
      guild,
      channelId: 'voice',
      member: { user: { bot: false } },
      selfMute: true,
      selfDeaf: true,
    };
    const second = {
      id: XP_OWNER_ID,
      guild,
      channelId: 'voice',
      member: { user: { bot: false } },
      serverMute: true,
      serverDeaf: true,
    };
    guild.voiceStates.cache.set(userId, first);
    guild.voiceStates.cache.set(XP_OWNER_ID, second);
    const tracker = new XpTracker(store, guildId);
    tracker.start(guild, [userId, XP_OWNER_ID], 0);
    tracker.checkpoint(300000);
    expect(store.member(guildId, userId).xp_milli).to.equal(15000);
    expect(store.member(guildId, XP_OWNER_ID).xp_milli).to.equal(20000);
    guild.voiceStates.cache.delete(XP_OWNER_ID);
    tracker.voice(second, { ...second, channelId: null }, 300000);
    tracker.checkpoint(600000);
    expect(store.member(guildId, userId).xp_milli).to.equal(30000);
  });

  for (const channelId of ['voice', 'afk', 'private'])
    for (const reduction of [0, 25, 50, 100])
      it(`applies ${reduction}% reduction to a self-muted solo member in ${channelId} from gateway bootstrap`, () => {
        save(store, { voiceMuteReductionPercent: reduction });
        const guild = {
          id: guildId,
          afkChannelId: 'afk',
          voiceStates: { cache: new Map() },
        };
        guild.voiceStates.cache.set(userId, {
          id: userId,
          guild,
          channelId,
          member: { user: { bot: false } },
          selfMute: true,
          selfDeaf: true,
        });
        const tracker = new XpTracker(store, guildId);
        tracker.start(guild, [userId], 0);
        tracker.checkpoint(300000);
        expect(store.member(guildId, userId).xp_milli).to.equal(
          (20000 * (100 - reduction)) / 100,
        );
        tracker.checkpoint(600000);
        expect(store.member(guildId, userId).xp_milli).to.equal(
          (40000 * (100 - reduction)) / 100,
        );
        expect(store.session(guildId, userId).multiplier).to.equal(0.5);
      });

  it('never bypasses excluded roles even when self-mute reduction is disabled', () => {
    store.observeMemberRoles(guildId, userId, [roleId], 0);
    save(store, { excludedRoleIds: [roleId], voiceMuteReductionPercent: 0 });
    store.voice(guildId, userId, 'voice', 0.5, 0);
    store.checkpoint(300000);
    expect(store.member(guildId, userId).xp_milli).to.equal(0);
  });

  it('rolls back payouts and session progress if saving the new reduction fails', () => {
    store.voice(guildId, userId, 'voice', 0.5, 0);
    store.database.exec(
      "CREATE TRIGGER reject_reduction BEFORE INSERT ON xp_audit WHEN NEW.action = 'settings' BEGIN SELECT RAISE(ABORT, 'settings audit failed'); END;",
    );
    expect(() =>
      save(store, { voiceMuteReductionPercent: 25 }, 0, 300000),
    ).to.throw('settings audit failed');
    expect(store.settings(guildId, 'activity').version).to.equal(0);
    expect(store.member(guildId, userId).xp_milli).to.equal(0);
    expect(store.session(guildId, userId).updatedAt).to.equal(0);
    store.checkpoint(300000);
    expect(store.member(guildId, userId).xp_milli).to.equal(10000);
  });

  it('rejects corrupt persisted reductions without silently changing voice rewards or progress', () => {
    save(store, { voiceXp: 20 });
    const activity = store.settings(guildId, 'activity').value;
    store.voice(guildId, userId, 'voice', 0.5, 0);
    const write = store.database.prepare(
      "UPDATE xp_settings SET value_json = ? WHERE guild_id = ? AND section = 'activity'",
    );
    for (const reduction of [null, '50', -1, 101, 12.5]) {
      write.run(
        JSON.stringify({ ...activity, voiceMuteReductionPercent: reduction }),
        guildId,
      );
      expect(() => store.checkpoint(300000)).to.throw('INVALID_SETTINGS');
      expect(store.member(guildId, userId).xp_milli).to.equal(0);
      expect(store.session(guildId, userId).updatedAt).to.equal(0);
    }
    write.run(JSON.stringify(activity), guildId);
    store.checkpoint(300000);
    expect(store.member(guildId, userId).xp_milli).to.equal(10000);
  });

  it('uses configured voice rewards for full and partially weighted five-minute intervals, including zero rewards', () => {
    const session = {
      updatedAt: 0,
      elapsedMs: 0,
      weightedMs: 0,
      multiplier: 1,
    };
    const first = advanceVoice(session, 120000, 40);
    expect(
      advanceVoice({ ...first.session, multiplier: 0.5 }, 300000, 40).xpMilli,
    ).to.equal(28000);
    expect(
      advanceVoice({ ...session, multiplier: 0.5 }, 900000, 40).xpMilli,
    ).to.equal(60000);
    expect(advanceVoice(session, 900000, 0).xpMilli).to.equal(0);
    expect(advanceVoice(session, 900000, 0).durationMs).to.equal(900000);
    expect(() => advanceVoice(session, 300000, -1)).to.throw(RangeError);
  });

  it('settles mature voice intervals with the previous rate before changing subsequent payouts', () => {
    store.voice(guildId, userId, 'voice', 1, 0);
    save(store, { voiceXp: 80 }, 0, 300000);
    expect(store.profile(guildId, userId)).to.include({
      xp: 20,
      voiceMs: 300000,
    });
    store.checkpoint(600000);
    expect(store.profile(guildId, userId)).to.include({
      xp: 100,
      voiceMs: 600000,
    });
    save(store, { voiceXp: 0 }, 1, 900000);
    store.checkpoint(1200000);
    expect(store.profile(guildId, userId)).to.include({
      xp: 180,
      voiceMs: 1200000,
    });
  });

  it('uses the new voice reward at the next settlement without losing the partial interval or weighted time', () => {
    store.voice(guildId, userId, 'voice', 0.5, 0);
    save(store, { voiceXp: 40 }, 0, 150000);
    expect(store.session(guildId, userId)).to.include({
      elapsedMs: 150000,
      weightedMs: 75000,
    });
    store.checkpoint(300000);
    expect(store.profile(guildId, userId)).to.include({
      xp: 20,
      voiceMs: 300000,
    });
    expect(store.session(guildId, userId)).to.include({
      elapsedMs: 0,
      weightedMs: 0,
    });
  });

  it('checks permission, version and validation before changing voice payouts, settings, balances or jobs', () => {
    store.voice(guildId, userId, 'voice', 1, 0);
    const snapshot = () =>
      ['xp_ledger', 'xp_audit', 'xp_jobs', 'xp_settings'].map(
        (name) =>
          store.database.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n,
      );
    const before = snapshot();
    expect(() =>
      save(store, { voiceXp: 80 }, 0, 300000, { userId, roleIds: [] }),
    ).to.throw('FORBIDDEN');
    expect(() => save(store, { voiceXp: 80 }, 1, 300000)).to.throw(
      'SETTINGS_CONFLICT',
    );
    for (const patch of [
      { messageXp: -1 },
      { messageXp: 1.5 },
      { voiceXp: 1000001 },
      ...[-1, 101, 12.5, null, '50', Number.NaN].map(
        (voiceMuteReductionPercent) => ({ voiceMuteReductionPercent }),
      ),
      { messageCooldownMs: 1.5 },
      { messageCooldownMs: 86400001 },
      { levelFormula: '(level) => level * 10' },
      { levelFormula: { quadratic: 0 } },
      { levelFormula: { constant: 1 } },
      { levelFormula: { divisor: 0 } },
      { levelFormula: { extra: 1 } },
      { levelFormula: { quadratic: 1, linear: 0, constant: 0, divisor: 10 } },
      { unknown: 1 },
    ])
      expect(() => save(store, patch, 0, 300000)).to.throw('INVALID_SETTINGS');
    expect(snapshot()).to.deep.equal(before);
    expect(store.profile(guildId, userId).xp).to.equal(0);
    expect(store.session(guildId, userId).updatedAt).to.equal(0);
  });

  it('honors delegated activity permission without granting unrelated settings access', () => {
    store.updateSettings(
      guildId,
      'access',
      { adminRoles: { [roleId]: ['activity.manage'] } },
      0,
      actor,
      0,
    );
    expect(
      save(store, { messageXp: 8 }, 0, 0, { userId, roleIds: [roleId] }).value
        .messageXp,
    ).to.equal(8);
    expect(() =>
      store.updateSettings(
        guildId,
        'attendance',
        { rewardXp: 100 },
        0,
        { userId, roleIds: [roleId] },
        0,
      ),
    ).to.throw('FORBIDDEN');
  });

  it('supports exact custom thresholds, fractional XP boundaries and the maximum safe balance without skipped levels', () => {
    for (const formula of [
      DEFAULT_LEVEL_FORMULA,
      { quadratic: 1, linear: 0, constant: 0, divisor: 1 },
      { quadratic: 7, linear: 20, constant: -5, divisor: 3 },
      { quadratic: 1, linear: 1000000, constant: 0, divisor: 1000000 },
      { quadratic: 1000000, linear: 1000000, constant: -1000000, divisor: 1 },
    ]) {
      expect(validLevelFormula(formula)).to.equal(true);
      expect(levelProgress(0, formula).level).to.equal(0);
      for (let level = 1; level <= 100; level += 1) {
        const threshold = xpForLevel(level, formula);
        expect(threshold).to.be.greaterThan(xpForLevel(level - 1, formula));
        expect(levelProgress(threshold * 1000, formula).level).to.equal(level);
        expect(levelProgress(threshold * 1000 - 1, formula).level).to.equal(
          level - 1,
        );
      }
      const maximum = levelProgress(Number.MAX_SAFE_INTEGER, formula);
      expect(xpForLevel(maximum.level, formula)).to.be.at.most(maximum.xp);
      expect(maximum.nextLevelXp).to.be.greaterThan(maximum.xp);
    }
    expect(() => xpForLevel(Number.MAX_SAFE_INTEGER)).to.throw(RangeError);
  });

  it('keeps XP and ledger history unchanged when recalculating levels and schedules a resumable nickname sweep only for formula changes', () => {
    store.transaction(() =>
      store.applyXp(guildId, userId, 1000000, {
        key: 'seed',
        kind: 'adjust',
        timestamp: 0,
      }),
    );
    const before = store.database.prepare('SELECT * FROM xp_ledger').all();
    expect(store.profile(guildId, userId).level).to.equal(5);
    save(store, { levelFormula: { quadratic: 50 } });
    expect(store.profile(guildId, userId)).to.include({ xp: 1000, level: 7 });
    expect(
      store.leaderboard(guildId).find((member) => member.userId === userId)
        .level,
    ).to.equal(7);
    expect(
      store.database.prepare('SELECT * FROM xp_ledger').all(),
    ).to.deep.equal(before);
    expect(
      store.database
        .prepare(
          'SELECT active, after_user_id FROM xp_nickname_sweeps WHERE guild_id = ?',
        )
        .get(guildId),
    ).to.deep.equal({ active: 1, after_user_id: '' });
    store.database
      .prepare('UPDATE xp_nickname_sweeps SET active=0 WHERE guild_id=?')
      .run(guildId);
    save(store, { messageXp: 7 }, 1);
    expect(
      store.database
        .prepare('SELECT active FROM xp_nickname_sweeps WHERE guild_id=?')
        .get(guildId).active,
    ).to.equal(0);
  });

  it('uses the configured formula for Discord shop previews, raffle eligibility and nickname workers', async () => {
    const members = new Map(
      [userId, XP_OWNER_ID].map((id) => [
        id,
        {
          userId: id,
          joinedAt: 1,
          roleIds: [],
          bot: false,
          displayName: '회원',
          nickname: null,
          manageable: true,
        },
      ]),
    );
    const economy = new XpEconomy(store, {
      guildId,
      discord: {
        member: async (id) => ({ ...members.get(id) }),
        roles: async () => [
          {
            id: roleId,
            name: '상품',
            position: 1,
            manageable: true,
            managed: false,
            dangerous: false,
          },
        ],
        setNickname: async (id, name) => {
          members.get(id).nickname = name;
        },
      },
    });
    try {
      store.transaction(() =>
        store.applyXp(guildId, userId, 1000000, {
          key: 'seed',
          kind: 'adjust',
          timestamp: 0,
        }),
      );
      await economy.execute('settings.update', XP_OWNER_ID, {
        section: 'nickname',
        version: 0,
        patch: { enabled: true },
      });
      save(store, { levelFormula: { quadratic: 50 } });
      const product = await economy.execute('products.save', XP_OWNER_ID, {
        version: 0,
        product: {
          title: '상품',
          description: '설명',
          roleId,
          priceXp: 100,
          enabled: true,
          sortOrder: 0,
          categoryId: 'default',
        },
      });
      const page = await economy.execute('shop.list', userId);
      expect(page.levelFormula).to.deep.equal({
        ...DEFAULT_LEVEL_FORMULA,
        quadratic: 50,
      });
      const reply = await shopReply(economy, userId, {
        productId: product.product.id,
      });
      expect(reply.embeds[0].description).to.include(
        `**${XP_KO.afterLevelLabel}:** 7`,
      );
      const row = {
        actor_id: XP_OWNER_ID,
        role_id: null,
        min_level: 7,
        max_level: 7,
      };
      expect(economy.raffles.eligible(members.get(userId), row)).to.equal(true);
      for (let count = 0; count < 5; count += 1) await economy.tick();
      expect(members.get(userId).nickname).to.equal('[lv.7] 회원');
    } finally {
      await economy.close();
    }
  });

  it('persists activity settings across restarts without migrating the schema or modifying other sections', () => {
    const directory = mkdtempSync(join(tmpdir(), 'offrecord-activity-'));
    let saved;
    try {
      saved = new XpStore(join(directory, 'xp.sqlite'));
      const schema = saved.database
        .prepare('PRAGMA user_version')
        .get().user_version;
      save(saved, {
        voiceXp: 50,
        messageCooldownMs: 1250,
        levelFormula: { quadratic: 200 },
        excludedRoleIds: [roleId],
      });
      saved.close();
      saved = new XpStore(join(directory, 'xp.sqlite'));
      expect(saved.settings(guildId, 'activity')).to.include({ version: 1 });
      expect(saved.settings(guildId, 'activity').value).to.deep.equal({
        ...defaultXpSettings('activity'),
        voiceXp: 50,
        messageCooldownMs: 1250,
        levelFormula: { ...DEFAULT_LEVEL_FORMULA, quadratic: 200 },
        excludedRoleIds: [roleId],
      });
      expect(saved.settings(guildId, 'attendance').value.rewardXp).to.equal(
        500,
      );
      expect(
        saved.database.prepare('PRAGMA user_version').get().user_version,
      ).to.equal(schema);
    } finally {
      saved?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
