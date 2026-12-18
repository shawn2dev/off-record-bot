import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XpStore } from '../src/xp-store.js';
import { XpAuth } from '../src/xp-auth.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XP_OWNER_ID as OWNER } from '../src/xp-settings.js';
import { XpGuildControl, activeXpGuild } from '../src/xp-guild-control.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { verifyXpLedger } from '../src/xp-api-maintenance.js';
import { raffleMessage } from '../src/xp-raffles.js';
import { xpCommands } from '../src/xp-bot.js';

const OLD = '111111111111111118';
const NEXT = '111111111111111120';
const USER = '222222222222222222';
const CHANNEL = '333333333333333333';
const rejects = async (promise, code) => {
  let caught;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught?.message).to.equal(code);
};

describe('Owner-only persisted guild selection', () => {
  let store, economy, control, directory, calls, paused, now, admin;
  const makeControl = (guildId = OLD) => {
    economy = new XpEconomy(store, {
      guildId,
      clock: () => now,
      discord: {
        member: async (id) => ({
          userId: id,
          bot: false,
          roleIds: [],
          joinedAt: 1,
        }),
        roles: async () => [],
        raffleChannel: async () => {},
        raffleMessage: async () => ({ id: '444444444444444444' }),
      },
    });
    control = new XpGuildControl({
      store,
      economy,
      admin,
      commands: () => [{ name: '출석' }],
      clock: () => now,
      pause: async (drain) => {
        paused = true;
        await drain();
        await economy.idle();
      },
      resume: () => {
        paused = false;
      },
    });
  };
  beforeEach(() => {
    now = 100000;
    directory = mkdtempSync(join(tmpdir(), 'offrecord-guild-'));
    store = new XpStore(join(directory, 'xp.sqlite'));
    for (const guild of [OLD, NEXT])
      for (const user of [OWNER, USER]) store.activate(guild, user, now, 1);
    new XpAuth(store, {}, {});
    paused = false;
    calls = [];
    admin = {
      name: (id) => (id === OLD ? '테스트 서버' : '운영 서버'),
      inspect: async (guildId) => {
        calls.push(['inspect', guildId]);
        return { guildId, guildName: '운영 서버', memberCount: 450 };
      },
      commands: async (...args) => {
        calls.push(['commands', ...args]);
      },
      notify: async (...args) => {
        calls.push(['notify', ...args]);
        return { id: '555555555555555555' };
      },
    };
    makeControl();
  });
  afterEach(async () => {
    await economy.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const change = (patch = {}, drain = async () => {}) =>
    control.change(OWNER, { guildId: NEXT, version: 0, ...patch }, drain);
  const credit = (id, amount) =>
    economy.execute('xp.adjust', OWNER, {
      userId: id,
      amount,
      operation: 'set',
      reason: '시험',
      key: randomUUID(),
    });

  it('only lets the fixed owner inspect, preview and change the server', async () => {
    expect(() => control.status(USER)).to.throw('FORBIDDEN');
    await rejects(control.preview(USER, { guildId: NEXT }), 'FORBIDDEN');
    await rejects(
      control.change(USER, { guildId: NEXT, version: 0 }),
      'FORBIDDEN',
    );
    expect(control.status(OWNER)).to.include({
      guildId: OLD,
      guildName: '테스트 서버',
      version: 0,
    });
    const preview = await control.preview(OWNER, { guildId: NEXT });
    expect(preview.target).to.include({
      guildId: NEXT,
      guildName: '운영 서버',
    });
    expect(calls.map(([type]) => type)).to.deep.equal(['inspect']);
    expect(activeXpGuild(store, OLD)).to.deep.equal({
      guildId: OLD,
      version: 0,
    });
  });

  it('validates input and fresh bot/owner access before any switch or refunds', async () => {
    for (const guildId of ['', 123, 'not-a-server', '1'.repeat(21)])
      await rejects(change({ guildId }), 'INVALID_GUILD');
    for (const version of [-1, 0.5, '0', undefined])
      await rejects(change({ version }), 'INVALID_GUILD');
    await rejects(change({ guildId: OLD }), 'GUILD_UNCHANGED');
    await rejects(change({ version: 1 }), 'GUILD_SWITCH_STALE');
    admin.inspect = async () => {
      throw new Error('GUILD_OWNER_REQUIRED');
    };
    await rejects(change(), 'GUILD_OWNER_REQUIRED');
    expect(paused).to.equal(false);
    expect(calls).to.deep.equal([]);
    expect(control.current().guildId).to.equal(OLD);
  });

  for (const enabled of [true, false]) {
    it(`prepares the destination guild's ${enabled ? 'enabled' : 'disabled'} quiz command independently of the source settings`, async () => {
      for (const [guildId, quizEnabled] of [
        [OLD, !enabled],
        [NEXT, enabled],
      ]) {
        store.updateSettings(
          guildId,
          'quiz',
          {
            enabled: quizEnabled,
            questions: [{ prompt: '문제', answer: '답', hint: '' }],
          },
          0,
          { userId: OWNER, roleIds: [] },
          now,
        );
      }
      control.commands = (guildId) =>
        xpCommands({
          quizEnabled: store.settings(guildId, 'quiz').value.enabled,
        });
      await change();
      const prepared = calls.find(
        ([kind, guildId]) => kind === 'commands' && guildId === NEXT,
      );
      expect(prepared[2].some((command) => command.name === '퀴즈')).to.equal(
        enabled,
      );
      expect(prepared[2].some((command) => command.name === '출석')).to.equal(
        true,
      );
    });
  }

  it('drains old work, refunds all active raffles once, revokes every auth artifact and preserves guild-specific data', async () => {
    await credit(USER, 10000);
    await economy.execute('settings.update', OWNER, {
      section: 'nickname',
      version: 0,
      patch: { enabled: true, template: '[{레벨}]', excludedRoleIds: [] },
    });
    const beforeNickname = store.settings(OLD, 'nickname');
    const raffle = await economy.execute('raffle.start', USER, {
      amount: 5000,
      channelId: CHANNEL,
      key: randomUUID(),
    });
    expect(store.profile(OLD, USER).xp).to.equal(5000);
    store.database.exec(`
      INSERT INTO xp_auth_sessions VALUES ('session','${OLD}','${OWNER}','{}',0,0,999999);
      INSERT INTO xp_auth_tokens VALUES ('token','session',0,999999);
      INSERT INTO xp_auth_refresh VALUES ('renewal','session',0,999999);
      INSERT INTO xp_auth_codes VALUES ('code','session','proof','attempt',0,999999);
      INSERT INTO xp_auth_states VALUES ('state','login','proof','attempt','return',999999);
    `);
    let drained = false;
    const result = await change({}, async () => {
      drained = true;
    });
    expect(drained).to.equal(true);
    expect(paused).to.equal(true);
    expect(result).to.include({
      guildId: NEXT,
      previousGuildId: OLD,
      version: 1,
      cancelledRaffles: 1,
      loginRequired: true,
    });
    expect(store.profile(OLD, USER).xp).to.equal(10000);
    expect(store.profile(NEXT, USER).xp).to.equal(0);
    expect(store.settings(OLD, 'nickname')).to.deep.equal(beforeNickname);
    expect(store.settings(NEXT, 'nickname').value.enabled).to.equal(false);
    const saved = economy.raffles.get(raffle.id);
    expect(saved.state).to.equal('cancelled');
    expect(JSON.parse(saved.result_json)).to.include({
      reason: 'SERVER_CHANGED',
      refundXp: 5000,
    });
    expect(raffleMessage(saved).embeds[0].description).to.include(
      '대상 서버가 변경',
    );
    for (const table of [
      'xp_auth_sessions',
      'xp_auth_tokens',
      'xp_auth_refresh',
      'xp_auth_codes',
      'xp_auth_states',
    ])
      expect(
        store.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
      ).to.equal(0);
    expect(verifyXpLedger(store.database).valid).to.equal(true);
    await economy.close();
    makeControl(NEXT);
    await control.tick();
    expect(
      calls.some(
        ([type, id, body]) =>
          type === 'commands' && id === OLD && body.length === 0,
      ),
    ).to.equal(true);
    expect(
      calls.some(([type, id]) => type === 'notify' && id === OLD),
    ).to.equal(true);
    expect(
      economy.store.database
        .prepare('SELECT COUNT(*) AS n FROM xp_guild_cleanup')
        .get().n,
    ).to.equal(0);
    expect(
      store.database
        .prepare('SELECT notify_pending FROM xp_timed_raffles WHERE id=?')
        .get(raffle.id).notify_pending,
    ).to.equal(0);
  });

  it('persists selection across reopening the database and permits a versioned switch back without copying data', async () => {
    await credit(USER, 700);
    await change();
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'xp.sqlite'));
    expect(activeXpGuild(store, OLD)).to.deep.equal({
      guildId: NEXT,
      version: 1,
    });

    it('cancels announcing and active raffles and retries notices without repeating refunds', async () => {
      await credit(USER, 10000);
      const active = await economy.execute('raffle.start', USER, {
        amount: 3000,
        channelId: CHANNEL,
        key: randomUUID(),
      });
      economy.discord.raffleMessage = async () => {
        throw new Error('Discord failure');
      };
      const announcing = await economy.execute('raffle.start', OWNER, {
        amount: 1000,
        channelId: CHANNEL,
        deductXp: false,
        key: randomUUID(),
      });
      expect(announcing.state).to.equal('announcing');
      await change();
      expect(
        JSON.parse(economy.raffles.get(active.id).result_json).refundXp,
      ).to.equal(3000);
      expect(
        JSON.parse(economy.raffles.get(announcing.id).result_json).refundXp,
      ).to.equal(0);
      expect(store.profile(OLD, USER).xp).to.equal(10000);
      const ledgerCount = store.database
        .prepare('SELECT COUNT(*) AS n FROM xp_ledger')
        .get().n;
      await economy.close();
      makeControl(NEXT);
      admin.notify = async () => {
        throw new Error('Discord failure');
      };
      await control.tick();
      expect(
        store.database
          .prepare('SELECT COUNT(*) AS n FROM xp_guild_cleanup')
          .get().n,
      ).to.equal(1);
      now += 30001;
      admin.notify = async () => ({ id: '555555555555555555' });
      await control.tick();
      await control.tick();
      expect(
        store.database.prepare('SELECT COUNT(*) AS n FROM xp_ledger').get().n,
      ).to.equal(ledgerCount);
      expect(
        store.database
          .prepare('SELECT COUNT(*) AS n FROM xp_guild_cleanup')
          .get().n,
      ).to.equal(0);
      expect(verifyXpLedger(store.database).valid).to.equal(true);
    });
    makeControl(NEXT);
    await control.change(OWNER, { guildId: OLD, version: 1 }, async () => {});
    expect(activeXpGuild(store, NEXT)).to.deep.equal({
      guildId: OLD,
      version: 2,
    });
    expect(store.profile(OLD, USER).xp).to.equal(700);
    expect(store.profile(NEXT, USER).xp).to.equal(0);
  });

  it('delivers queued cancellation logs to the previous guild channel without using destination settings', async () => {
    await credit(USER, 10000);
    store.updateSettings(
      OLD,
      'logs',
      { raffle: CHANNEL },
      0,
      { userId: OWNER },
      now,
    );
    const raffle = await economy.execute('raffle.start', USER, {
      amount: 5000,
      channelId: CHANNEL,
      key: randomUUID(),
    });
    const logs = [];
    admin.logMessage = async (...args) => {
      logs.push(args);
      return { id: '666666666666666666' };
    };
    await change();
    expect(logs).to.have.length(0);
    await economy.close();
    makeControl(NEXT);
    await control.tick();
    expect(logs).to.have.length(1);
    expect(logs[0].slice(0, 2)).to.deep.equal([OLD, CHANNEL]);
    expect(logs[0][2].embeds[0].title).to.equal('🚫 경험치 추첨 취소');
    expect(logs[0][2].embeds[0].description).to.include(
      '봇의 대상 서버가 변경되었습니다.',
    );
    expect(
      store.database
        .prepare(
          'SELECT delivered_at FROM xp_log_deliveries WHERE event_key = ?',
        )
        .get(`raffle:${raffle.id}:final`).delivered_at,
    ).to.equal(now);
    expect(store.settings(NEXT, 'logs').value.raffle).to.equal(null);
    await control.tick();
    expect(logs).to.have.length(1);
  });

  it('resumes the old runtime on command preparation or persistence failure without losing reservations', async () => {
    await credit(USER, 10000);
    const raffle = await economy.execute('raffle.start', USER, {
      amount: 5000,
      channelId: CHANNEL,
      key: randomUUID(),
    });
    admin.commands = async () => {
      throw new Error('DISCORD_UNAVAILABLE');
    };
    await rejects(change(), 'DISCORD_UNAVAILABLE');
    expect(paused).to.equal(false);
    expect(control.current().guildId).to.equal(OLD);
    admin.commands = async (...args) => calls.push(['commands', ...args]);
    store.database
      .exec(`CREATE TRIGGER reject_switch BEFORE INSERT ON xp_runtime
      BEGIN SELECT RAISE(ABORT, 'switch failure'); END;`);
    await rejects(change(), 'switch failure');
    expect(paused).to.equal(false);
    expect(control.current().guildId).to.equal(OLD);
    expect(economy.raffles.get(raffle.id).state).to.equal('active');
    expect(store.profile(OLD, USER).xp).to.equal(5000);
    expect(verifyXpLedger(store.database).valid).to.equal(true);
  });

  it('never restores experience forfeited by a lifecycle reset', async () => {
    await credit(USER, 10000);
    const raffle = await economy.execute('raffle.start', USER, {
      amount: 5000,
      channelId: CHANNEL,
      key: randomUUID(),
    });
    store.leave(OLD, USER, now);
    await change();
    expect(store.member(OLD, USER).xp_milli).to.equal(0);
    expect(JSON.parse(economy.raffles.get(raffle.id).result_json)).to.include({
      refundXp: 0,
      forfeited: true,
    });
    expect(verifyXpLedger(store.database).valid).to.equal(true);
  });

  it('persists cleanup failures for retry and never removes commands from the selected guild', async () => {
    await change();
    await economy.close();
    makeControl(NEXT);
    admin.commands = async () => {
      throw new Error('Discord failure');
    };
    await control.tick();
    const failed = store.database
      .prepare('SELECT * FROM xp_guild_cleanup WHERE guild_id=?')
      .get(OLD);
    expect(failed.error_code).to.equal('DISCORD_UNAVAILABLE');
    expect(failed.next_attempt_at).to.equal(now + 30000);
    now += 30001;
    admin.commands = async (...args) => calls.push(['commands', ...args]);
    await control.tick();
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_guild_cleanup').get()
        .n,
    ).to.equal(0);
    store.database
      .prepare('INSERT INTO xp_guild_cleanup(guild_id) VALUES (?)')
      .run(NEXT);
    calls.length = 0;
    await control.tick();
    expect(calls).to.deep.equal([]);
  });

  it('serializes competing switches and rechecks the expected version', async () => {
    let release;
    admin.inspect = () =>
      new Promise((resolve) => {
        release = () => resolve({ guildId: NEXT, guildName: '운영 서버' });
      });
    const first = change();
    await Promise.resolve();
    await rejects(change(), 'GUILD_SWITCH_BUSY');
    release();
    await first;
    expect(control.current()).to.deep.equal({ guildId: NEXT, version: 1 });
  });

  it('upgrades v5 without changing existing guild tables and is repeatable', () => {
    store.database.exec(
      'DROP TABLE xp_pvp_matches; DROP TABLE xp_log_deliveries; DROP TABLE xp_runtime; DROP TABLE xp_guild_cleanup; DROP INDEX xp_products_category; ALTER TABLE xp_products DROP COLUMN category_id; PRAGMA user_version=5;',
    );
    const members = store.database
      .prepare('SELECT * FROM xp_members ORDER BY guild_id,user_id')
      .all();
    migrateXpDatabase(store.database);
    migrateXpDatabase(store.database);
    expect(
      store.database.prepare('PRAGMA user_version').get().user_version,
    ).to.equal(21);
    expect(
      store.database
        .prepare('SELECT * FROM xp_members ORDER BY guild_id,user_id')
        .all(),
    ).to.deep.equal(members);
    expect(activeXpGuild(store, OLD)).to.deep.equal({
      guildId: OLD,
      version: 0,
    });
  });
});
