import { expect } from 'chai';
import { describe, it } from 'mocha';
import { EventEmitter } from 'node:events';
import process from 'node:process';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Events } from 'discord.js';
import sinon from 'sinon';
import { XpStore } from '../src/xp-store.js';
import { XpProfile } from '../src/xp-profile.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { XpAuth } from '../src/xp-auth.js';
import { activeXpGuild } from '../src/xp-guild-control.js';
import { runXpRuntime } from '../src/xp-bot.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { recoverHostingRestore } from '../src/xp-hosting.js';

const OLD = '111111111111111118';
const NEXT = '111111111111111120';
const APP = '333333333333333333';
const env = {
  XP_API_ENABLED: 'true',
  XP_API_ORIGIN: 'https://api.off-record.test',
  XP_OAUTH_CLIENT_SECRET: 'private-test-client-secret',
};

class FakeClient extends EventEmitter {
  constructor() {
    super();
    this.application = { id: APP };
    this.commands = [];
    this.quizCommandCalls = [];
    this.rest = {
      put: async (path, body) => this.commands.push([path, body]),
      get: async (path) => {
        this.quizCommandCalls.push(['get', path]);
        return [{ id: '444444444444444444', name: '퀴즈', type: 1 }];
      },
      post: async (path, body) => {
        this.quizCommandCalls.push(['post', path, body]);
      },
      delete: async (path) => {
        this.quizCommandCalls.push(['delete', path]);
      },
    };
    this.ready = false;
    this.guilds = {
      cache: new Map(
        [OLD, NEXT].map((id) => {
          const guild = {
            id,
            available: true,
            name: `guild-${id}`,
            memberCount: 1,
            voiceStates: { cache: new Map() },
          };
          const member = {
            id: XP_OWNER_ID,
            user: { bot: false, username: 'owner' },
            joinedTimestamp: 1,
            guild,
            roles: { cache: new Map([[id, {}]]) },
          };
          guild.members = {
            fetch: async (options) =>
              options.user ? member : new Map([[member.id, member]]),
          };
          return [id, guild];
        }),
      ),
    };
    this.guilds.fetch = async ({ guild }) => this.guilds.cache.get(guild);
  }

  isReady() {
    return this.ready;
  }
  async login() {
    this.ready = true;
    this.emit(Events.ClientReady);
  }
  async destroy() {
    this.ready = false;
    this.destroyed = true;
  }
}

describe('Guild-bound runtime replacement', () => {
  it('shares profile admission across Discord events and rejects waiters before shutdown drains active work', async () => {
    const store = new XpStore(':memory:');
    const client = new FakeClient();
    const finish = Promise.withResolvers();
    const render = sinon
      .stub(XpProfile.prototype, 'reply')
      .callsFake(async () => {
        await finish.promise;
        return { content: '' };
      });
    let options;
    const completed = runXpRuntime(
      {
        token: 'test-token',
        guildId: OLD,
        applicationId: APP,
        databasePath: ':memory:',
        nicknamePaused: true,
      },
      store,
      {
        environment: env,
        makeClient: () => client,
        makeApi: async (value) => {
          options = value;
          return { close: async () => {} };
        },
      },
    );
    const interaction = (offset) => ({
      id: `${((BigInt(Date.now()) - 1420070400000n) << 22n) + offset}`,
      guildId: OLD,
      user: { id: XP_OWNER_ID },
      commandName: XP_KO.profileCommand,
      isChatInputCommand: () => true,
      replies: [],
      async deferReply() {
        this.deferred = true;
      },
      async editReply(response) {
        this.replies.push(response);
      },
    });
    try {
      for (let count = 0; count < 10 && !options?.isAvailable(); count++)
        await setImmediate();
      expect(options.isAvailable()).to.equal(true);
      client.emit(Events.InteractionCreate, interaction(1n));
      for (let count = 0; count < 10 && !render.called; count++)
        await setImmediate();
      expect(render.callCount).to.equal(1);
      const waiting = interaction(2n);
      client.emit(Events.InteractionCreate, waiting);
      await setImmediate();
      expect(waiting.deferred).to.equal(true);
      expect(render.callCount).to.equal(1);
      options.onGuildChanged();
      for (let count = 0; count < 10 && !waiting.replies.length; count++)
        await setImmediate();
      expect(waiting.replies[0].content).to.equal(
        XP_KO.errors.COMMAND_QUEUE_CLOSED,
      );
      expect(render.callCount).to.equal(1);
      finish.resolve();
      await completed;
      expect(client.destroyed).to.equal(true);
    } finally {
      finish.resolve();
      options?.onGuildChanged();
      try {
        await completed;
      } finally {
        render.restore();
      }
    }
  });

  it('records an escaped interaction rejection and continues serving subsequent commands', async () => {
    const store = new XpStore(':memory:');
    const client = new FakeClient();
    let options;
    const completed = runXpRuntime(
      {
        token: 'test-token',
        guildId: OLD,
        applicationId: APP,
        databasePath: ':memory:',
        nicknamePaused: true,
      },
      store,
      {
        environment: env,
        makeClient: () => client,
        makeApi: async (value) => {
          options = value;
          return { close: async () => {} };
        },
      },
    );
    try {
      for (let count = 0; count < 10 && !options?.isAvailable(); count++)
        await setImmediate();
      let calls = 0;
      options.economy.quiz.handle = async () => {
        calls++;
        if (calls === 1)
          throw Object.assign(new Error('Unknown interaction'), {
            code: 10062,
          });
      };
      const interaction = {
        id: '444444444444444444',
        guildId: OLD,
        user: { id: XP_OWNER_ID },
        commandName: '퀴즈',
        isChatInputCommand: () => true,
      };
      client.emit(Events.InteractionCreate, interaction);
      await setImmediate();
      await setImmediate();
      const row = store.database
        .prepare(
          "SELECT details_json FROM xp_audit WHERE action='diagnostic.runtime' AND json_extract(details_json,'$.code')='INTERACTION_FAILED'",
        )
        .get();
      expect(JSON.parse(row.details_json).error.code).to.equal(10062);
      client.emit(Events.InteractionCreate, interaction);
      await setImmediate();
      expect(calls).to.equal(2);
      expect(options.isAvailable()).to.equal(true);
      expect(client.destroyed).not.to.equal(true);
      await delay(150);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      await delay(600);
      const delayRow = store.database
        .prepare(
          "SELECT details_json FROM xp_audit WHERE action='diagnostic.runtime' AND json_extract(details_json,'$.code')='EVENT_LOOP_DELAY'",
        )
        .get();
      const diagnostic = JSON.parse(delayRow.details_json);
      expect(diagnostic.eventLoopDelayMs).to.be.at.least(350);
      expect(diagnostic.rssBytes).to.be.greaterThan(0);
    } finally {
      options?.onGuildChanged();
      await completed;
    }
  });

  for (const enabled of [true, false]) {
    it(`reconciles an ${enabled ? 'enabled' : 'disabled'} persisted quiz command on fresh runtime startup`, async () => {
      const store = new XpStore(':memory:');
      store.updateSettings(
        OLD,
        'quiz',
        {
          enabled,
          questions: [{ prompt: '문제', answer: '답', hint: '' }],
        },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        Date.now(),
      );
      const client = new FakeClient();
      let options;
      const completed = runXpRuntime(
        {
          token: 'test-token',
          guildId: OLD,
          applicationId: APP,
          databasePath: ':memory:',
          nicknamePaused: true,
        },
        store,
        {
          environment: env,
          makeClient: () => client,
          makeApi: async (value) => {
            options = value;
            return { close: async () => {} };
          },
        },
      );
      try {
        for (let count = 0; count < 10 && !options?.isAvailable(); count++)
          await setImmediate();
        expect(options.isAvailable()).to.equal(true);
        await options.economy.tick();
        const route = `/applications/${APP}/guilds/${OLD}/commands`;
        expect(client.quizCommandCalls.map(([method]) => method)).to.deep.equal(
          enabled ? ['post'] : ['get', 'delete'],
        );
        expect(client.quizCommandCalls[0][1]).to.equal(route);
        if (enabled)
          expect(client.quizCommandCalls[0][2].body.name).to.equal('퀴즈');
        else
          expect(client.quizCommandCalls[1][1]).to.equal(
            `${route}/444444444444444444`,
          );
        await options.economy.tick();
        expect(client.quizCommandCalls).to.have.length(enabled ? 1 : 2);
      } finally {
        options?.onGuildChanged();
        await completed;
      }
    });
  }

  it('never replaces the DB when draining the runtime fails and reports the interrupted request on restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'offrecord-runtime-drain-'));
    const path = join(directory, 'xp.sqlite');
    const store = new XpStore(path);
    const client = new FakeClient();
    const previousExitCode = process.exitCode;
    let options;
    let completed;
    try {
      completed = runXpRuntime(
        {
          token: 'test-token',
          guildId: OLD,
          applicationId: APP,
          databasePath: path,
          nicknamePaused: true,
        },
        store,
        {
          environment: env,
          makeClient: () => client,
          makeApi: async (value) => {
            options = value;
            new XpAuth(store, value.config, { discord: value.discord });
            return {
              close: async () => {
                throw new Error('test drain failure');
              },
            };
          },
        },
      );
      for (let count = 0; count < 10 && !options?.isAvailable(); count++)
        await setImmediate();
      store.database
        .prepare('VACUUM INTO ?')
        .run(join(directory, 'backups', 'xp-drain.sqlite'));
      const { hosting } = options;
      await hosting.prepareBackup(hosting.catalogue()[0].id);
      await hosting.job.validation;
      store.activate(OLD, NEXT, Date.now());
      const id = hosting.claim({
        id: hosting.job.id,
        proof: hosting.job.proof,
        confirmation: '복구',
      });
      options.onDatabaseRestore(id);
      expect(await completed).to.equal(false);
      await setImmediate();
      expect(client.destroyed).to.equal(true);
      expect(hosting.pendingRestore).to.equal(false);
      recoverHostingRestore(path);
      const saved = new XpStore(path);
      try {
        expect(saved.member(OLD, NEXT).active).to.equal(1);
      } finally {
        saved.close();
      }
      expect(hosting.status().lastRestore.state).to.equal('failed');
    } finally {
      if (!client.destroyed && options) {
        options.onGuildChanged();
        await completed;
        await setImmediate();
      }
      process.exitCode = previousExitCode;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const startupFails of [false, true]) {
    it(`drains, restores and ${startupFails ? 'rolls back after a failed' : 'commits after a successful'} fresh Discord startup`, async () => {
      const directory = mkdtempSync(
        join(tmpdir(), 'offrecord-runtime-restore-'),
      );
      const path = join(directory, 'xp.sqlite');
      const config = {
        token: 'test-token',
        guildId: OLD,
        applicationId: APP,
        databasePath: path,
        nicknamePaused: true,
      };
      const previousExitCode = process.exitCode;
      let active;
      const launch = async (failStartup = false) => {
        const store = new XpStore(path);
        const client = new FakeClient();
        if (failStartup) client.guilds.cache.get(OLD).available = false;
        let options;
        let closed = false;
        const completed = runXpRuntime(config, store, {
          environment: env,
          makeClient: () => client,
          makeApi: async (value) => {
            options = value;
            new XpAuth(store, value.config, { discord: value.discord });
            return {
              close: async () => {
                closed = true;
              },
            };
          },
        });
        active = { completed, options: () => options };
        if (!failStartup) {
          for (let count = 0; count < 10 && !options?.isAvailable(); count++)
            await setImmediate();
          expect(options.isAvailable()).to.equal(true);
        }
        return {
          store,
          client,
          options: () => options,
          completed,
          isClosed: () => closed,
        };
      };
      try {
        const old = await launch();
        old.store.database
          .prepare('VACUUM INTO ?')
          .run(join(directory, 'backups', 'xp-runtime.sqlite'));
        const hosting = old.options().hosting;
        await hosting.prepareBackup(hosting.catalogue()[0].id);
        await hosting.job.validation;
        expect(hosting.job.state).to.equal('ready');
        old.store.activate(OLD, NEXT, Date.now());
        const id = hosting.claim({
          id: hosting.job.id,
          proof: hosting.job.proof,
          confirmation: '복구',
        });
        old.options().onDatabaseRestore(id);
        expect(await old.completed).to.equal(true);
        active = null;
        expect(old.isClosed()).to.equal(true);
        expect(old.client.destroyed).to.equal(true);
        expect(() => old.store.database.prepare('SELECT 1')).to.throw();
        const next = await launch(startupFails);
        if (startupFails) {
          expect(await next.completed).to.equal(false);
          active = null;
          recoverHostingRestore(path);
          const restored = new XpStore(path);
          try {
            expect(restored.member(OLD, NEXT).active).to.equal(1);
          } finally {
            restored.close();
          }
        } else {
          expect(next.store.member(OLD, NEXT)).to.equal(undefined);
          expect(next.options().hosting.status().lastRestore.state).to.equal(
            'completed',
          );
          next.options().onGuildChanged();
          await next.completed;
          active = null;
        }
      } finally {
        if (active) {
          active.options()?.onGuildChanged();
          await active.completed;
        }
        process.exitCode = previousExitCode;
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  it('drains and closes the old runtime, reloads the durable guild and removes signal listeners', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'offrecord-runtime-'));
    const path = join(directory, 'xp.sqlite');
    const config = {
      token: 'test-token',
      guildId: OLD,
      applicationId: APP,
      databasePath: path,
      nicknamePaused: true,
    };
    const signals = ['SIGTERM', 'SIGINT'].map((name) =>
      process.listenerCount(name),
    );
    let active;
    const launch = async (guildId) => {
      const store = new XpStore(path);
      const client = new FakeClient();
      let options;
      let closed = false;
      const completed = runXpRuntime({ ...config, guildId }, store, {
        environment: env,
        makeClient: () => client,
        makeApi: async (value) => {
          options = value;
          new XpAuth(store, value.config, { discord: value.discord });
          return {
            close: async () => {
              closed = true;
            },
          };
        },
      });
      active = { completed, client, options: () => options };
      for (let count = 0; count < 10 && !options?.isAvailable(); count += 1)
        await setImmediate();
      expect(options.isAvailable()).to.equal(true);
      expect(options.config.guildId).to.equal(guildId);
      expect(options.economy.guildId).to.equal(guildId);
      return { store, client, options, completed, isClosed: () => closed };
    };
    try {
      const old = await launch(OLD);
      const result = await old.options.guildControl.change(
        XP_OWNER_ID,
        {
          guildId: NEXT,
          version: 0,
        },
        async () => {},
      );
      expect(result.guildId).to.equal(NEXT);
      expect(old.options.isAvailable()).to.equal(false);
      old.options.onGuildChanged();
      expect(await old.completed).to.equal(true);
      active = null;
      expect(old.isClosed()).to.equal(true);
      expect(old.client.destroyed).to.equal(true);
      expect(() => old.store.database.prepare('SELECT 1')).to.throw();
      let saved = new XpStore(path);
      const selected = activeXpGuild(saved, OLD);
      saved.close();
      const next = await launch(selected.guildId);
      expect(next.options.guildControl.status(XP_OWNER_ID)).to.include({
        guildId: NEXT,
        version: 1,
      });
      next.options.onGuildChanged();
      expect(await next.completed).to.equal(true);
      active = null;
      expect(next.client.destroyed).to.equal(true);
      saved = new XpStore(path);
      expect(saved.member(NEXT, XP_OWNER_ID).active).to.equal(1);
      expect(saved.member(OLD, XP_OWNER_ID).active).to.equal(1);
      saved.close();
      expect(
        ['SIGTERM', 'SIGINT'].map((name) => process.listenerCount(name)),
      ).to.deep.equal(signals);
    } finally {
      if (active) {
        active.options().onGuildChanged();
        await active.completed;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
