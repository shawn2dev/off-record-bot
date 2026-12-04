import { expect } from 'chai';
import { describe, it } from 'mocha';
import { EventEmitter } from 'node:events';
import process from 'node:process';
import { setImmediate } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Events } from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { XpAuth } from '../src/xp-auth.js';
import { activeXpGuild } from '../src/xp-guild-control.js';
import { runXpRuntime } from '../src/xp-bot.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';

const OLD = '858648961811873824';
const NEXT = '1448354755012333713';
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
    this.rest = { put: async (path, body) => this.commands.push([path, body]) };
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
  it('drains and closes the old runtime, reloads the durable guild and removes signal listeners', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'offrecord-runtime-'));
    const path = join(directory, 'xp.sqlite');
    const config = {
      token: 'test-token',
      guildId: OLD,
      applicationId: APP,
      databasePath: path,
      excludedChannelIds: [],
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
