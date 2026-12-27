import { expect } from 'chai';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XP_OWNER_ID as OWNER } from '../src/xp-settings.js';
import { economyCommands, economyReply } from '../src/xp-economy-ui.js';
import { raffleMessage } from '../src/xp-raffles.js';
import { verifyXpLedger } from '../src/xp-api-maintenance.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { XP_KO } from '../src/xp-locale-ko.js';

const GUILD = '111111111111111111';
const ALICE = '222222222222222222';
const BOB = '333333333333333333';
const ROLE = '444444444444444444';
const CHANNEL = '555555555555555555';
const ADMIN = '666666666666666666';
const barrier = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const counter = (body) =>
  body.embeds[0].description.match(/\*\*참여 인원:\*\* ([\d,]+명)/)?.[1];
const rejects = async (promise, code) => {
  let caught;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught?.message).to.equal(code);
};

describe('Durable bot-only timed raffles', () => {
  let directory, store, economy, now, members, discord, messages;
  const makeEconomy = () =>
    new XpEconomy(store, {
      guildId: GUILD,
      discord,
      clock: () => now,
      rng: () => 0,
    });
  const adjust = (id, amount, operation = 'set') =>
    economy.execute('xp.adjust', OWNER, {
      userId: id,
      amount,
      operation,
      reason: '시험',
      key: randomUUID(),
    });
  const start = (input = {}, actor = ALICE) =>
    economy.execute('raffle.start', actor, {
      amount: 5000,
      channelId: CHANNEL,
      key: randomUUID(),
      ...input,
    });
  const finish = (row, actor = ALICE) =>
    economy.execute('raffle.finish', actor, { id: row.id });
  const enter = (row, actor = BOB) =>
    economy.execute('raffle.join', actor, { id: row.id });
  const settings = (patch) =>
    economy.execute('settings.update', OWNER, {
      section: 'raffle',
      patch,
      version: store.settings(GUILD, 'raffle').version,
    });
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'off-record-raffle-'));
    store = new XpStore(join(directory, 'xp.sqlite'));
    now = 100000;
    members = new Map(
      [OWNER, ALICE, BOB].map((id) => [
        id,
        {
          userId: id,
          roleIds: [],
          bot: false,
          joinedAt: 1,
          nickname: null,
          displayName: '회원',
          manageable: true,
        },
      ]),
    );
    for (const id of members.keys()) store.activate(GUILD, id, now, 1);
    messages = [];
    discord = {
      async member(id) {
        return members.has(id) ? structuredClone(members.get(id)) : null;
      },
      async members() {
        return [...members.values()].map((member) => structuredClone(member));
      },
      async roles() {
        return [ROLE, ADMIN].map((id) => ({
          id,
          name: '역할',
          manageable: true,
        }));
      },
      async raffleChannel(id) {
        expect(id).to.equal(CHANNEL);
      },
      async raffleMessage(row, body) {
        messages.push({ id: row.id, body });
        return { id: '777777777777777777' };
      },
    };
    economy = makeEconomy();
    await adjust(ALICE, 10000);
  });
  afterEach(async () => {
    await economy.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('reserves the entered experience, floors included fees, defaults to five minutes and uses participation buttons', async () => {
    const row = await start();
    expect(row).to.include({
      state: 'active',
      amount_xp: 5000,
      fee_xp: 750,
      payout_xp: 4250,
      deduct_xp: 1,
      use_button: 1,
      ends_at: now + 300000,
    });
    expect(store.profile(GUILD, ALICE).xp).to.equal(5000);
    expect(
      messages[0].body.components[0].components.map((item) => item.label),
    ).to.deep.equal(['참여하기', '추첨 실행']);
    expect(counter(messages[0].body)).to.equal('0명');
    await economyReply(economy, {
      customId: `xe:rjoin:${row.id}`,
      user: { id: BOB },
    });
    expect(counter(messages.at(-1).body)).to.equal('1명');
    expect(economy.raffles.get(row.id).participant_count).to.equal(1);
    const edits = messages.length;
    await enter(row);
    expect(messages).to.have.length(edits);
    expect(counter(messages.at(-1).body)).to.equal('1명');
    expect(
      store.database
        .prepare('SELECT COUNT(*) AS n FROM xp_raffle_entries')
        .get().n,
    ).to.equal(1);
    const done = await finish(row);
    expect(JSON.parse(done.result_json).winnerId).to.equal(BOB);
    expect(store.profile(GUILD, BOB).xp).to.equal(4250);
    expect(messages.at(-1).body.components).to.deep.equal([]);
    expect(messages.at(-1).body.content).to.equal(
      `<@${BOB}> 추첨에 당첨되어 4,250xp를 받았습니다!`,
    );
    expect(messages.at(-1).body.allowed_mentions).to.deep.equal({
      parse: [],
      users: [BOB],
    });
    expect(messages[0].body.allowed_mentions).to.deep.equal({ parse: [] });
    expect(counter(messages.at(-1).body)).to.equal('1명');
    expect(verifyXpLedger(store.database).valid).to.equal(true);
    const small = await start({ amount: 101 });
    expect(small.fee_xp).to.equal(15);
  });

  it('keeps the newest count pending when another participant joins during an embed edit', async () => {
    const row = await start();
    const other = await start();
    const secondActor = await economy.trusted(OWNER);
    const editing = barrier(),
      release = barrier();
    const original = discord.raffleMessage;
    let hold = true;
    discord.raffleMessage = async (...args) => {
      const result = await original(...args);
      if (hold) {
        hold = false;
        editing.resolve();
        await release.promise;
      }
      return result;
    };
    const first = enter(row);
    await editing.promise;
    const second = economy.raffles.join(secondActor, { id: row.id });
    try {
      expect(economy.raffles.get(row.id).participant_count).to.equal(2);
    } finally {
      release.resolve();
    }
    await Promise.all([first, second]);
    expect(counter(messages.at(-1).body)).to.equal('1명');
    expect(economy.raffles.get(row.id).notify_pending).to.equal(1);
    expect(economy.raffles.get(other.id).participant_count).to.equal(0);
    await economy.raffles.tick();
    expect(counter(messages.at(-1).body)).to.equal('2명');
    expect(economy.raffles.get(row.id).notify_pending).to.equal(0);
  });

  it('publishes the final result and count after a draw overlaps a participant-counter edit', async () => {
    const row = await start();
    const editing = barrier(),
      release = barrier(),
      drawn = barrier();
    const publish = economy.raffles.publish.bind(economy.raffles);
    economy.raffles.publish = (id) => {
      const result = publish(id);
      if (economy.raffles.get(id).state === 'completed') drawn.resolve();
      return result;
    };
    const original = discord.raffleMessage;
    let hold = true;
    discord.raffleMessage = async (...args) => {
      const result = await original(...args);
      if (hold) {
        hold = false;
        editing.resolve();
        await release.promise;
      }
      return result;
    };
    const joining = enter(row);
    await editing.promise;
    const finishing = finish(row);
    try {
      await Promise.race([drawn.promise, finishing]);
      expect(economy.raffles.get(row.id).state).to.equal('completed');
    } finally {
      release.resolve();
    }
    await Promise.all([joining, finishing]);
    expect(economy.raffles.get(row.id).notify_pending).to.equal(1);
    await economy.raffles.tick();
    expect(messages.at(-1).body.embeds[0].title).to.equal('경험치 추첨 결과');
    expect(counter(messages.at(-1).body)).to.equal('1명');
    expect(messages.at(-1).body.components).to.deep.equal([]);
    expect(store.profile(GUILD, BOB).xp).to.equal(4250);
    expect(economy.raffles.get(row.id).notify_pending).to.equal(0);
  });

  it('updates a returning participant generation without increasing the unique-member count', async () => {
    const row = await start();
    await enter(row);
    store.leave(GUILD, BOB, now);
    store.activate(GUILD, BOB, now + 1, 2);
    members.get(BOB).joinedAt = 2;
    await enter(row);
    expect(economy.raffles.get(row.id).participant_count).to.equal(1);
    expect(counter(messages.at(-1).body)).to.equal('1명');
    expect(JSON.parse((await finish(row)).result_json).winnerId).to.equal(BOB);
  });

  it('persists accepted entries and retries a failed counter edit after restart without double-counting', async () => {
    const row = await start();
    const original = discord.raffleMessage;
    discord.raffleMessage = async () => {
      throw new Error('offline');
    };
    await enter(row);
    expect(economy.raffles.get(row.id)).to.include({
      participant_count: 1,
      notify_pending: 1,
      error_code: 'DISCORD_UNAVAILABLE',
    });
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'xp.sqlite'));
    economy = makeEconomy();
    discord.raffleMessage = original;
    now += 10000;
    await economy.raffles.tick();
    expect(counter(messages.at(-1).body)).to.equal('1명');
    expect(economy.raffles.get(row.id).notify_pending).to.equal(0);
    await enter(row);
    expect(economy.raffles.get(row.id).participant_count).to.equal(1);
    expect(store.profile(GUILD, ALICE).xp).to.equal(5000);
    expect(store.profile(GUILD, BOB).xp).to.equal(0);
  });

  it('rolls back registration when its pending counter update cannot be persisted', async () => {
    const row = await start();
    store.database.exec(
      "CREATE TRIGGER reject_counter BEFORE UPDATE ON xp_timed_raffles WHEN NEW.state='active' AND NEW.notify_pending=1 BEGIN SELECT RAISE(ABORT, 'counter failure'); END;",
    );
    await rejects(enter(row), 'counter failure');
    expect(economy.raffles.get(row.id).participant_count).to.equal(0);
    expect(counter(messages.at(-1).body)).to.equal('0명');
    expect(messages).to.have.length(1);
  });

  it('formats participant counts in Korean and rejects invalid counter data', () => {
    expect(XP_KO.raffleParticipantsValue(0)).to.equal('0명');
    expect(XP_KO.raffleParticipantsValue(1234)).to.equal('1,234명');
    for (const value of [undefined, null, NaN, -1, 0.5])
      expect(() => XP_KO.raffleParticipantsValue(value)).to.throw(TypeError);
  });

  it('keeps start and simultaneous early/end draws idempotent', async () => {
    const key = randomUUID();
    const row = await start({ key });
    expect((await start({ key })).id).to.equal(row.id);
    expect(store.profile(GUILD, ALICE).xp).to.equal(5000);
    await enter(row);
    now = row.ends_at;
    await Promise.all([finish(row), economy.tick(), finish(row)]);
    await finish(row);
    expect(store.profile(GUILD, BOB).xp).to.equal(4250);
    expect(
      store.database
        .prepare("SELECT COUNT(*) AS n FROM xp_ledger WHERE kind = 'raffle'")
        .get().n,
    ).to.equal(1);
    await rejects(start({ key, amount: 5001 }), 'TRANSACTION_CONFLICT');
  });

  it('automatically draws without a participation button from the AND of role and level bounds, excluding the organizer', async () => {
    members.get(ALICE).roleIds = [ROLE];
    members.get(BOB).roleIds = [ROLE];
    await adjust(BOB, 1000);
    const row = await start({
      useButton: false,
      roleId: ROLE,
      minLevel: 2,
      maxLevel: 30,
    });
    expect(
      messages[0].body.components[0].components.map((item) => item.label),
    ).to.deep.equal(['추첨 실행']);
    expect(counter(messages[0].body)).to.equal(undefined);
    await rejects(enter(row), 'RAFFLE_INELIGIBLE');
    now = row.ends_at - 1;
    await economy.tick();
    expect(economy.raffles.get(row.id).state).to.equal('active');
    now += 1;
    await economy.tick();
    expect(
      JSON.parse(economy.raffles.get(row.id).result_json).winnerId,
    ).to.equal(BOB);
    expect(store.profile(GUILD, BOB).xp).to.equal(5250);
  });

  it('rechecks role, level, membership generation and bot eligibility at entry and draw', async () => {
    members.get(BOB).roleIds = [ROLE];
    await adjust(BOB, 1000);
    const row = await start({ roleId: ROLE, minLevel: 2, maxLevel: 30 });
    await rejects(enter(row, ALICE), 'RAFFLE_INELIGIBLE');
    await rejects(enter(row, OWNER), 'RAFFLE_INELIGIBLE');
    expect(economy.raffles.get(row.id).participant_count).to.equal(0);
    expect(counter(messages.at(-1).body)).to.equal('0명');
    await enter(row);
    await adjust(BOB, 0);
    const cancelled = await finish(row);
    expect(cancelled.state).to.equal('cancelled');
    expect(store.profile(GUILD, ALICE).xp).to.equal(10000);
    expect(JSON.parse(cancelled.result_json).refundXp).to.equal(5000);
    await adjust(BOB, 1000);
    const rejoined = await start({ roleId: ROLE });
    await enter(rejoined);
    store.leave(GUILD, BOB, now);
    store.activate(GUILD, BOB, now + 1, 2);
    members.get(BOB).joinedAt = 2;
    expect((await finish(rejoined)).state).to.equal('cancelled');
    const removedRole = await start({ roleId: ROLE });
    await enter(removedRole);
    members.get(BOB).roleIds = [];
    expect((await finish(removedRole)).state).to.equal('cancelled');
  });

  it('returns all reserved experience on an empty draw, once, including across restart', async () => {
    const row = await start();
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'xp.sqlite'));
    economy = makeEconomy();
    now = row.ends_at;
    await economy.tick();
    await economy.tick();
    expect(economy.raffles.get(row.id).state).to.equal('cancelled');
    expect(store.profile(GUILD, ALICE).xp).to.equal(10000);
    expect(verifyXpLedger(store.database).valid).to.equal(true);
  });

  it('restores a funded entered draw and its message after process restart', async () => {
    const row = await start();
    await enter(row);
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'xp.sqlite'));
    economy = makeEconomy();
    now = row.ends_at;
    await economy.tick();
    expect(economy.raffles.get(row.id).state).to.equal('completed');
    expect(store.profile(GUILD, BOB).xp).to.equal(4250);
  });

  it('only allows the owner or configured raffle roles to waive deductions or finish other organizers draws', async () => {
    await rejects(start({ deductXp: false }), 'FORBIDDEN');
    const row = await start();
    await rejects(finish(row, BOB), 'FORBIDDEN');
    await settings({ adminRoleIds: [ADMIN] });
    members.get(BOB).roleIds = [ADMIN];
    const free = await start({ deductXp: false }, BOB);
    expect(free).to.include({ deduct_xp: 0, fee_xp: 0, payout_xp: 5000 });
    expect(store.profile(GUILD, BOB).xp).to.equal(0);
    expect((await finish(row, BOB)).state).to.equal('cancelled');
    members.get(BOB).roleIds = [];
    await rejects(start({ deductXp: false }, BOB), 'FORBIDDEN');
    expect((await start({ deductXp: false }, OWNER)).deduct_xp).to.equal(0);
  });

  it('applies fee controls only to new funded draws and does not change a running prize', async () => {
    const row = await start();
    await settings({ feeEnabled: false, feePercent: 50 });
    expect((await start({ amount: 100 })).payout_xp).to.equal(100);
    await enter(row);
    await finish(row);
    expect(store.profile(GUILD, BOB).xp).to.equal(4250);
    await settings({ feeEnabled: true, feePercent: 12.5 });
    expect(await start({ amount: 100 })).to.include({
      fee_xp: 13,
      payout_xp: 87,
    });
  });

  it('never restores pre-reset reserved experience and does not activate a departed organizer', async () => {
    const row = await start();
    store.leave(GUILD, ALICE, now);
    const cancelled = await economy.raffles.finish(row.id);
    expect(cancelled.state).to.equal('cancelled');
    expect(JSON.parse(cancelled.result_json)).to.include({
      refundXp: 0,
      forfeited: true,
    });
    expect(store.member(GUILD, ALICE).active).to.equal(0);
  });

  it('retries failed Discord announcements and refunds an unannounced expired raffle instead of silently consuming experience', async () => {
    discord.raffleMessage = async () => {
      throw new Error('offline');
    };
    const row = await start();
    expect(row.state).to.equal('announcing');
    expect(row.error_code).to.equal('DISCORD_UNAVAILABLE');
    now = row.ends_at;
    await economy.tick();
    expect(economy.raffles.get(row.id).state).to.equal('cancelled');
    expect(store.profile(GUILD, ALICE).xp).to.equal(10000);
    discord.raffleMessage = async () => ({ id: '777777777777777777' });
    now += 10000;
    await economy.tick();
    expect(economy.raffles.get(row.id).notify_pending).to.equal(0);
  });

  it('keeps completed awards intact when result edits fail and retries only the notification', async () => {
    const row = await start();
    await enter(row);
    discord.raffleMessage = async () => {
      throw new Error('offline');
    };
    const done = await finish(row);
    expect(done.state).to.equal('completed');
    expect(done.notify_pending).to.equal(1);
    discord.raffleMessage = async (pending, body) => {
      expect(pending.state).to.equal('completed');
      expect(body.allowed_mentions).to.deep.equal({ parse: [], users: [BOB] });
      return { id: '888888888888888888' };
    };
    now += 10000;
    await economy.tick();
    expect(store.profile(GUILD, BOB).xp).to.equal(4250);
    expect(economy.raffles.get(row.id).message_id).to.equal(
      '888888888888888888',
    );
    expect(economy.raffles.get(row.id).notify_pending).to.equal(0);
  });

  it('rolls back reserve and award transactions when audit persistence fails', async () => {
    store.database.exec(
      "CREATE TRIGGER reject_start BEFORE INSERT ON xp_audit WHEN NEW.action = 'raffle.start' BEGIN SELECT RAISE(ABORT, 'audit failure'); END;",
    );
    await rejects(start(), 'audit failure');
    expect(store.profile(GUILD, ALICE).xp).to.equal(10000);
    store.database.exec('DROP TRIGGER reject_start');
    const row = await start();
    await enter(row);
    store.database.exec(
      "CREATE TRIGGER reject_finish BEFORE INSERT ON xp_audit WHEN NEW.action = 'raffle.finish' BEGIN SELECT RAISE(ABORT, 'audit failure'); END;",
    );
    await rejects(finish(row), 'audit failure');
    expect(economy.raffles.get(row.id).state).to.equal('active');
    expect(store.profile(GUILD, BOB).xp).to.equal(0);
    expect(verifyXpLedger(store.database).valid).to.equal(true);
  });

  it('enforces input bounds, funding and deadline checks without creating failed raffles', async () => {
    for (const patch of [
      { amount: 0 },
      { amount: 10001 },
      { minutes: 0 },
      { minutes: 1441 },
      { minLevel: 30, maxLevel: 2 },
      { minLevel: -1 },
      { useButton: 'true' },
    ])
      await rejects(start(patch), 'INVALID_RAFFLE');
    await adjust(ALICE, 0);
    await rejects(start(), 'INVALID_BALANCE');
    await adjust(ALICE, 10000);
    const row = await start();
    now = row.ends_at;
    await rejects(enter(row), 'RAFFLE_CLOSED');
    await settings({ feePercent: 100 });
    await rejects(start(), 'INVALID_RAFFLE');
  });

  it('registers the exact command options and passes defaults and chosen filters unchanged', async () => {
    const command = economyCommands().find(
      (item) => item.name === '경험치추첨',
    );
    expect(command.options.map((option) => option.name)).to.deep.equal([
      '경험치',
      '시간',
      '역할',
      '최소레벨',
      '최고레벨',
      '경험치차감',
      '참여버튼',
    ]);
    expect(
      command.options
        .filter((option) => option.required)
        .map((option) => option.name),
    ).to.deep.equal(['경험치']);
    let captured;
    const result = await economyReply(
      {
        guildId: GUILD,
        async execute(action, actor, input) {
          captured = { action, actor, input };
          return { state: 'announcing' };
        },
      },
      {
        commandName: '경험치추첨',
        id: 'interaction',
        user: { id: ALICE },
        channelId: CHANNEL,
        options: {
          getRole: () => ({ id: ROLE }),
          getInteger: (name) =>
            ({ 경험치: 5000, 시간: 5, 최소레벨: 2, 최고레벨: 30 })[name] ??
            null,
          getBoolean: () => false,
        },
      },
    );
    expect(captured).to.deep.equal({
      action: 'raffle.start',
      actor: ALICE,
      input: {
        roleId: ROLE,
        amount: 5000,
        minutes: 5,
        minLevel: 2,
        maxLevel: 30,
        deductXp: false,
        useButton: false,
        channelId: CHANNEL,
        key: 'interaction',
      },
    });
    expect(result.content).to.include('지연');
    expect(
      raffleMessage({ ...(await start()), min_level: 2, max_level: 30 })
        .embeds[0].description,
    ).to.include('2 ~ 30');
  });

  it('migrates schema v4 settings without touching experience or legacy raffle records', () => {
    const balance = store.profile(GUILD, ALICE).xp;
    store.database.exec(
      'DROP TABLE xp_pvp_matches; DROP TABLE xp_log_deliveries; DROP TABLE xp_raffle_entries; DROP TABLE xp_timed_raffles; DROP TABLE xp_runtime; DROP TABLE xp_guild_cleanup; DROP INDEX xp_products_category; ALTER TABLE xp_products DROP COLUMN category_id; PRAGMA user_version = 4;',
    );
    store.database
      .prepare(
        `INSERT INTO xp_settings (guild_id, section, version, value_json, updated_at, updated_by)
      VALUES (?, 'raffle', 3, ?, 0, ?)`,
      )
      .run(
        GUILD,
        JSON.stringify({
          maxWinners: 50,
          maxAmountXp: 7777,
          maxTotalXp: 100000,
          previewTtlSeconds: 300,
        }),
        OWNER,
      );
    store.database
      .prepare(
        `INSERT INTO xp_raffles
      (id, guild_id, actor_id, winners, amount_xp, candidates_json, settings_version, state, expires_at, created_at)
      VALUES ('legacy', ?, ?, 1, 100, '[]', 3, 'completed', 10, 0)`,
      )
      .run(GUILD, OWNER);
    migrateXpDatabase(store.database);
    migrateXpDatabase(store.database);
    expect(store.settings(GUILD, 'raffle')).to.deep.equal({
      version: 4,
      value: {
        maxAmountXp: 7777,
        maxDurationMinutes: 1440,
        adminRoleIds: [],
        feeEnabled: true,
        feePercent: 15,
      },
    });
    expect(store.profile(GUILD, ALICE).xp).to.equal(balance);
    expect(
      store.database
        .prepare('SELECT amount_xp FROM xp_raffles WHERE id = ?')
        .get('legacy').amount_xp,
    ).to.equal(100);
    expect(
      store.database.prepare('PRAGMA integrity_check').get().integrity_check,
    ).to.equal('ok');
  });

  it('retries genuine candidate-query failures without an empty success or premature return', async () => {
    const row = await start();
    await enter(row);
    const original = store.member.bind(store);
    store.member = (guild, id) => {
      if (id === BOB) throw new Error('persistence unavailable');
      return original(guild, id);
    };
    now = row.ends_at;
    await economy.tick();
    expect(economy.raffles.get(row.id).state).to.equal('active');
    expect(original(GUILD, ALICE).xp_milli).to.equal(5000000);
    store.member = original;
    now += 10000;
    await economy.tick();
    expect(economy.raffles.get(row.id).state).to.equal('completed');
    expect(store.profile(GUILD, BOB).xp).to.equal(4250);
  });

  it('prevents configured raffle-admin roles from being sold, and product roles from becoming raffle admins', async () => {
    await settings({ adminRoleIds: [ADMIN] });
    const product = (roleId) =>
      economy.execute('products.save', OWNER, {
        version: 0,
        product: {
          title: '역할',
          description: '',
          roleId,
          priceXp: 1,
          enabled: true,
          sortOrder: 0,
          categoryId: 'default',
        },
      });
    await rejects(product(ADMIN), 'UNSAFE_ROLE');
    await product(ROLE);
    await rejects(settings({ adminRoleIds: [ROLE] }), 'ADMIN_ROLE_PRODUCT');
    await rejects(
      settings({ adminRoleIds: [ADMIN, ADMIN] }),
      'INVALID_SETTINGS',
    );
    await rejects(settings({ feePercent: 15.001 }), 'INVALID_SETTINGS');
  });
});
