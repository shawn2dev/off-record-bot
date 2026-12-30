import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import { PNG } from 'pngjs';
import { XpError } from './xp-errors.js';
import { XP_KO } from './xp-locale-ko.js';
import { profileSvg } from './xp-profile-image.js';
import { xpForLevel } from './xp.js';
import { profileIdentity } from './xp-profile-identity.js';

export {
  PROFILE_ROLES,
  PROFILE_TIER_DIVIDERS,
  profileIdentity,
} from './xp-profile-identity.js';

export function parseProfileButton(customId) {
  const gifts =
    /^xp:profile:(gifts|gifts-page):(\d{17,20}):([1-9]\d{0,8})$/.exec(customId);
  if (gifts)
    return { action: gifts[1], userId: gifts[2], page: Number(gifts[3]) };
  const match =
    /^xp:profile:(games|period-games|ranking|stats):(\d{17,20}):(30|[12]\d|[1-9])$/.exec(
      customId,
    );
  if (!match) throw new XpError('INVALID_PROFILE_COMPONENT');
  return { action: match[1], userId: match[2], days: Number(match[3]) };
}

export function profileLevelTip(store, guildId, userId, timestamp) {
  return XP_KO.levelTipsText(store.levelTips(guildId, userId, timestamp));
}

export function profileGiftsReply(store, guildId, userId, page = 1) {
  const records = store.giftRecords(guildId, userId, page);
  const embed = new EmbedBuilder()
    .setColor(0x49dccf)
    .setTitle(XP_KO.profileGiftsTitle)
    .setDescription(
      `${XP_KO.profileGiftsOwner(userId)}${records.recipients.length ? '' : `\n\n${XP_KO.profileGiftsEmpty}`}`,
    );
  if (records.recipients.length)
    embed.addFields(
      {
        name: XP_KO.profileGiftsRecipient,
        value: records.recipients
          .map((recipient) => `<@${recipient.userId}>`)
          .join('\n'),
        inline: true,
      },
      {
        name: XP_KO.profileGiftsXp,
        value: records.recipients
          .map((recipient) => `${XP_KO.numberValue(recipient.amountXp)}xp`)
          .join('\n'),
        inline: true,
      },
    );
  embed
    .addFields({
      name: '────────────────────',
      value: XP_KO.profileGiftsTotal(records.totalXp),
    })
    .setFooter({
      text: [
        XP_KO.profileGiftsPage(records.page, records.pages),
        XP_KO.profileGiftsFooter,
      ].join(' · '),
    });
  const components = [];
  if (records.pages > 1)
    components.push(
      new ActionRowBuilder()
        .addComponents(
          ...[
            [-1, XP_KO.profileGiftsPrevious],
            [1, XP_KO.profileGiftsNext],
          ].map(([offset, label]) =>
            new ButtonBuilder()
              .setCustomId(
                `xp:profile:gifts-page:${userId}:${Math.max(1, Math.min(records.pages, records.page + offset))}`,
              )
              .setLabel(label)
              .setStyle(ButtonStyle.Secondary)
              .setDisabled(
                offset < 0
                  ? records.page === 1
                  : records.page === records.pages,
              ),
          ),
        )
        .toJSON(),
    );
  return {
    embeds: [embed.toJSON()],
    components,
    allowedMentions: { parse: [] },
  };
}

function buttons(userId, days, gamesDays) {
  return [
    new ActionRowBuilder()
      .addComponents(
        ...[
          [
            gamesDays === null ? 'games' : 'period-games',
            XP_KO.profileGamesButton,
            days,
          ],
          ['gifts', XP_KO.profileGiftsButton, 1],
        ].map(([action, label, value]) =>
          new ButtonBuilder()
            .setCustomId(`xp:profile:${action}:${userId}:${value}`)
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

  render(
    svg,
    { format = 'png', frames = [svg], delays = [], includeStill = false } = {},
  ) {
    if (this.closed)
      return Promise.reject(new Error('Profile renderer is closed.'));
    if (this.jobs.size >= 4) return Promise.reject(new XpError('PROFILE_BUSY'));
    if (
      !['png', 'webp'].includes(format) ||
      typeof includeStill !== 'boolean' ||
      !Array.isArray(frames) ||
      !frames.length ||
      frames.length > 3 ||
      (includeStill && (format !== 'webp' || frames.length < 2)) ||
      frames.some((frame) => typeof frame !== 'string') ||
      (format === 'png' && frames.length !== 1) ||
      (frames.length > 1 &&
        (delays.length !== frames.length ||
          delays.some((value) => !Number.isInteger(value) || value <= 0)))
    )
      return Promise.reject(new Error('Invalid image sequence.'));
    const root = /^<svg\b[^>]*>/.exec(svg)?.[0] ?? '';
    const width = Number(/\swidth="(\d+)"/.exec(root)?.[1]);
    const height = Number(/\sheight="(\d+)"/.exec(root)?.[1]);
    const pixelBytes = width * height * 4 * frames.length;
    if (
      !Number.isSafeInteger(pixelBytes) ||
      pixelBytes <= 0 ||
      pixelBytes > 32 * 1024 * 1024
    )
      return Promise.reject(new Error('Invalid profile image dimensions.'));
    if (
      frames.some((frame) => {
        const tag = /^<svg\b[^>]*>/.exec(frame)?.[0] ?? '';
        return (
          Number(/\swidth="(\d+)"/.exec(tag)?.[1]) !== width ||
          Number(/\sheight="(\d+)"/.exec(tag)?.[1]) !== height
        );
      })
    )
      return Promise.reject(new Error('Image sequence dimensions differ.'));
    clearTimeout(this.idleTimer);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(new Error('Profile rendering timed out.')),
        15000,
      );
      this.jobs.set(id, {
        resolve,
        reject,
        timer,
        svg,
        pixelBytes,
        frames,
        delays,
        format,
        includeStill,
      });
      this.start();
    });
  }

  renderAnimation(frames, delays) {
    return this.render(frames[0], { format: 'webp', frames, delays });
  }

  renderAnimationWithStill(frames, delays) {
    return this.render(frames[0], {
      format: 'webp',
      frames,
      delays,
      includeStill: true,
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
    if (
      this.worker &&
      (job.format === 'webp' ||
        this.workerPixels + job.pixelBytes > 8 * 1024 * 1024)
    ) {
      const previous = this.worker;
      this.worker = null;
      await stopRenderer(previous);
    }
    if (this.closed || !this.jobs.has(id)) return;
    if (!this.worker) {
      const worker = fork(new URL('./xp-profile-worker.js', import.meta.url), {
        env: job.includeStill
          ? { UV_THREADPOOL_SIZE: '1', MALLOC_ARENA_MAX: '2' }
          : {},
        serialization: 'advanced',
        execArgv: ['--max-old-space-size=32'],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      this.worker = worker;
      this.workerPixels = 0;
      worker.on('message', (message) => {
        void this.complete(worker, message).catch((error) => this.fail(error));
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
    worker.send(
      {
        id,
        svg: job.svg,
        frames: job.frames,
        delays: job.delays,
        format: job.format,
        includeStill: job.includeStill,
      },
      (error) => {
        if (error && this.worker === worker) this.fail(error);
      },
    );
  }

  async complete(worker, { id, bytes, still, error }) {
    const job = this.jobs.get(id);
    if (!job) return;
    if (job.format === 'webp') {
      this.worker = null;
      await stopRenderer(worker);
    }
    if (!this.jobs.has(id)) return;
    const result = error
      ? null
      : job.includeStill
        ? { animation: Buffer.from(bytes), still: Buffer.from(still) }
        : Buffer.from(bytes);
    clearTimeout(job.timer);
    this.jobs.delete(id);
    this.currentJob = null;
    if (error)
      job.reject(
        Object.assign(new Error(error.message), { stack: error.stack }),
      );
    else job.resolve(result);
    if (this.jobs.size) this.start();
    else if (this.worker === worker)
      this.idleTimer = setTimeout(() => {
        if (this.worker === worker) this.worker = null;
        void stopRenderer(worker);
      }, 60000).unref();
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
      giftedXp: this.store.giftRecords(guildId, userId).totalXp,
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
