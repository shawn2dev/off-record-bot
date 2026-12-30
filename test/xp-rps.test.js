import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { Client, MessageFlags, User } from 'discord.js';
import { PNG } from 'pngjs';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import {
  drawRps,
  defaultGameSettings,
  validateGameSettings,
} from '../src/xp-games.js';
import { handleXpInteraction } from '../src/xp-bot.js';
import { economyReply } from '../src/xp-economy-ui.js';
import { handleRpsInteraction, rpsPose, rpsSvg } from '../src/xp-rps-ui.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { XpProfile } from '../src/xp-profile.js';

const guildId = '111111111111111111';
const channelId = '444444444444444444';
const userId = '222222222222222222';
const human = (id) => ({ userId: id, roleIds: [], bot: false, joinedAt: 1 });

describe('PvE rock paper scissors and private owner game tests', () => {
  let store, economy, now, serial, random, publicMessages;
  const key = () => `rps-test:${++serial}`;
  const balance = (id = XP_OWNER_ID) =>
    store.member(guildId, id).xp_milli / 1000;
  const start = (amount = 1000, id = XP_OWNER_ID) =>
    economy.execute('rps.start', id, { amount, channelId, key: key() });
  const action = (name, match, extra = {}) =>
    economy.execute(`rps.${name}`, match.userId, {
      id: match.id,
      roundIndex: match.roundIndex,
      channelId,
      key: key(),
      ...extra,
    });
  const choose = async (match, hand = 'rock') => {
    await action('choose', match, { choice: hand });
    return economy.rps.finish(match.id);
  };
  const settings = (game, patch) => {
    const current = store.settings(guildId, 'games');
    const value = {
      ...current.value,
      [game]: { ...current.value[game], ...patch },
    };
    store.database
      .prepare(
        `
      INSERT INTO xp_settings(guild_id,section,version,value_json,updated_at,updated_by)
      VALUES(?,'games',?,?,?,?) ON CONFLICT(guild_id,section)
      DO UPDATE SET value_json=excluded.value_json,version=excluded.version
    `,
      )
      .run(
        guildId,
        current.version + 1,
        JSON.stringify(value),
        now,
        XP_OWNER_ID,
      );
  };
  const adjust = (amount, id = XP_OWNER_ID) =>
    store.transaction(() =>
      store.applyXp(guildId, id, amount * 1000, {
        key: key(),
        kind: 'adjust',
        timestamp: now,
      }),
    );
  beforeEach(() => {
    store = new XpStore(':memory:');
    now = Date.now();
    serial = 0;
    random = [0];
    publicMessages = [];
    for (const id of [XP_OWNER_ID, userId]) {
      store.activate(guildId, id, now, 1);
      adjust(10000, id);
    }
    economy = new XpEconomy(store, {
      guildId,
      clock: () => now,
      rng: () => random.shift() ?? 0,
      discord: {
        member: async (id) =>
          [XP_OWNER_ID, userId].includes(id) ? human(id) : null,
        pvpChannel: async () => {},
        pvpMessage: async (...arguments_) => {
          publicMessages.push(arguments_);
          return { id: '999999999999999999' };
        },
      },
    });
  });
  afterEach(async () => {
    await economy.close();
    if (!store.closed) store.close();
  });

  it('migrates schema36 without changing existing game settings, pending PvP escrow or ledger entries', async () => {
    settings('wheel', { maxBetXp: 4000 });
    const match = await economy.execute('pvp.create', XP_OWNER_ID, {
      game: 'dice',
      amount: 100,
      channelId,
      key: key(),
    });
    const current = store.settings(guildId, 'games');
    const legacy = { ...current.value };
    delete legacy.rps;
    store.database
      .prepare(
        "UPDATE xp_settings SET value_json=? WHERE guild_id=? AND section='games'",
      )
      .run(JSON.stringify(legacy), guildId);
    const ledger = store.database.prepare('SELECT * FROM xp_ledger').all();
    const before = { ...economy.pvp.get(match.id) };
    delete before.test_mode;
    store.database.exec(
      'ALTER TABLE xp_pvp_matches DROP COLUMN test_mode; DROP TABLE xp_rps_rounds; PRAGMA user_version=36;',
    );
    migrateXpDatabase(store.database);
    const after = { ...economy.pvp.get(match.id) };
    delete after.test_mode;
    assert.deepEqual(after, before);
    assert.deepEqual(
      store.database.prepare('SELECT * FROM xp_ledger').all(),
      ledger,
    );
    const migrated = store.settings(guildId, 'games');
    const previousGames = { ...migrated.value };
    delete previousGames.rps;
    assert.deepEqual(previousGames, legacy);
    assert.deepEqual(migrated.value.rps, defaultGameSettings('rps'));
    assert.equal(migrated.version, current.version + 1);
  });

  it('permits disabled solo games only for the owner without bypassing normal settlement', async () => {
    settings('slots', { enabled: false });
    await assert.rejects(
      economy.execute('game.play', userId, {
        game: 'slots',
        amount: 100,
        channelId,
        key: key(),
      }),
      { code: 'DISABLED' },
    );
    const result = await economy.execute('game.play', XP_OWNER_ID, {
      game: 'slots',
      amount: 100,
      channelId,
      key: key(),
    });
    assert.equal(result.game, 'slots');
    assert.equal(balance(), 9900 + result.payoutXp);
    assert.equal(balance(userId), 10000);
  });

  it('keeps owner test components private after enabling while new public games use public acknowledgements', async () => {
    const images = {
      avatar: async () => null,
      render: async () => Buffer.from('png'),
    };
    const tracker = { guildId, active: true };
    const replies = [];
    const acknowledgements = [];
    const interaction = (id, command = true) => ({
      id: key(),
      commandName: command ? XP_KO.games.rps.command : undefined,
      guildId,
      channelId,
      user: { id, username: 'test' },
      options: { get: () => ({ value: '1000' }) },
      isChatInputCommand: () => command,
      isButton: () => !command,
      async deferReply(options) {
        this.deferred = true;
        acknowledgements.push(options);
      },
      async deferUpdate() {
        this.deferred = true;
        acknowledgements.push('update');
      },
      async editReply(response) {
        replies.push(response);
      },
    });
    await handleXpInteraction(
      interaction(XP_OWNER_ID),
      store,
      tracker,
      () => false,
      economy,
      () => ({}),
      images,
    );
    assert.equal(acknowledgements[0].flags, MessageFlags.Ephemeral);
    const id = replies[0].components[0].components[0].custom_id.split(':')[3];
    random = [2];
    const drawn = await choose(economy.rps.view(economy.rps.get(id)));
    settings('rps', { enabled: true });
    const component = interaction(XP_OWNER_ID, false);
    component.customId = `xe:rps:double:${id}:${XP_OWNER_ID}:${drawn.roundIndex}:-`;
    component.message = {
      flags: { has: (flag) => flag === MessageFlags.Ephemeral },
    };
    await handleXpInteraction(
      component,
      store,
      tracker,
      () => false,
      economy,
      () => ({}),
      images,
    );
    assert.equal(acknowledgements[1], 'update');
    assert.equal(economy.rps.get(id).test_mode, 1);
    await handleXpInteraction(
      interaction(userId),
      store,
      tracker,
      () => false,
      economy,
      () => ({}),
      images,
    );
    assert.equal(acknowledgements[2], undefined);
    assert.equal(publicMessages.length, 0);
    assert.equal(balance(userId), 9000);
  });

  it('starts disabled with configurable wager/multiplier and rejects unsupported settings', () => {
    const config = defaultGameSettings('rps');
    assert.equal(config.enabled, false);
    assert.equal(config.maxBetXp, 10000);
    assert.equal(config.winMultiplierMilli, 2000);
    assert.equal(
      validateGameSettings('rps', { ...config, winMultiplierMilli: 3500 })
        .winMultiplierMilli,
      3500,
    );
    for (const patch of [
      { feePercent: 0 },
      { winMultiplierMilli: 999 },
      { maxBetXp: 0 },
      { minBetXp: 1.5 },
      { allowedRoleIds: ['invalid'] },
    ])
      assert.throws(() => validateGameSettings('rps', { ...config, ...patch }));
  });

  it('maps all three equally sampled outcomes to a consistent opponent hand', () => {
    for (const hand of ['rock', 'scissors', 'paper']) {
      const outcomes = [0, 1, 2].map((index) =>
        drawRps(hand, (size) => {
          assert.equal(size, 3);
          return index;
        }),
      );
      assert.deepEqual(
        outcomes.map((item) => item.outcome),
        ['win', 'lose', 'draw'],
      );
      assert.equal(outcomes[2].opponentHand, hand);
      assert.equal(new Set(outcomes.map((item) => item.opponentHand)).size, 3);
    }
    assert.throws(() => drawRps('rock', () => 3), { code: 'INVALID_RANDOM' });
  });

  it('takes 6% once before play and pays twice the remaining stake on a win', async () => {
    const match = await start();
    assert.equal(match.testMode, true);
    assert.deepEqual([balance(), match.stakeXp, match.feeXp], [9000, 940, 60]);
    const result = await choose(match, 'paper');
    assert.equal(result.result.type, 'win');
    assert.equal(balance(), 10880);
    assert.equal(result.result.payoutXp, 1880);
    assert.equal(store.gameRecords(guildId, XP_OWNER_ID).total.netXp, 880);
    assert.equal(economy.rps.finish(match.id).result.payoutXp, 1880);
    assert.equal(balance(), 10880);
  });

  it('resolves all-in against the initial maximum before taking the fee', async () => {
    adjust(40000);
    const match = await start('all in');
    assert.deepEqual(
      [match.amountXp, match.stakeXp, match.feeXp],
      [10000, 9400, 600],
    );
    assert.equal(balance(), 40000);
  });

  it('loses the committed wager on a loss and permits public PvE only when enabled', async () => {
    await assert.rejects(start(1000, userId), { code: 'DISABLED' });
    settings('rps', { enabled: true });
    random = [1];
    const match = await start(1000, userId);
    assert.equal(match.testMode, false);
    const result = await choose(match);
    assert.equal(result.result.type, 'lose');
    assert.equal(balance(userId), 9000);
  });

  it('uses the entire affordable partial double without another fee and refunds only the stake on forfeit', async () => {
    adjust(-8800);
    random = [2, 2];
    const first = await choose(await start());
    const doubled = await action('double', first);
    assert.deepEqual(
      [balance(), doubled.stakeXp, doubled.amountXp, doubled.feeXp],
      [0, 1140, 1200, 60],
    );
    const second = await choose(doubled);
    assert.equal(second.drawCount, 2);
    const stopped = await action('stop', second);
    assert.equal(stopped.result.payoutXp, 1140);
    assert.equal(balance(), 1140);
    assert.equal(store.gameRecords(guildId, XP_OWNER_ID).total.netXp, -60);
  });

  it('limits only the initial bet and continues with zero additional funds when necessary', async () => {
    adjust(40000);
    random = [2, 2];
    const draw = await choose(await start(10000));
    const doubled = await action('double', draw);
    assert.equal(doubled.stakeXp, 18800);
    const again = await choose(doubled);
    adjust(-balance());
    const unchanged = await action('double', again);
    assert.equal(unchanged.stakeXp, doubled.stakeXp);
    assert.equal(unchanged.feeXp, 600);
    assert.equal(balance(), 0);
  });

  it('rejects stale/foreign controls without changing the existing game or balances', async () => {
    random = [2];
    const match = await start();
    await assert.rejects(
      economy.execute('rps.choose', userId, {
        id: match.id,
        roundIndex: 1,
        choice: 'rock',
        channelId,
        key: key(),
      }),
      { code: 'PVP_OWNER_ONLY' },
    );
    const drawn = await choose(match);
    await action('double', drawn);
    const before = balance();
    await assert.rejects(action('choose', match, { choice: 'paper' }), {
      code: 'PVP_STALE_ROUND',
    });
    assert.equal(balance(), before);
    await assert.rejects(
      economy.execute('pvp.create', XP_OWNER_ID, {
        game: 'dice',
        amount: 10,
        channelId,
        key: key(),
      }),
      { code: 'GAME_IN_PROGRESS' },
    );
  });

  it('refunds the initial fee and all contributions exactly once on timeout', async () => {
    random = [2];
    const match = await action('double', await choose(await start()));
    assert.equal(balance(), 8060);
    now += 300001;
    await economy.rps.tick();
    await economy.rps.tick();
    assert.equal(economy.rps.get(match.id).state, 'cancelled');
    assert.equal(balance(), 10000);
    assert.equal(store.gameRecords(guildId).total.roundCount, 0);
  });

  it('refunds on rendering failure but never adds a refund after a committed win', async () => {
    await assert.rejects(
      economy.execute(
        'rps.start',
        XP_OWNER_ID,
        { amount: 1000, channelId, key: key() },
        async () => {
          throw new Error('render failed');
        },
      ),
      { code: 'RPS_CANCELLED' },
    );
    assert.equal(balance(), 10000);
    const match = await start();
    await assert.rejects(
      economy.execute(
        'rps.choose',
        XP_OWNER_ID,
        {
          id: match.id,
          roundIndex: 1,
          choice: 'rock',
          channelId,
          key: key(),
        },
        async (_view, _signal, finish) => {
          finish();
          throw new Error('delivery failed');
        },
      ),
      { code: 'REPLY_DELIVERY_FAILED' },
    );
    assert.equal(balance(), 10880);
    assert.equal(economy.rps.get(match.id).state, 'completed');
  });

  it('recovers interrupted rounds and preserves refund capacity against other XP credits', async () => {
    const match = await start();
    const maximumXp = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
    assert.throws(() => adjust(maximumXp - balance()), {
      code: 'INVALID_BALANCE',
    });
    const replacement = new XpEconomy(store, {
      guildId,
      clock: () => now,
      discord: economy.discord,
    });
    assert.equal(balance(), 10000);
    assert.equal(replacement.rps.get(match.id).state, 'cancelled');
    await replacement.close();
  });

  it('cancels before balance reset and cannot pay a result into a new account epoch', async () => {
    const match = await start();
    store.transaction(() =>
      store.resetBalance(guildId, XP_OWNER_ID, now, 'test'),
    );
    assert.equal(balance(), 0);
    assert.equal(economy.rps.finish(match.id).state, 'cancelled');
    assert.equal(balance(), 0);
  });

  it('stops cleanly when its former store connection has already been closed', async () => {
    await start();
    store.close();
    await economy.close();
  });

  it('runs disabled dice against an NPC, automatically agrees to double and never publishes to a channel', async () => {
    settings('dice', { enabled: false });
    await assert.rejects(
      economy.execute('pvp.create', userId, {
        game: 'dice',
        amount: 100,
        channelId,
        key: key(),
      }),
      { code: 'DISABLED' },
    );
    random = [2, 2, 5, 0];
    const draw = await economy.execute('pvp.create', XP_OWNER_ID, {
      game: 'dice',
      amount: 100,
      channelId,
      key: key(),
    });
    assert.equal(draw.testMode, true);
    assert.equal(draw.state, 'draw');
    await economy.pvp.publish(draw.id);
    const win = await economy.execute('pvp.decide', XP_OWNER_ID, {
      id: draw.id,
      roundIndex: draw.roundIndex,
      choice: 'double',
      channelId,
      key: key(),
    });
    assert.equal(win.state, 'completed');
    assert.equal(win.result.winnerId, XP_OWNER_ID);
    await economy.pvp.publish(win.id);
    assert.equal(publicMessages.length, 0);
    assert.equal(balance(), 10190);
    assert.equal(store.gameRecords(guildId, XP_OWNER_ID).total.roundCount, 1);
  });

  it('runs private parity against a bot without creating a fake member or exposing an NPC mention', async () => {
    settings('oddEven', { enabled: false });
    random = [0];
    const match = await economy.execute('pvp.create', XP_OWNER_ID, {
      game: 'oddEven',
      amount: 100,
      channelId,
      key: key(),
    });
    const response = await economyReply(economy, {
      id: key(),
      user: { id: XP_OWNER_ID },
      channelId,
      customId: `xe:p:select:${match.id}:1:odd`,
    });
    assert.match(JSON.stringify(response), /테스트 봇 승리/u);
    assert.doesNotMatch(JSON.stringify(response), /<@(?:npc|null)>/u);
    assert.equal(publicMessages.length, 0);
    assert.equal(balance(), 9900);
  });

  for (const source of ['guild', 'global'])
    it(`starts normally with an animated ${source} avatar using the bounded static PNG path`, async () => {
      const client = new Client({ intents: [] });
      const hash = `a_${'a'.repeat(32)}`;
      const user = new User(client, {
        id: XP_OWNER_ID,
        username: 'avatar-owner',
        avatar: source === 'global' ? hash : 'b'.repeat(32),
      });
      const photo = PNG.sync.write(new PNG({ width: 1, height: 1 }));
      const downloads = [];
      const rendered = [];
      const responses = [];
      const images = new XpProfile({
        store,
        clock: () => now,
        fetcher: async (url) => {
          downloads.push(url);
          return new Response(photo, {
            headers: { 'content-type': 'image/png' },
          });
        },
      });
      images.render = async (svg) => {
        rendered.push(svg);
        return Buffer.from('webp');
      };
      try {
        await handleRpsInteraction(
          economy,
          {
            id: key(),
            user,
            ...(source === 'guild'
              ? {
                  member: {
                    displayName: 'avatar-owner',
                    displayAvatarURL: (options) =>
                      client.rest.cdn.guildMemberAvatar(
                        guildId,
                        user.id,
                        hash,
                        options,
                      ),
                  },
                }
              : {}),
            commandName: XP_KO.games.rps.command,
            channelId,
            options: { get: () => ({ value: '1000' }) },
          },
          { images, reply: async (response) => responses.push(response) },
        );
        assert.equal(downloads.length, 1);
        assert.equal(
          downloads[0],
          `https://cdn.discordapp.com/${
            source === 'guild'
              ? `guilds/${guildId}/users/${user.id}/avatars`
              : `avatars/${user.id}`
          }/${hash}.png?size=128`,
        );
        assert.ok(rendered[0].includes(photo.toString('base64')));
        assert.equal(responses[0].files[0].name, 'rps.webp');
        assert.equal(
          store.database.prepare('SELECT state FROM xp_rps_rounds').get().state,
          'choosing',
        );
        assert.equal(balance(), 9000);
        assert.deepEqual(await images.avatar(downloads[0]), photo);
        assert.equal(downloads.length, 1);
      } finally {
        await images.close();
        await client.destroy();
      }
    });

  it('settles at the reveal boundary and replaces the animation with its static final image', async () => {
    const responses = [];
    const svgs = [];
    const images = {
      avatar: async () => null,
      render: async (svg) => {
        svgs.push(svg);
        return Buffer.from('webp');
      },
      renderAnimationWithStill: async (frames, delays) => {
        svgs.push(...frames);
        assert.deepEqual(delays, [700, 1500, 2200]);
        return {
          animation: Buffer.from('animated-webp'),
          still: Buffer.from('static-final-webp'),
        };
      },
    };
    const interaction = {
      id: key(),
      user: { id: XP_OWNER_ID, username: '<@everyone>&' },
      commandName: XP_KO.games.rps.command,
      channelId,
      options: { get: () => ({ value: '1000' }) },
    };
    const run = () =>
      handleRpsInteraction(economy, interaction, {
        images,
        reply: async (response) => {
          responses.push(response);
          if (responses.length === 3) {
            const id = interaction.customId.split(':')[3];
            assert.equal(economy.rps.get(id).state, 'completed');
            assert.equal(balance(), 10880);
          }
        },
        pause: async (milliseconds) => {
          const current = economy.rps.get(interaction.customId.split(':')[3]);
          assert.equal(
            milliseconds,
            current.state === 'revealing' ? 700 : 1500,
          );
          if (milliseconds === 1500) {
            assert.equal(current.state, 'completed');
            assert.equal(balance(), 10880);
          }
        },
      });
    await run();
    const first = responses.at(-1);
    const chooseId = first.components[0].components[1].custom_id;
    interaction.commandName = undefined;
    interaction.customId = chooseId;
    interaction.id = key();
    await run();
    assert.equal(responses.length, 3);
    assert.equal(responses[1].files[0].name, 'rps.webp');
    assert.equal(responses[2].files[0].name, 'rps-result.webp');
    assert.deepEqual(
      responses[2].files[0].attachment,
      Buffer.from('static-final-webp'),
    );
    assert.deepEqual(responses[2].attachments, []);
    assert.ok(
      svgs.every((svg) =>
        svg.includes('width="720" height="420" viewBox="0 0 1200 700"'),
      ),
    );
    assert.ok(svgs.some((svg) => svg.includes('가위! 바위! 보!')));
    assert.ok(svgs.every((svg) => !svg.includes('<@everyone>')));
    assert.ok(
      responses.every((response) =>
        (response.files ?? []).every(
          (file) => !Object.hasOwn(file, 'description'),
        ),
      ),
    );
    const finished = economy.rps.view(economy.rps.get(chooseId.split(':')[3]));
    assert.equal(rpsPose(finished), 8);
    assert.ok(rpsSvg(finished).includes('data-challenger-x="290"'));
    assert.ok(!rpsSvg(finished).includes('data-hand='));
    const reveal = svgs.find((svg) => svg.includes('data-hand="rock"'));
    assert.ok(reveal.includes('data-challenger-x="170"'));
    assert.ok(reveal.includes('scale(1.6)'));
    assert.match(rpsSvg({ ...finished, state: 'draw', drawCount: 1 }), /<svg/);
    assert.deepEqual(
      [1, 2, 3, 4].map((drawCount) =>
        rpsPose({ ...finished, state: 'draw', drawCount }),
      ),
      [4, 6, 7, 7],
    );
  });

  for (const phase of ['encoding', 'delivery'])
    it(`preserves the settlement boundary when static-result ${phase} fails`, async () => {
      const responses = [];
      const failure = new Error(`Static-result ${phase} failed`);
      const images = {
        avatar: async () => null,
        render: async () => Buffer.from('initial-webp'),
        renderAnimationWithStill: async () => {
          if (phase === 'encoding') throw failure;
          return {
            animation: Buffer.from('animated-webp'),
            still: Buffer.from('static-final-webp'),
          };
        },
      };
      const interaction = {
        id: key(),
        user: { id: XP_OWNER_ID, username: 'owner' },
        commandName: XP_KO.games.rps.command,
        channelId,
        options: { get: () => ({ value: '1000' }) },
      };
      const run = () =>
        handleRpsInteraction(economy, interaction, {
          images,
          reply: async (response) => {
            if (
              phase === 'delivery' &&
              response.files?.[0]?.name === 'rps-result.webp'
            )
              throw failure;
            responses.push(response);
          },
          pause: async () => {},
        });
      await run();
      interaction.commandName = undefined;
      interaction.customId = responses[0].components[0].components[1].custom_id;
      interaction.id = key();
      if (phase === 'encoding') await run();
      else
        await assert.rejects(run(), {
          code: 'REPLY_DELIVERY_FAILED',
          cause: failure,
        });
      assert.equal(balance(), phase === 'encoding' ? 10000 : 10880);
      assert.equal(
        economy.rps.get(interaction.customId.split(':')[3]).state,
        phase === 'encoding' ? 'cancelled' : 'completed',
      );
    });

  it('acknowledges disabled nonowner commands privately without touching balances', async () => {
    for (const game of ['rps', 'slots', 'wheel', 'dice', 'oddEven']) {
      settings(game, { enabled: false });
      const acknowledgements = [];
      const replies = [];
      await handleXpInteraction(
        {
          id: key(),
          commandName: XP_KO.games[game].command,
          guildId,
          channelId,
          user: { id: userId },
          options: { getString: () => '100' },
          isChatInputCommand: () => true,
          async deferReply(options) {
            this.deferred = true;
            acknowledgements.push(options);
          },
          async editReply(response) {
            replies.push(response);
          },
        },
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      assert.equal(acknowledgements[0].flags, MessageFlags.Ephemeral);
      assert.match(JSON.stringify(replies), /비활성화/u);
      assert.equal(balance(userId), 10000);
    }
  });
});
