import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { beforeEach, afterEach, describe, it } from 'mocha';
import sinon from 'sinon';
import { MessageFlags } from 'discord.js';
import { XpCommandQueue } from '../src/xp-command-queue.js';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { handleXpInteraction } from '../src/xp-bot.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';

describe('Bounded heavy-command queue', () => {
  let queue, clock;
  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: Date.now() });
    queue = new XpCommandQueue();
  });
  afterEach(() => {
    queue.close();
    clock.restore();
  });

  it('admits one job and ten FIFO waiters, rejects overflow and releases only once', async () => {
    let release = await queue.acquire();
    const admitted = [];
    const onWait = sinon.spy();
    const pending = Array.from({ length: 10 }, (_, index) =>
      queue.acquire({ onWait }).then((nextRelease) => {
        admitted.push(index);
        return nextRelease;
      }),
    );
    await assert.rejects(queue.acquire(), { code: 'COMMAND_QUEUE_FULL' });
    assert.deepEqual(admitted, []);
    for (let index = 0; index < 10; index++) {
      release();
      release();
      release = await pending[index];
      assert.deepEqual(
        admitted,
        Array.from({ length: index + 1 }, (_, i) => i),
      );
    }
    release();
    const recovered = await queue.acquire();
    recovered();
    await clock.tickAsync(10000);
    assert.equal(onWait.callCount, 0);
  });

  it('notifies once at ten seconds and expires without consuming the next slot', async () => {
    const release = await queue.acquire();
    const onWait = sinon.spy();
    const pending = queue.acquire({ onWait });
    const expired = assert.rejects(pending, { code: 'COMMAND_QUEUE_TIMEOUT' });
    await clock.tickAsync(9999);
    assert.equal(onWait.callCount, 0);
    await clock.tickAsync(1);
    assert.equal(onWait.callCount, 1);
    await clock.tickAsync(20000);
    await expired;
    assert.equal(onWait.callCount, 1);
    release();
    (await queue.acquire())();
  });

  it('waits for an in-flight notice and never executes after the queue deadline', async () => {
    const release = await queue.acquire();
    const notice = Promise.withResolvers();
    let admitted = false;
    const pending = queue
      .acquire({ onWait: () => notice.promise })
      .then((nextRelease) => {
        admitted = true;
        nextRelease();
      });
    const expired = assert.rejects(pending, { code: 'COMMAND_QUEUE_TIMEOUT' });
    await clock.tickAsync(10000);
    release();
    await clock.tickAsync(30000);
    assert.equal(admitted, false);
    notice.resolve();
    await expired;
    (await queue.acquire())();
  });

  it('reports notice delivery failures without losing a slot or the original work', async () => {
    const release = await queue.acquire();
    const error = new Error('Discord unavailable');
    const onWaitError = sinon.spy();
    const pending = queue.acquire({
      onWait: async () => {
        throw error;
      },
      onWaitError,
    });
    await clock.tickAsync(10000);
    assert.equal(onWaitError.callCount, 1);
    assert.equal(onWaitError.firstCall.args[0], error);
    release();
    (await pending)();
    (await queue.acquire())();
  });

  it('cancels waiters during a switch, can resume, and rejects new work after shutdown', async () => {
    const release = await queue.acquire();
    const onWait = sinon.spy();
    const first = assert.rejects(queue.acquire({ onWait }), {
      code: 'COMMAND_QUEUE_CLOSED',
    });
    queue.cancelPending();
    await first;
    release();
    const resumed = await queue.acquire();
    const second = assert.rejects(queue.acquire({ onWait }), {
      code: 'COMMAND_QUEUE_CLOSED',
    });
    queue.close();
    await second;
    resumed();
    await clock.tickAsync(30000);
    assert.equal(onWait.callCount, 0);
    await assert.rejects(queue.acquire(), { code: 'COMMAND_QUEUE_CLOSED' });
  });
});

describe('Shared command admission and private waiting notices', () => {
  const guildId = '111111111111111111';
  const channelId = '444444444444444444';
  let store, economy, queue, clock, profile, tracker, stopping, serial;
  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: Date.now() });
    store = new XpStore(':memory:');
    store.activate(guildId, XP_OWNER_ID, Date.now(), 1);
    store.transaction(() =>
      store.applyXp(guildId, XP_OWNER_ID, 10000000, {
        key: 'queue-seed',
        kind: 'adjust',
        timestamp: Date.now(),
      }),
    );
    setRpsEnabled(true);
    economy = new XpEconomy(store, {
      guildId,
      discord: {
        member: async (id) => ({
          userId: id,
          roleIds: [],
          bot: false,
          joinedAt: 1,
        }),
      },
    });
    queue = new XpCommandQueue();
    stopping = false;
    serial = 0;
    tracker = { guildId, active: true, checkpoint() {} };
    profile = {
      reply: async () => ({
        files: [{ name: 'recording.png', attachment: Buffer.from('profile') }],
        allowedMentions: { parse: [] },
      }),
      avatar: async () => null,
      render: async () => Buffer.from('rps'),
    };
  });
  afterEach(async () => {
    queue.close();
    await economy.close();
    store.close();
    clock.restore();
  });
  const balance = () => store.member(guildId, XP_OWNER_ID).xp_milli / 1000;
  const setRpsEnabled = (enabled) => {
    const games = store.settings(guildId, 'games');
    store.updateSettings(
      guildId,
      'games',
      { ...games.value, rps: { ...games.value.rps, enabled } },
      games.version,
      { userId: XP_OWNER_ID, roleIds: [] },
      Date.now(),
    );
  };
  const request = (commandName = XP_KO.profileCommand) => ({
    id: `${((BigInt(Date.now()) - 1420070400000n) << 22n) + BigInt(++serial)}`,
    guildId,
    channelId,
    commandName,
    user: { id: XP_OWNER_ID, username: 'owner' },
    options: {
      getString: () => '1000',
      getInteger: () => null,
      getUser: () => null,
    },
    replies: [],
    notices: [],
    isChatInputCommand() {
      return Boolean(this.commandName);
    },
    isButton() {
      return Boolean(this.customId);
    },
    async deferReply(options) {
      this.ack = options;
      this.deferred = true;
    },
    async deferUpdate() {
      this.updated = true;
      this.deferred = true;
    },
    async editReply(response) {
      this.replies.push(response);
    },
    async followUp(response) {
      this.notices.push(response);
    },
  });
  const run = (interaction) =>
    handleXpInteraction(
      interaction,
      store,
      tracker,
      () => stopping,
      economy,
      () => ({}),
      profile,
      queue,
    );

  it('queues every image-card/game command before executing its financial or rendering path', async () => {
    for (const command of [
      XP_KO.attendanceCommand,
      XP_KO.profileCommand,
      ...Object.values(XP_KO.games).map((game) => game.command),
    ]) {
      const release = await queue.acquire();
      const interaction = request(command);
      const pending = run(interaction);
      await clock.tickAsync(0);
      assert.equal(interaction.deferred, true, command);
      assert.equal(interaction.replies.length, 0, command);
      assert.equal(balance(), 10000, command);
      queue.cancelPending();
      await pending;
      assert.equal(
        interaction.replies[0].content,
        XP_KO.errors.COMMAND_QUEUE_CLOSED,
        command,
      );
      release();
    }
  });

  it('serializes profile and game work without blocking text commands or debiting waiting wagers', async () => {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    profile.reply = async () => {
      entered.resolve();
      await finish.promise;
      return {
        files: [{ name: 'recording.png', attachment: Buffer.from('p') }],
      };
    };
    const card = request();
    const first = run(card);
    await entered.promise;
    const game = request(XP_KO.games.rps.command);
    const second = run(game);
    await clock.tickAsync(0);
    assert.equal(game.deferred, true);
    assert.equal(balance(), 10000);
    assert.equal(game.replies.length, 0);
    const records = request(XP_KO.gameRecordsCommand);
    await run(records);
    assert.equal(records.replies.length, 1);
    assert.equal(balance(), 10000);
    finish.resolve();
    await Promise.all([first, second]);
    assert.equal(balance(), 9000);
    assert.equal(game.replies.at(-1).files[0].name, 'rps.webp');
  });

  it('delivers the ten-second notice privately before clearing the public placeholder on the final card', async () => {
    const release = await queue.acquire();
    const notice = Promise.withResolvers();
    const card = request();
    card.followUp = async (response) => {
      card.notices.push(response);
      await notice.promise;
    };
    const pending = run(card);
    await clock.tickAsync(9999);
    assert.equal(card.notices.length, 0);
    assert.equal(card.replies.length, 0);
    await clock.tickAsync(1);
    assert.equal(card.ack, undefined);
    assert.equal(card.replies[0].content, XP_KO.commandQueueProcessing);
    assert.equal(card.notices.length, 1);
    assert.equal(card.notices[0].flags, MessageFlags.Ephemeral);
    assert.equal(
      card.notices[0].content,
      '요청이 많아 순서대로 처리하고 있어요.',
    );
    release();
    await clock.tickAsync(0);
    assert.equal(card.replies.length, 1);
    notice.resolve();
    await pending;
    assert.equal(card.replies.at(-1).content, '');
    assert.equal(card.replies.at(-1).files[0].name, 'recording.png');
  });

  it('keeps a private owner game message untouched while its component is waiting', async () => {
    setRpsEnabled(false);
    const game = request(XP_KO.games.rps.command);
    await run(game);
    assert.equal(game.ack.flags, MessageFlags.Ephemeral);
    const match = economy.rps.view(
      store.database.prepare('SELECT * FROM xp_rps_rounds').get(),
    );
    economy.rng = () => 2;
    await economy.execute('rps.choose', XP_OWNER_ID, {
      id: match.id,
      roundIndex: 1,
      channelId,
      choice: 'rock',
      key: 'queue-draw',
    });
    economy.rps.finish(match.id);
    const release = await queue.acquire();
    const button = request(null);
    button.customId = `xe:rps:stop:${match.id}:${XP_OWNER_ID}:1:-`;
    button.message = {
      flags: { has: (flag) => flag === MessageFlags.Ephemeral },
    };
    const pending = run(button);
    await clock.tickAsync(10000);
    assert.equal(button.updated, true);
    assert.equal(button.replies.length, 0);
    assert.equal(button.notices[0].flags, MessageFlags.Ephemeral);
    release();
    await pending;
    assert.equal(button.replies.length, 1);
    assert.equal(balance(), 9940);
  });

  it('rejects a queued game if a settings change would alter private test visibility', async () => {
    const release = await queue.acquire();
    const game = request(XP_KO.games.rps.command);
    const pending = run(game);
    await clock.tickAsync(0);
    setRpsEnabled(false);
    release();
    await pending;
    assert.equal(
      game.replies.at(-1).content,
      XP_KO.errors.COMMAND_QUEUE_CHANGED,
    );
    assert.equal(balance(), 10000);
    const retry = request(XP_KO.games.rps.command);
    await run(retry);
    assert.equal(retry.ack.flags, MessageFlags.Ephemeral);
    assert.equal(retry.replies.at(-1).files[0].name, 'rps.webp');
  });

  for (const reason of ['full', 'timeout', 'shutdown'])
    it(`does not charge or create a game on queue ${reason}`, async () => {
      const release = await queue.acquire();
      const fillers = [];
      if (reason === 'full')
        for (let index = 0; index < 10; index++) {
          const pending = queue.acquire();
          fillers.push(
            assert.rejects(pending, { code: 'COMMAND_QUEUE_CLOSED' }),
          );
        }
      const game = request(XP_KO.games.rps.command);
      const pending = run(game);
      await clock.tickAsync(0);
      if (reason === 'timeout') await clock.tickAsync(30000);
      if (reason === 'shutdown') {
        stopping = true;
        queue.close();
      }
      await pending;
      assert.equal(balance(), 10000);
      assert.equal(
        store.database.prepare('SELECT count(*) AS n FROM xp_rps_rounds').get()
          .n,
        0,
      );
      assert.equal(
        game.replies.at(-1).content,
        XP_KO.errors[
          reason === 'full'
            ? 'COMMAND_QUEUE_FULL'
            : reason === 'timeout'
              ? 'COMMAND_QUEUE_TIMEOUT'
              : 'COMMAND_QUEUE_CLOSED'
        ],
      );
      queue.close();
      await Promise.all(fillers);
      release();
    });
});
