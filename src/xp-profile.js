import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { PNG } from 'pngjs';
import { XpError } from './xp-errors.js';
import { XP_KO } from './xp-locale-ko.js';
import { profileSvg } from './xp-profile-image.js';
import { xpForLevel } from './xp.js';

export const PROFILE_ROLES = Object.freeze({
  female: '1448361611021520948',
  male: '1448361509288935465',
  lower: '1448385255378522276',
  upper: '1522143653286641754',
  admin: '1448364184684200097',
});
export const PROFILE_TIER_DIVIDERS = Object.freeze([
  '1581952275017113681',
  '1581951669762265118',
  '1581951635582615657',
  '1581951597246685274',
  '1581953310045249697',
]);
const tierNames = ['common', 'uncommon', 'rare', 'epic', 'legendary'];

export function profileIdentity(member, roles) {
  const owned = new Set(member.roleIds);
  const bounds = [PROFILE_ROLES.lower, PROFILE_ROLES.upper].map(
    (id) => roles.find((role) => role.id === id)?.position,
  );
  if (bounds.some((value) => value === undefined))
    throw new XpError('PROFILE_ROLES_MISSING');
  const [low, high] = bounds.sort((a, b) => a - b);
  const dividers = PROFILE_TIER_DIVIDERS.map(
    (id) => roles.find((role) => role.id === id)?.position,
  );
  if (
    dividers.some(
      (position, index) =>
        position === undefined ||
        position <= (index ? dividers[index - 1] : low) ||
        position >= high,
    )
  )
    throw new XpError('PROFILE_TIERS_MISSING');
  const hiddenRoles = roles
    .filter(
      (role) =>
        owned.has(role.id) &&
        role.position > low &&
        role.position < high &&
        !PROFILE_TIER_DIVIDERS.includes(role.id),
    )
    .sort((a, b) => b.position - a.position);
  const female = owned.has(PROFILE_ROLES.female);
  const male = owned.has(PROFILE_ROLES.male);
  const admin = owned.has(PROFILE_ROLES.admin);
  const tierIndex = hiddenRoles.length
    ? dividers.findIndex((position) => hiddenRoles[0].position < position)
    : 0;
  if (tierIndex < 0) throw new XpError('PROFILE_TIERS_MISSING');
  return {
    displayName: member.displayName,
    gender:
      female === male
        ? XP_KO.profileCard.unknownGender
        : female
          ? XP_KO.profileCard.female
          : XP_KO.profileCard.male,
    hiddenRoles,
    representative: hiddenRoles[0] ?? null,
    admin,
    tier: admin ? 'god' : tierNames[tierIndex],
  };
}

export function parseProfileButton(customId) {
  const match =
    /^xp:profile:(games|period-games|ranking|stats):(\d{17,20}):(30|[12]\d|[1-9])$/.exec(
      customId,
    );
  if (!match) throw new XpError('INVALID_PROFILE_COMPONENT');
  return { action: match[1], userId: match[2], days: Number(match[3]) };
}

export function profileLevelTip(store, guildId, userId, timestamp) {
  const tips = store.levelTips(guildId, userId, timestamp);
  return XP_KO.levelTipsText({
    ...tips,
    kinds: tips.kinds.slice(0, 1),
  }).replace(
    /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200d|\uFE0F|\s)+/u,
    '',
  );
}

function buttons(userId, days, gamesDays) {
  return [
    new ActionRowBuilder()
      .addComponents(
        ...[
          [
            gamesDays === null ? 'games' : 'period-games',
            XP_KO.profileGamesButton,
          ],
          ['ranking', XP_KO.profileRankingButton],
          ['stats', XP_KO.profileStatsButton],
        ].map(([action, label]) =>
          new ButtonBuilder()
            .setCustomId(`xp:profile:${action}:${userId}:${days}`)
            .setLabel(label)
            .setStyle(ButtonStyle.Secondary),
        ),
      )
      .toJSON(),
  ];
}

async function stopRenderer(worker) {
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const stopped = once(worker, 'exit');
  worker.kill();
  await stopped;
}

// Limits apply across guilds; snapshots are read again before every cache lookup.
export class XpProfile {
  constructor({
    store,
    discord,
    fetcher = fetch,
    clock = Date.now,
    onWarning,
  }) {
    this.store = store;
    this.discord = discord;
    this.fetcher = fetcher;
    this.clock = clock;
    this.onWarning = onWarning;
    this.images = new Map();
    this.icons = new Map();
    this.pendingIcons = new Map();
    this.pending = new Map();
    this.jobs = new Map();
    this.worker = null;
    this.sequence = 0;
    this.imageBytes = 0;
    this.iconBytes = 0;
    this.closed = false;
  }

  async icon(url) {
    return this.image(url, 'role');
  }

  async avatar(url) {
    return this.image(url, 'avatar');
  }

  async image(url, kind) {
    if (!url) return null;
    const address = new URL(url);
    if (
      address.protocol !== 'https:' ||
      address.hostname !== 'cdn.discordapp.com' ||
      !(
        kind === 'role'
          ? /^\/role-icons\/\d{17,20}\/(?:a_)?[a-f0-9]+\.png$/
          : /^\/(?:avatars\/\d{17,20}\/(?:a_)?[a-f0-9]+|guilds\/\d{17,20}\/users\/\d{17,20}\/avatars\/(?:a_)?[a-f0-9]+|embed\/avatars\/[0-5])\.png$/
      ).test(address.pathname)
    )
      throw new Error('Invalid Discord image URL.');
    const cached = this.icons.get(url);
    if (cached?.expires > this.clock()) return cached.bytes;
    if (cached) {
      this.iconBytes -= cached.bytes?.length ?? 0;
      this.icons.delete(url);
    }
    if (this.pendingIcons.has(url)) return this.pendingIcons.get(url);
    if (this.pendingIcons.size >= 4) throw new XpError('PROFILE_BUSY');
    const maxSide =
      kind === 'avatar' && address.pathname.startsWith('/embed/avatars/')
        ? 256
        : 128;
    const pending = this.downloadIcon(url, maxSide).finally(() =>
      this.pendingIcons.delete(url),
    );
    this.pendingIcons.set(url, pending);
    return pending;
  }

  async downloadIcon(url, maxSide) {
    let bytes = null;
    try {
      const response = await this.fetcher(url, {
        signal: AbortSignal.timeout(4000),
      });
      if (
        !response.ok ||
        !response.headers.get('content-type')?.startsWith('image/png')
      )
        throw new Error(`Discord image download failed: ${response.status}`);
      if (Number(response.headers.get('content-length')) > 128 * 1024)
        throw new Error('Discord image exceeds size limit.');
      const parts = [];
      let size = 0;
      for await (const part of response.body) {
        size += part.length;
        if (size > 128 * 1024)
          throw new Error('Discord image exceeds size limit.');
        parts.push(part);
      }
      bytes = Buffer.concat(parts);
      if (
        bytes.length < 24 ||
        !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
        bytes.readUInt32BE(16) > maxSide ||
        bytes.readUInt32BE(20) > maxSide
      )
        throw new Error('Discord image has invalid dimensions or format.');
      PNG.sync.read(bytes);
    } catch (error) {
      if (!this.onWarning) throw error;
      this.onWarning(error);
      bytes = null;
    }
    while (
      this.icons.size >= 64 ||
      this.iconBytes + (bytes?.length ?? 0) > 1024 * 1024
    ) {
      const key = this.icons.keys().next().value;
      this.iconBytes -= this.icons.get(key).bytes?.length ?? 0;
      this.icons.delete(key);
    }
    this.icons.set(url, {
      bytes,
      expires: this.clock() + (bytes ? 86400000 : 30000),
    });
    this.iconBytes += bytes?.length ?? 0;
    return bytes;
  }

  render(svg) {
    if (this.closed)
      return Promise.reject(new Error('Profile renderer is closed.'));
    if (this.jobs.size >= 4) return Promise.reject(new XpError('PROFILE_BUSY'));
    const pixelBytes = 900 * Number(/height="(\d+)"/.exec(svg)?.[1]) * 4;
    if (
      !Number.isSafeInteger(pixelBytes) ||
      pixelBytes <= 0 ||
      pixelBytes > 32 * 1024 * 1024
    )
      return Promise.reject(new Error('Invalid profile image dimensions.'));
    clearTimeout(this.idleTimer);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(new Error('Profile rendering timed out.')),
        15000,
      );
      this.jobs.set(id, { resolve, reject, timer, svg, pixelBytes });
      this.start();
    });
  }

  start() {
    if (this.dispatching) return;
    this.dispatching = this.dispatch()
      .catch((error) => this.fail(error))
      .finally(() => {
        this.dispatching = null;
      });
  }

  async dispatch() {
    if (this.closed || this.currentJob || !this.jobs.size) return;
    const [id, job] = this.jobs.entries().next().value;
    this.currentJob = id;
    // Native allocations must be released by the OS, not left to the JS collector.
    if (this.worker && this.workerPixels + job.pixelBytes > 8 * 1024 * 1024) {
      const previous = this.worker;
      this.worker = null;
      await stopRenderer(previous);
    }
    if (this.closed || !this.jobs.has(id)) return;
    if (!this.worker) {
      const worker = fork(new URL('./xp-profile-worker.js', import.meta.url), {
        env: {},
        serialization: 'advanced',
        execArgv: ['--max-old-space-size=32'],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      this.worker = worker;
      this.workerPixels = 0;
      worker.on('message', ({ id, bytes, error }) => {
        const job = this.jobs.get(id);
        if (!job) return;
        clearTimeout(job.timer);
        this.jobs.delete(id);
        this.currentJob = null;
        if (error)
          job.reject(
            Object.assign(new Error(error.message), { stack: error.stack }),
          );
        else job.resolve(Buffer.from(bytes));
        if (!this.jobs.size)
          this.idleTimer = setTimeout(() => {
            if (this.worker === worker) this.worker = null;
            void stopRenderer(worker);
          }, 60000).unref();
        else this.start();
      });
      const fail = (error) => {
        if (this.worker !== worker) return;
        this.fail(error);
      };
      worker.on('error', fail);
      worker.on('exit', (code) =>
        fail(new Error(`Profile worker exited: ${code}`)),
      );
    }
    this.workerPixels += job.pixelBytes;
    const worker = this.worker;
    worker.send({ id, svg: job.svg }, (error) => {
      if (error && this.worker === worker) this.fail(error);
    });
  }

  fail(error) {
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    this.jobs.clear();
    this.currentJob = null;
    const worker = this.worker;
    this.worker = null;
    if (worker) this.stoppingWorker = stopRenderer(worker);
  }

  async reply(interaction, timestamp) {
    const guildId = interaction.guildId;
    const userId =
      interaction.options.getUser(XP_KO.memberOption)?.id ??
      interaction.user.id;
    const gamesDays = interaction.options.getInteger(XP_KO.daysOption);
    const days = gamesDays ?? 7;
    if (!Number.isInteger(days) || days < 1 || days > 30)
      throw new XpError('INVALID_PROFILE_PERIOD');
    const member = await this.discord.member(userId, { cached: true });
    if (!member || member.bot) throw new XpError('INVALID_MEMBER');
    const data = {
      ...profileIdentity(member, this.discord.profileRoles()),
      guildId,
      userId,
      days,
      gamesDays,
      renderedAt: timestamp,
      profile: this.store.profile(guildId, userId),
      level: this.store.levelTarget(
        guildId,
        userId,
        interaction.options.getInteger(XP_KO.profileTargetOption),
      ),
      activity: this.store.activityRanks(guildId, userId, days, timestamp),
      games: this.store.gameRecords(
        guildId,
        userId,
        gamesDays === null ? null : { days: gamesDays, timestamp },
      ).total,
      tip: profileLevelTip(this.store, guildId, userId, timestamp),
    };
    const startXp = xpForLevel(
      data.level.currentLevel,
      this.store.settings(guildId, 'activity').value.levelFormula,
    );
    data.level.progressXp = data.level.currentXp - startXp;
    data.level.spanXp = Math.max(0, data.level.targetXp - startXp);
    const [icon, avatar] = await Promise.all([
      this.icon(data.representative?.iconUrl),
      this.avatar(member.avatarUrl),
    ]);
    const svg = profileSvg(data, icon, avatar);
    const key = createHash('sha256').update(svg).digest('hex');
    const cached = this.images.get(key);
    let bytes;
    if (cached?.expires > this.clock()) bytes = cached.bytes;
    else {
      if (cached) {
        this.images.delete(key);
        this.imageBytes -= cached.bytes.length;
      }
      let pending = this.pending.get(key);
      if (!pending) {
        pending = this.render(svg)
          .then((value) => {
            if (value.length > 6 * 1024 * 1024)
              throw new Error('Profile image exceeds size limit.');
            while (
              this.images.size >= 16 ||
              this.imageBytes + value.length > 6 * 1024 * 1024
            ) {
              const oldest = this.images.keys().next().value;
              this.imageBytes -= this.images.get(oldest).bytes.length;
              this.images.delete(oldest);
            }
            this.images.set(key, {
              bytes: value,
              expires: this.clock() + 30000,
            });
            this.imageBytes += value.length;
            return value;
          })
          .finally(() => this.pending.delete(key));
        this.pending.set(key, pending);
      }
      bytes = await pending;
    }
    return {
      files: [{ attachment: bytes, name: 'recording.png' }],
      components: buttons(userId, days, gamesDays),
      allowedMentions: { parse: [] },
    };
  }

  async close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.fail(new Error('Profile renderer is closed.'));
    await this.stoppingWorker;
    await this.dispatching;
    await Promise.allSettled([
      ...this.pending.values(),
      ...this.pendingIcons.values(),
    ]);
    this.images.clear();
    this.icons.clear();
    this.imageBytes = 0;
    this.iconBytes = 0;
  }
}
