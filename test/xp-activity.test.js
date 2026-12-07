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
import { defaultXpSettings, XP_OWNER_ID } from '../src/xp-settings.js';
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
        levelFormula: DEFAULT_LEVEL_FORMULA,
        excludedRoleIds: [],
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
      expect(
        reply.embeds[0].fields.find(
          (field) => field.name === XP_KO.afterLevelLabel,
        ).value,
      ).to.equal('7');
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
