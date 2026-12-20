import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { XpStore } from '../src/xp-store.js';
import {
  XpManagedEmbeds,
  validateManagedEmbed,
  normalizeManagedEmbed,
} from '../src/xp-managed-embeds.js';
import { XpApi } from '../src/xp-api.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';

const guildId = '111111111111111111';
const actorId = '222222222222222222';
const channelId = '333333333333333333';
const messageId = '444444444444444444';
const emojiUpload = () => ({
  key: randomUUID(),
  name: 'new_emoji',
  image:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY/0AAAAASUVORK5CYII=',
});
const document = (title = '공지') => ({
  content: '',
  embed: { title, description: '내용', color: 0x00e5ff },
  timestamp: true,
});
const rejected = async (promise, code) => {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );
  expect(error).to.have.property('code', code);
};

describe('Managed dashboard embeds', () => {
  let store, service, discord, calls, timestamp;
  beforeEach(() => {
    store = new XpStore(':memory:');
    timestamp = 1800000000000;
    calls = [];
    discord = {
      channels: async () => ({ items: [] }),
      roles: async () => [{ id: actorId, name: '운영진', color: 0x9b59b6 }],
      emojis: async () => [
        { id: '555555555555555555', name: 'party', animated: false },
        { id: '666666666666666666', name: 'dance', animated: true },
      ],
      createApplicationEmoji: async (name) => {
        calls.push(['emoji', name]);
        return {
          id: '777777777777777777',
          name,
          animated: false,
          source: 'application',
        };
      },
      managedEmbedMessage: async (...args) => {
        calls.push(args);
        return { id: messageId };
      },
    };
    service = new XpManagedEmbeds({ store, discord, clock: () => timestamp });
  });
  afterEach(async () => {
    await service.close();
    store.close();
  });
  const request = (method, path, body, guild = guildId) =>
    service.route(
      guild,
      actorId,
      method,
      new URL(`/api/embeds/${path}`, 'https://test.invalid'),
      body ? { key: randomUUID(), ...body } : undefined,
    );
  const template = (name = '공지', title = '공지') =>
    request('POST', 'templates', { name, document: document(title) });
  const post = (templateId, name = '공지 게시물') =>
    request('POST', 'posts', { templateId, name, channelId });

  it('uploads application emojis once, records only metadata and enforces embed permissions', async () => {
    const body = emojiUpload();
    const context = { config: { guildId }, embeds: service };
    const url = new URL('/api/embeds/emojis', 'https://test.invalid');
    const upload = (permissions) =>
      XpApi.prototype.route.call(context, 'POST', url, body, {
        actor: { userId: actorId },
        permissions,
      });
    await rejected(upload([]), 'FORBIDDEN');
    expect(calls).to.have.length(0);
    const result = await upload(['embeds.manage']);
    expect(result).to.include({ name: body.name, source: 'application' });
    expect(await upload(['embeds.manage'])).to.deep.equal(result);
    expect(calls).to.deep.equal([['emoji', body.name]]);
    expect(
      store.database.prepare('SELECT details_json FROM xp_audit').get()
        .details_json,
    ).to.equal(JSON.stringify(result));
    expect(
      store.database.prepare('SELECT result_json FROM xp_embed_requests').get()
        .result_json,
    ).not.to.include('base64');
  });

  it('rejects invalid emoji files, duplicate names and unexpected parameters before Discord uploads', async () => {
    for (const patch of [
      { name: 'x' },
      { name: 'has space' },
      { name: 'x'.repeat(33) },
      { image: 'data:image/svg+xml;base64,PHN2Zy8+' },
      { image: 'data:image/png;base64,R0lGODlh' },
      { image: 'data:image/png;base64,iVBORw0KGgo' },
      {
        image: `data:image/gif;base64,${Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(262139)]).toString('base64')}`,
      },
      { unexpected: true },
    ])
      await rejected(
        request('POST', 'emojis', { ...emojiUpload(), ...patch }),
        'INVALID_EMOJI_UPLOAD',
      );
    await rejected(
      request('POST', 'emojis?extra=1', emojiUpload()),
      'INVALID_EMOJI_UPLOAD',
    );
    discord.emojis = async () => [
      { id: actorId, name: 'NEW_EMOJI', source: 'application' },
    ];
    await rejected(
      request('POST', 'emojis', emojiUpload()),
      'EMOJI_NAME_CONFLICT',
    );
    expect(calls).to.have.length(0);
  });

  it('does not retry uncertain external uploads and normalizes application emoji aliases and animations', async () => {
    let attempts = 0;
    discord.createApplicationEmoji = async () => {
      attempts += 1;
      throw new Error('Connection closed after upload.');
    };
    const body = emojiUpload();
    await rejected(request('POST', 'emojis', body), 'EMOJI_UPLOAD_UNCERTAIN');
    await rejected(request('POST', 'emojis', body), 'EMOJI_UPLOAD_UNCERTAIN');
    expect(attempts).to.equal(1);
    discord.emojis = async () => [
      { id: actorId, name: 'app_dance', animated: true, source: 'application' },
    ];
    const input = document(':app_dance:');
    input.embed.description = `<:app_dance:${actorId}>`;
    const resolved = await service.resolveDocument(input);
    expect(resolved.embed.title).to.equal(`<a:app_dance:${actorId}>`);
    expect(resolved.embed.description).to.equal(resolved.embed.title);
  });

  it('serializes uploads and distinguishes definite Discord rejection from an unknown outcome', async () => {
    let finish;
    discord.createApplicationEmoji = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const first = request('POST', 'emojis', emojiUpload());
    await Promise.resolve();
    await rejected(
      request('POST', 'emojis', emojiUpload()),
      'EMOJI_UPLOAD_PENDING',
    );
    finish({
      id: actorId,
      name: 'new_emoji',
      source: 'application',
      animated: false,
    });
    await first;
    const input = emojiUpload();
    discord.createApplicationEmoji = async () => {
      throw Object.assign(new Error('Invalid image.'), { status: 400 });
    };
    await rejected(request('POST', 'emojis', input), 'EMOJI_UPLOAD_REJECTED');
    discord.createApplicationEmoji = async () => ({
      id: actorId,
      name: 'new_emoji',
      source: 'application',
      animated: false,
    });
    expect(await request('POST', 'emojis', input)).to.have.property(
      'id',
      actorId,
    );
  });

  it('migrates schema 17 additively without changing existing balances or settings', () => {
    const db = store.database;
    db.prepare(
      'INSERT INTO xp_members (guild_id,user_id,xp_milli) VALUES (?,?,12345000)',
    ).run(guildId, actorId);
    db.prepare("INSERT INTO xp_settings VALUES (?,'gift',1,'{}',1,?)").run(
      guildId,
      actorId,
    );
    db.exec(
      'DROP TABLE xp_embed_posts; DROP TABLE xp_embed_templates; DROP TABLE xp_embed_requests; PRAGMA user_version=17',
    );
    const member = db.prepare('SELECT * FROM xp_members').get();
    const settings = db.prepare('SELECT * FROM xp_settings').get();
    migrateXpDatabase(db);
    expect(db.prepare('PRAGMA user_version').get().user_version).to.equal(28);
    expect(db.prepare('SELECT * FROM xp_members').get()).to.deep.equal(member);
    expect(db.prepare('SELECT * FROM xp_settings').get()).to.deep.equal(
      settings,
    );
    expect(service.list(guildId, 'templates', null).items).to.deep.equal([]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).to.deep.equal([]);
  });

  it('enforces Discord field, URL and 6000-character limits on the server', () => {
    const valid = document();
    valid.embed = {
      title: '제'.repeat(256),
      description: '설'.repeat(4096),
      footer: { text: '푸'.repeat(1648) },
    };
    expect(validateManagedEmbed(valid).embed.footer.text).to.have.length(1648);
    for (const embed of [
      { ...valid.embed, footer: { text: '푸'.repeat(1649) } },
      { description: '설'.repeat(4097) },
      { title: '공지', url: 'javascript:alert(1)' },
      {
        author: {
          name: '작성자',
          icon_url: 'https://user:password@example.com/icon.png',
        },
      },
      { fields: [{ name: '이름', value: '', inline: true }] },
      {
        fields: Array.from({ length: 26 }, () => ({
          name: '이름',
          value: '값',
          inline: true,
        })),
      },
      { color: 0xff00ff },
      { title: '공지', provider: { name: 'forged' } },
    ])
      expect(() => validateManagedEmbed({ ...document(), embed }))
        .to.throw()
        .with.property('code', 'INVALID_EMBED');
  });

  it('creates named templates, saves independent copies and prevents stale or conflicting overwrites', async () => {
    const first = await template();
    const copy = await template('복사본');
    await rejected(template('공지'), 'EMBED_NAME_CONFLICT');
    await request('PUT', `templates/${first.id}`, {
      version: 1,
      name: '새 공지',
      document: document('수정됨'),
    });
    await rejected(
      request('PUT', `templates/${first.id}`, {
        version: 1,
        name: '덮어쓰기',
        document: document(),
      }),
      'EMBED_CONFLICT',
    );
    expect(
      (await request('GET', `templates/${copy.id}`)).document.embed.title,
    ).to.equal('공지');
    expect(
      (await request('GET', `templates/${first.id}`)).document.embed.title,
    ).to.equal('수정됨');
    await rejected(
      request('GET', `templates/${first.id}`, undefined, '555555555555555555'),
      'EMBED_NOT_FOUND',
    );
  });

  it('replays a request without duplicating a post and rejects reuse for another operation', async () => {
    const saved = await template();
    const body = {
      key: randomUUID(),
      templateId: saved.id,
      name: '고유 게시물',
      channelId,
    };
    const first = await request('POST', 'posts', body);
    expect(await request('POST', 'posts', body)).to.deep.equal(first);
    await rejected(
      request('POST', 'posts', { ...body, name: '다른 게시물' }),
      'EMBED_CONFLICT',
    );
    expect((await request('GET', 'posts')).items).to.have.length(1);
  });

  it('sends without mentions and updates existing message IDs when a linked template is edited', async () => {
    const saved = await template();
    const queued = await post(saved.id);
    await service.drain(guildId);
    expect(calls[0][0]).to.equal('create');
    expect(calls[0][3].allowed_mentions).to.deep.equal({
      parse: [],
      replied_user: false,
    });
    expect(calls[0][4]).to.have.length(24);
    await request('PUT', `templates/${saved.id}`, {
      version: 1,
      name: '공지',
      document: document('수정된 공지'),
    });
    await service.drain(guildId);
    expect(calls[1].slice(0, 3)).to.deep.equal(['edit', channelId, messageId]);
    expect(calls[1][3].embeds[0].title).to.equal('수정된 공지');
    const [item] = (await request('GET', 'posts')).items;
    expect(item).to.include({
      id: queued.id,
      messageId,
      state: 'synced',
      syncedVersion: 2,
    });
  });

  it('normalizes aliases and missing animated prefixes while preserving stored inputs, code and URLs', async () => {
    const input = document();
    input.content = ':dance: <@&222222222222222222> :missing:';
    input.embed.description =
      '<:dance:666666666666666666> `:dance:` [보기](https://example.com/:dance:)\n```:dance:```';
    input.embed.fields = [{ name: ':party:', value: ':dance:', inline: true }];
    input.embed.author = { name: ':party:' };
    input.embed.footer = { text: ':dance:' };
    const saved = await request('POST', 'templates', {
      name: '이모지 공지',
      document: input,
    });
    await post(saved.id);
    await service.drain(guildId);
    expect(calls[0][3].content).to.equal(
      '<a:dance:666666666666666666> <@&222222222222222222> :missing:',
    );
    expect(calls[0][3].embeds[0].description).to.equal(
      '<a:dance:666666666666666666> `:dance:` [보기](https://example.com/:dance:)\n```:dance:```',
    );
    expect(calls[0][3].embeds[0].fields[0]).to.include({
      name: '<:party:555555555555555555>',
      value: '<a:dance:666666666666666666>',
    });
    expect(calls[0][3].allowed_mentions.parse).to.deep.equal([]);
    expect(
      (await request('GET', `templates/${saved.id}`)).document,
    ).to.deep.equal(input);
  });

  it('rejects ambiguous emoji aliases and length expansion before saving a template', async () => {
    const emojis = await discord.emojis();
    expect(() =>
      normalizeManagedEmbed(
        {
          ...document(),
          content: ':party:',
        },
        [
          ...emojis,
          { id: '777777777777777777', name: 'party', animated: false },
        ],
      ),
    )
      .to.throw()
      .with.property('code', 'INVALID_EMBED');
    const input = document();
    input.embed.title = ':party:'.repeat(30);
    await rejected(
      request('POST', 'templates', { name: '긴 이모지', document: input }),
      'INVALID_EMBED',
    );
    expect((await request('GET', 'templates')).items).to.have.length(0);
  });

  it('replays saved emoji templates even when metadata is unavailable and rejects conflicting request keys first', async () => {
    const input = document();
    input.content = ':party:';
    const body = { key: randomUUID(), name: '공지', document: input };
    const saved = await request('POST', 'templates', body);
    discord.emojis = async () => {
      throw new Error('metadata unavailable');
    };
    expect(await request('POST', 'templates', body)).to.deep.equal(saved);
    await rejected(
      request('POST', 'templates', { ...body, name: '다른 공지' }),
      'EMBED_CONFLICT',
    );
    expect((await request('GET', 'templates')).items).to.have.length(1);
  });

  it('reports metadata failure before a first send without marking the message uncertain', async () => {
    const input = document();
    input.content = ':party:';
    const saved = await request('POST', 'templates', {
      name: '공지',
      document: input,
    });
    await post(saved.id);
    discord.emojis = async () => {
      throw new Error('metadata unavailable');
    };
    await service.drain(guildId);
    expect(calls).to.have.length(0);
    expect((await request('GET', 'posts')).items[0]).to.include({
      state: 'failed',
      error: 'EMBED_METADATA_FAILED',
      messageId: null,
    });
    expect(
      store.database.prepare('SELECT sending_at FROM xp_embed_posts').get()
        .sending_at,
    ).to.equal(null);
  });

  it('keeps the first message ID and reapplies the latest edit after an in-flight creation', async () => {
    const saved = await template();
    await post(saved.id);
    let finish;
    discord.managedEmbedMessage = (...args) => {
      calls.push(args);
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const delivery = service.drain(guildId);
    await request('PUT', `templates/${saved.id}`, {
      version: 1,
      name: '공지',
      document: document('최신 내용'),
    });
    finish({ id: messageId });
    await delivery;
    expect((await request('GET', 'posts')).items[0]).to.include({
      messageId,
      state: 'pending',
    });
    discord.managedEmbedMessage = async (...args) => {
      calls.push(args);
      return { id: messageId };
    };
    await service.drain(guildId);
    expect(calls[1][0]).to.equal('edit');
    expect(calls[1][3].embeds[0].title).to.equal('최신 내용');
  });

  it('changes a posted message to another template and does not resurrect queued deletions', async () => {
    const first = await template();
    const other = await template('다른 공지', '다른 내용');
    const queued = await post(first.id);
    await service.drain(guildId);
    await request('PUT', `posts/${queued.id}`, {
      version: 1,
      name: '변경한 게시물',
      templateId: other.id,
    });
    await service.drain(guildId);
    expect(calls[1][3].embeds[0].title).to.equal('다른 내용');
    await rejected(
      request('DELETE', `templates/${other.id}`, { version: 1 }),
      'EMBED_IN_USE',
    );
    await request('DELETE', `posts/${queued.id}`, { version: 2 });
    await request('PUT', `templates/${other.id}`, {
      version: 1,
      name: '다른 공지',
      document: document('또 수정'),
    });
    await service.drain(guildId);
    expect(calls[2].slice(0, 3)).to.deep.equal([
      'delete',
      channelId,
      messageId,
    ]);
    expect((await request('GET', 'posts')).items).to.have.length(0);
    await request('DELETE', `templates/${other.id}`, { version: 2 });
  });

  it('does not silently repost missing messages or retry uncertain creations on template edits', async () => {
    const saved = await template();
    await post(saved.id);
    discord.managedEmbedMessage = async () => {
      throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    };
    await service.drain(guildId);
    expect((await request('GET', 'posts')).items[0]).to.include({
      state: 'failed',
      error: 'EMBED_UNCERTAIN',
    });
    await request('PUT', `templates/${saved.id}`, {
      version: 1,
      name: '공지',
      document: document('수정됨'),
    });
    expect((await request('GET', 'posts')).items[0].state).to.equal('failed');
    const item = (await request('GET', 'posts')).items[0];
    await request('POST', `posts/${item.id}/retry`, { version: item.version });
    discord.managedEmbedMessage = async (...args) => {
      calls.push(args);
      return { id: messageId };
    };
    await service.drain(guildId);
    discord.managedEmbedMessage = async () => {
      throw Object.assign(new Error('deleted'), { code: 10008 });
    };
    await request('PUT', `templates/${saved.id}`, {
      version: 2,
      name: '공지',
      document: document('다시 수정'),
    });
    await service.drain(guildId);
    expect((await request('GET', 'posts')).items[0]).to.include({
      state: 'failed',
      messageId,
    });
    expect(calls).to.have.length(1);
  });

  it('recovers interrupted sends as explicit failures instead of creating duplicates after restart', async () => {
    const saved = await template();
    const queued = await post(saved.id);
    store.database
      .prepare(
        "UPDATE xp_embed_posts SET state='pending',sending_at=? WHERE id=?",
      )
      .run(timestamp, queued.id);
    service.start(
      () => guildId,
      () => false,
    );
    expect((await request('GET', 'posts')).items[0]).to.include({
      state: 'failed',
      error: 'EMBED_UNCERTAIN',
    });
  });

  it('enforces owner-assigned embed permission for every API operation', async () => {
    const context = { config: { guildId }, embeds: service };
    const body = { key: randomUUID(), name: '권한 공지', document: document() };
    const url = new URL('/api/embeds/templates', 'https://test.invalid');
    const route = (actor, permissions) =>
      XpApi.prototype.route.call(context, 'POST', url, body, {
        actor: { userId: actor },
        permissions,
      });
    await rejected(route(actorId, []), 'FORBIDDEN');
    const saved = await route(actorId, ['embeds.manage']);
    expect(saved).to.have.property('id');
    const listed = await XpApi.prototype.route.call(
      context,
      'GET',
      url,
      undefined,
      { actor: { userId: XP_OWNER_ID }, permissions: [] },
    );
    expect(listed.items).to.have.length(1);
    const metadata = new URL('/api/embeds/metadata', 'https://test.invalid');
    await rejected(
      XpApi.prototype.route.call(context, 'GET', metadata, undefined, {
        actor: { userId: actorId },
        permissions: [],
      }),
      'FORBIDDEN',
    );
    const result = await XpApi.prototype.route.call(
      context,
      'GET',
      metadata,
      undefined,
      {
        actor: { userId: actorId },
        permissions: ['embeds.manage'],
      },
    );
    expect(result.roles[0]).to.deep.equal({
      id: actorId,
      name: '운영진',
      color: 0x9b59b6,
    });
    expect(result.emojis).to.have.length(2);
  });
});
