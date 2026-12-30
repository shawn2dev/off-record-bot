import { expect } from 'chai';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { createXpDiscord } from '../src/xp-discord.js';
import { startXpApi, readXpApiConfig } from '../src/xp-api.js';
import { verifyXpLedger } from '../src/xp-api-maintenance.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XpGuildControl } from '../src/xp-guild-control.js';
import {
  ROLE_PERMISSION_CATALOG,
  DEFAULT_BLOCKED_ROLE_PERMISSIONS,
} from '../src/xp-role-policy.js';

const USER = '123456789012345678';
const OTHER = '234567890123456789';
const GUILD = '345678901234567890';
const PRODUCT_ROLE = '456789012345678901';
const ADMIN_ROLE = '567890123456789012';
const member = (userId) => ({
  userId,
  roleIds: [],
  bot: false,
  joinedAt: 1,
  displayName: '서버 회원',
  nickname: null,
  manageable: true,
});

describe('Dashboard and bot shared-service integration', () => {
  let store,
    economy,
    api,
    base,
    config,
    members,
    tokens,
    now,
    identity,
    roleCalls;
  beforeEach(async () => {
    now = Date.parse('2026-11-25T10:00:00Z');
    store = new XpStore(':memory:');
    store.levelJobDelayMs = 0;
    members = new Map([XP_OWNER_ID, USER, OTHER].map((id) => [id, member(id)]));
    for (const id of members.keys()) store.activate(GUILD, id, now, 1);
    roleCalls = 0;
    const discord = {
      async member(id) {
        return members.has(id) ? structuredClone(members.get(id)) : null;
      },
      async members(roleId) {
        return [...members.values()]
          .filter((entry) => !roleId || entry.roleIds.includes(roleId))
          .map((entry) => structuredClone(entry));
      },
      async roles() {
        return [PRODUCT_ROLE, ADMIN_ROLE].map((id) => ({
          id,
          name: '서버 역할',
          position: 1,
          managed: false,
          dangerous: false,
          manageable: true,
        }));
      },
      async channels() {
        return [{ id: PRODUCT_ROLE, name: '▸역할구매로그', sendable: true }];
      },
      async logChannel(id) {
        if (id !== PRODUCT_ROLE) throw new Error('Unexpected channel');
      },
      async addRole(id, roleId) {
        roleCalls += 1;
        if (!members.get(id).roleIds.includes(roleId))
          members.get(id).roleIds.push(roleId);
      },
      async setNickname(id, name) {
        members.get(id).nickname = name;
      },
    };
    config = {
      ...readXpApiConfig(
        {
          XP_API_ENABLED: 'true',
          XP_API_ORIGIN: 'https://api.off-record.test',
          XP_DASHBOARD_URL: 'https://dashboard.off-record.test/dashboard',
          XP_OAUTH_CLIENT_SECRET: 'private-test-client-secret',
        },
        { guildId: GUILD, applicationId: '678901234567890123' },
      ),
      port: 0,
    };
    economy = new XpEconomy(store, {
      guildId: GUILD,
      discord,
      clock: () => now,
      rng: () => 0,
    });
    api = await startXpApi({
      store,
      economy,
      discord,
      config,
      clock: () => now,
      async fetcher(url) {
        return Response.json(
          url.endsWith('/token')
            ? { access_token: 'provider-test-token' }
            : { id: identity, username: '서버 회원' },
        );
      },
    });
    base = `http://127.0.0.1:${api.address.port}`;
    tokens = new Map();
    for (const id of members.keys()) await issue(id);
  });
  afterEach(async () => {
    await api.close();
    await economy.close();
    store.close();
  });

  async function issue(userId) {
    identity = userId;
    const verifier = randomBytes(32).toString('base64url');
    const attempt = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const started = await api.api.auth.begin({
      returnTo: config.dashboardUrl,
      challenge,
      attempt,
    });
    const completed = await api.api.auth.callback({
      state: new URL(started.redirect).searchParams.get('state'),
      code: 'discord-test-code',
      cookieHeader: started.cookies[0].split(';')[0],
    });
    const code = new URL(completed.redirect).searchParams.get('offrecord_code');
    tokens.set(
      userId,
      api.api.auth.exchange({ code, verifier, attempt }).accessToken,
    );
  }

  it('serves personal lifetime game records and authorized server totals without user/guild overrides or financial writes', async () => {
    await economy.execute('xp.adjust', XP_OWNER_ID, {
      userId: USER,
      amount: 10000,
      operation: 'add',
      reason: '전적 검증',
      key: randomUUID(),
    });
    const input = { game: 'slots', amount: 1000, key: randomUUID() };
    await economy.execute('game.play', USER, input);
    await economy.execute('game.play', USER, input);
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    const personal = await call(USER, '/api/games/records');
    expect(personal.total).to.deep.equal({
      roundCount: 1,
      wageredXp: 1000,
      payoutXp: 1600,
      netXp: 600,
      profitRate: 60,
    });
    expect(personal.games.map((item) => item.game)).to.deep.equal([
      'slots',
      'wheel',
      'oddEven',
      'dice',
      'rps',
    ]);
    expect((await call(OTHER, '/api/games/records')).total.wageredXp).to.equal(
      0,
    );
    const summary = await call(XP_OWNER_ID, '/api/admin/summary');
    expect(summary.gameRecords).to.deep.equal(store.gameRecords(GUILD));
    expect(summary.averageBalanceXp).to.equal(3533);
    expect(summary.medianBalanceXp).to.equal(0);
    expect(summary.shopSpentXp).to.equal(0);
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before);
    await call(USER, '/api/admin/summary', null, 403);
    for (const query of [
      `?userId=${OTHER}`,
      '?manage=true',
      '?guildId=other',
      '?before=1',
      '?limit=1',
    ])
      await call(USER, `/api/games/records${query}`, null, 400);
    await call(USER, '/api/games/records', {}, 404);
    const unauthenticated = await fetch(`${base}/api/games/records`, {
      headers: { Origin: new URL(config.dashboardUrl).origin },
    });
    expect(unauthenticated.status).to.equal(401);
  });

  it('exposes guild settings only to the owner and restarts only after the switch response completes', async () => {
    const target = '777777777777777777';
    const calls = [];
    let paused = false;
    let restarted = false;
    const control = new XpGuildControl({
      store,
      economy,
      commands: () => [{ name: '출석' }],
      clock: () => now,
      admin: {
        name: () => '현재 서버',
        inspect: async (guildId) => {
          calls.push('inspect');
          return { guildId, guildName: '대상 서버', memberCount: 123 };
        },
        commands: async () => calls.push('commands'),
      },
      pause: async (drain) => {
        paused = true;
        await drain();
      },
      resume: () => {
        paused = false;
      },
    });
    api.api.guildControl = control;
    api.api.onGuildChanged = () => {
      restarted = true;
    };
    const current = await call(XP_OWNER_ID, '/api/owner/guild');
    expect(current).to.include({ guildId: GUILD, version: 0 });
    expect((await call(XP_OWNER_ID, '/api/me')).guildId).to.equal(GUILD);
    await call(OTHER, '/api/owner/guild', null, 403);
    await call(OTHER, '/api/owner/guild/preview', { guildId: target }, 403);
    await call(OTHER, '/api/owner/guild', { guildId: target, version: 0 }, 403);
    expect(calls).to.deep.equal([]);
    await call(
      XP_OWNER_ID,
      '/api/owner/guild/preview',
      { guildId: target, actorId: XP_OWNER_ID },
      400,
    );
    await call(XP_OWNER_ID, '/api/owner/guild', { guildId: target }, 400);
    await call(
      XP_OWNER_ID,
      '/api/owner/guild',
      { guildId: target, version: 1 },
      409,
    );
    expect(paused).to.equal(false);
    const preview = await call(XP_OWNER_ID, '/api/owner/guild/preview', {
      guildId: target,
    });
    expect(preview.target).to.include({
      guildId: target,
      guildName: '대상 서버',
    });
    expect(restarted).to.equal(false);
    const result = await call(XP_OWNER_ID, '/api/owner/guild', {
      guildId: target,
      version: 0,
    });
    expect(result).to.include({ guildId: target, loginRequired: true });
    expect(restarted).to.equal(true);
    expect(paused).to.equal(true);
    expect(control.current()).to.deep.equal({ guildId: target, version: 1 });
    await call(XP_OWNER_ID, '/api/me', null, 401);
    await call(OTHER, '/api/me', null, 401);
  });

  it('sets exact experience through the real API with permission checks, idempotency and an intact ledger', async () => {
    const assignment = {
      userId: USER,
      amount: 750,
      operation: 'set',
      reason: '경험치 지정',
      key: randomUUID(),
    };
    await call(OTHER, '/api/xp/adjust', assignment, 403);
    await call(
      XP_OWNER_ID,
      '/api/settings/access',
      {
        version: 0,
        patch: { adminRoles: { [ADMIN_ROLE]: ['xp.adjust'] } },
      },
      200,
      'PUT',
    );
    members.get(OTHER).roleIds = [ADMIN_ROLE];
    for (const id of members.keys()) await issue(id);
    const first = await call(OTHER, '/api/xp/adjust', assignment);
    expect(first).to.include({ operation: 'set', amountXp: 750 });
    expect((await call(USER, '/api/me')).profile.xp).to.equal(750);
    await call(XP_OWNER_ID, '/api/xp/adjust', {
      ...assignment,
      amount: 25,
      operation: 'add',
      key: randomUUID(),
    });
    expect(await call(OTHER, '/api/xp/adjust', assignment)).to.deep.equal(
      first,
    );
    expect((await call(USER, '/api/me')).profile.xp).to.equal(775);
    await call(OTHER, '/api/xp/adjust', { ...assignment, amount: 751 }, 409);
    for (const amount of [100, 0]) {
      const result = await call(OTHER, '/api/xp/adjust', {
        ...assignment,
        amount,
        key: randomUUID(),
      });
      expect(result.profile.xp).to.equal(amount);
    }
    members.get(OTHER).roleIds = [];
    await call(
      OTHER,
      '/api/xp/adjust',
      {
        ...assignment,
        amount: 500,
        key: randomUUID(),
      },
      403,
    );
    expect(store.profile(GUILD, USER).xp).to.equal(0);
    expect(verifyXpLedger(store.database).valid).to.equal(true);
  });

  it('bulk-adjusts a role through the dashboard API with a preview, zero-floor removal and durable receipts', async () => {
    members.get(USER).roleIds = [PRODUCT_ROLE];
    members.get(OTHER).roleIds = [PRODUCT_ROLE];
    const input = {
      roleId: PRODUCT_ROLE,
      amount: 750,
      operation: 'add',
      reason: '역할별 조정',
    };
    const prepare = () =>
      call(XP_OWNER_ID, '/api/xp/adjust/role/preview', input);
    await call(OTHER, '/api/xp/adjust/role/preview', input, 403);
    await call(
      OTHER,
      '/api/xp/adjust/role',
      { ...input, targetHash: 'a'.repeat(64), key: randomUUID() },
      403,
    );
    let preview = await prepare();
    expect(preview).to.include({
      memberCount: 2,
      roleName: '서버 역할',
      amountXp: 750,
    });
    expect(store.profile(GUILD, USER).xp).to.equal(0);
    const request = {
      ...input,
      targetHash: preview.targetHash,
      key: randomUUID(),
    };
    const result = await call(XP_OWNER_ID, '/api/xp/adjust/role', request);
    expect(result).to.include({
      memberCount: 2,
      operation: 'add',
      zeroedCount: 0,
    });
    expect(store.profile(GUILD, USER).xp).to.equal(750);
    expect(store.profile(GUILD, OTHER).xp).to.equal(750);
    expect(store.profile(GUILD, XP_OWNER_ID).xp).to.equal(0);
    members.get(OTHER).roleIds = [];
    expect(
      await call(XP_OWNER_ID, '/api/xp/adjust/role', request),
    ).to.deep.equal(result);
    expect(store.profile(GUILD, USER).xp).to.equal(750);
    await call(
      XP_OWNER_ID,
      '/api/xp/adjust/role',
      { ...request, amount: 751 },
      409,
    );
    await call(
      XP_OWNER_ID,
      '/api/xp/adjust/role',
      { ...request, key: randomUUID() },
      400,
    );
    members.get(OTHER).roleIds = [PRODUCT_ROLE];
    input.operation = 'remove';
    input.amount = 1000;
    preview = await prepare();
    const removed = await call(XP_OWNER_ID, '/api/xp/adjust/role', {
      ...input,
      targetHash: preview.targetHash,
      key: randomUUID(),
    });
    expect(removed).to.include({ memberCount: 2, zeroedCount: 2 });
    expect(store.profile(GUILD, USER).xp).to.equal(0);
    expect(store.profile(GUILD, OTHER).xp).to.equal(0);
    input.operation = 'set';
    input.amount = 0;
    preview = await prepare();
    await call(XP_OWNER_ID, '/api/xp/adjust/role', {
      ...input,
      targetHash: preview.targetHash,
      key: randomUUID(),
    });
    expect(verifyXpLedger(store.database).valid).to.equal(true);
    now += 60001;
    await call(
      XP_OWNER_ID,
      '/api/xp/adjust/role/preview',
      { ...input, extra: true },
      400,
    );
    await call(
      XP_OWNER_ID,
      '/api/xp/adjust/role',
      { ...input, key: randomUUID() },
      400,
    );
    await call(
      XP_OWNER_ID,
      '/api/xp/adjust/role',
      {
        ...input,
        targetHash: 'invalid',
        key: randomUUID(),
      },
      400,
    );
    await call(
      XP_OWNER_ID,
      '/api/xp/adjust/role/preview',
      { ...input, roleId: ADMIN_ROLE },
      400,
    );
  });

  it('permits delegated role adjustment but refuses retries after permission is revoked', async () => {
    members.get(USER).roleIds = [PRODUCT_ROLE];
    await call(
      XP_OWNER_ID,
      '/api/settings/access',
      {
        version: 0,
        patch: { adminRoles: { [ADMIN_ROLE]: ['xp.adjust'] } },
      },
      200,
      'PUT',
    );
    members.get(OTHER).roleIds = [ADMIN_ROLE];
    await issue(OTHER);
    const input = {
      roleId: PRODUCT_ROLE,
      amount: 25,
      operation: 'set',
      reason: '역할 지정',
    };
    const preview = await call(OTHER, '/api/xp/adjust/role/preview', input);
    const request = {
      ...input,
      targetHash: preview.targetHash,
      key: randomUUID(),
    };
    const result = await call(OTHER, '/api/xp/adjust/role', request);
    expect(result.memberCount).to.equal(1);
    expect(store.profile(GUILD, USER).xp).to.equal(25);
    members.get(OTHER).roleIds = [];
    await call(OTHER, '/api/xp/adjust/role', request, 403);
    expect(store.profile(GUILD, USER).xp).to.equal(25);
  });

  it('round-trips editable shop copy and categories and validates category-aware listing, saves and drops through the API', async () => {
    const categories = [
      { id: 'default', name: '첫 카테고리' },
      { id: 'special', name: '특별한 역할' },
    ];
    const settings = {
      version: 0,
      patch: { intro: '상점 안내 변경', categories },
    };
    await call(USER, '/api/settings/shop', settings, 403, 'PUT');
    await call(XP_OWNER_ID, '/api/settings/shop', settings, 200, 'PUT');
    const editable = {
      title: '카테고리 상품',
      description: '상품 설명',
      roleId: PRODUCT_ROLE,
      priceXp: 100,
      enabled: true,
      sortOrder: 0,
      categoryId: 'default',
    };
    await call(
      XP_OWNER_ID,
      '/api/products',
      {
        product: { ...editable, categoryId: '' },
        version: 0,
        key: randomUUID(),
      },
      400,
    );
    await call(
      XP_OWNER_ID,
      '/api/products',
      {
        product: { ...editable, categoryId: 'missing' },
        version: 0,
        key: randomUUID(),
      },
      400,
    );
    const created = (
      await call(XP_OWNER_ID, '/api/products', {
        product: editable,
        version: 0,
        key: randomUUID(),
      })
    ).product;
    const listing = await call(USER, '/api/shop');
    expect(listing.intro).to.equal(settings.patch.intro);
    expect(listing.categories).to.deep.equal(categories);
    expect(listing.items[0]).to.include({
      categoryId: 'default',
      categoryName: categories[0].name,
    });
    expect(
      (await call(USER, '/api/shop?categoryId=special')).items,
    ).to.deep.equal([]);
    await call(USER, '/api/shop?categoryId=missing', null, 400);
    await call(
      USER,
      '/api/shop?categoryId=default&categoryId=special',
      null,
      400,
    );
    await call(USER, '/api/shop?manage=true&categoryId=default', null, 403);
    const drop = {
      items: [
        { id: created.id, version: created.version, categoryId: 'special' },
      ],
      key: 'category-drop-api',
    };
    await call(USER, '/api/products/reorder', drop, 403);
    const moved = await call(XP_OWNER_ID, '/api/products/reorder', drop);
    expect(moved.items[0]).to.include({
      categoryId: 'special',
      sortOrder: 0,
      version: created.version + 1,
    });
    expect(
      await call(XP_OWNER_ID, '/api/products/reorder', drop),
    ).to.deep.equal(moved);
    const filtered = await call(USER, '/api/shop?categoryId=special');
    expect(filtered.items[0]).to.include({
      categoryId: 'special',
      categoryName: categories[1].name,
    });
    const update = {
      product: { ...editable, categoryId: 'default', sortOrder: 3 },
      version: moved.items[0].version,
      key: randomUUID(),
    };
    await call(XP_OWNER_ID, `/api/products/${created.id}`, update, 200, 'PUT');
    expect(
      (await call(USER, '/api/shop?categoryId=default')).items[0],
    ).to.include({
      categoryId: 'default',
      sortOrder: 3,
    });
    expect(roleCalls).to.equal(0);
    expect(store.profile(GUILD, USER).xp).to.equal(0);
  });

  it('persists empty category deletion through the settings API and rejects occupied or zero-category requests', async () => {
    const categories = [
      { id: 'default', name: '상품 포함' },
      { id: 'empty', name: '빈 카테고리' },
    ];
    await call(
      XP_OWNER_ID,
      '/api/settings/shop',
      {
        version: 0,
        patch: { categories },
      },
      200,
      'PUT',
    );
    await call(XP_OWNER_ID, '/api/products', {
      version: 0,
      key: randomUUID(),
      product: {
        title: '상품',
        description: '',
        roleId: PRODUCT_ROLE,
        priceXp: 100,
        enabled: false,
        sortOrder: 0,
        categoryId: 'default',
      },
    });
    const before = store.database.prepare('SELECT * FROM xp_products').all();
    const occupied = await call(
      XP_OWNER_ID,
      '/api/settings/shop',
      {
        version: 1,
        patch: { categories: [categories[1]] },
      },
      400,
      'PUT',
    );
    expect(occupied.error.code).to.equal('CATEGORY_NOT_EMPTY');
    await call(
      USER,
      '/api/settings/shop',
      {
        version: 1,
        patch: { categories: [categories[0]] },
      },
      403,
      'PUT',
    );
    await call(
      XP_OWNER_ID,
      '/api/settings/shop',
      {
        version: 1,
        patch: { categories: [categories[0]] },
      },
      200,
      'PUT',
    );
    const latest = await call(XP_OWNER_ID, '/api/settings/shop');
    expect(latest.version).to.equal(2);
    expect(latest.value.categories).to.deep.equal([categories[0]]);
    expect((await call(USER, '/api/shop')).categories).to.deep.equal([
      categories[0],
    ]);
    await call(USER, '/api/shop?categoryId=empty', null, 400);
    await call(
      XP_OWNER_ID,
      '/api/settings/shop',
      {
        version: 1,
        patch: { categories },
      },
      409,
      'PUT',
    );
    await call(
      XP_OWNER_ID,
      '/api/settings/shop',
      {
        version: 2,
        patch: { categories: [] },
      },
      400,
      'PUT',
    );
    expect(
      store.database.prepare('SELECT * FROM xp_products').all(),
    ).to.deep.equal(before);
  });

  it('delegates only log management, exposes current channels/status and rejects forbidden, malformed and stale requests', async () => {
    for (const path of ['/api/channels', '/api/logs', '/api/settings/logs']) {
      await call(USER, path, null, 403);
    }
    expect((await call(USER, '/api/settings')).sections).not.to.have.property(
      'logs',
    );
    const current = await call(XP_OWNER_ID, '/api/settings/logs');
    expect(current.value).to.deep.equal({
      purchase: null,
      raffle: null,
      gift: null,
      xp: null,
      forum: null,
    });
    const saved = await call(
      XP_OWNER_ID,
      '/api/settings/logs',
      {
        version: 0,
        patch: { purchase: PRODUCT_ROLE, raffle: PRODUCT_ROLE },
      },
      200,
      'PUT',
    );
    expect(saved.version).to.equal(1);
    await call(
      XP_OWNER_ID,
      '/api/settings/logs',
      { version: 0, patch: { gift: null } },
      409,
      'PUT',
    );
    await call(
      XP_OWNER_ID,
      '/api/settings/logs',
      { version: 1, patch: { gift: 'bad' } },
      400,
      'PUT',
    );
    await call(XP_OWNER_ID, '/api/channels?after=1', null, 400);
    await call(
      XP_OWNER_ID,
      '/api/settings/access',
      {
        version: 0,
        patch: { adminRoles: { [ADMIN_ROLE]: ['logs.manage'] } },
      },
      200,
      'PUT',
    );
    members.get(USER).roleIds = [ADMIN_ROLE];
    await issue(USER);
    expect((await call(USER, '/api/channels')).items[0].name).to.equal(
      '▸역할구매로그',
    );
    expect((await call(USER, '/api/logs')).items).to.have.length(5);
    expect((await call(USER, '/api/me')).permissionCatalog).to.include(
      'logs.manage',
    );
    await call(
      USER,
      '/api/settings/logs',
      { version: 1, patch: { gift: PRODUCT_ROLE } },
      200,
      'PUT',
    );
    await call(
      USER,
      '/api/settings/attendance',
      { version: 0, patch: { rewardXp: 100 } },
      403,
      'PUT',
    );
  });

  it('exposes role policy only to the fixed owner and prevents delegated, malformed and stale updates', async () => {
    await call(USER, '/api/owner/role-policy', null, 403);
    await call(USER, '/api/settings/rolepolicy', null, 403);
    expect((await call(USER, '/api/settings')).sections).not.to.have.property(
      'rolepolicy',
    );
    const record = await call(XP_OWNER_ID, '/api/owner/role-policy');
    expect(record.catalog).to.deep.equal(ROLE_PERMISSION_CATALOG);
    expect(record.value.blockedPermissions).to.deep.equal(
      DEFAULT_BLOCKED_ROLE_PERMISSIONS,
    );
    const update = {
      version: 0,
      patch: {
        blockedPermissions: DEFAULT_BLOCKED_ROLE_PERMISSIONS.filter(
          (id) => id !== 'MentionEveryone',
        ),
      },
    };
    await call(USER, '/api/settings/rolepolicy', update, 403, 'PUT');
    await call(
      XP_OWNER_ID,
      '/api/settings/access',
      {
        version: 0,
        patch: { adminRoles: { [ADMIN_ROLE]: ['rolepolicy.manage'] } },
      },
      400,
      'PUT',
    );
    const saved = await call(
      XP_OWNER_ID,
      '/api/settings/rolepolicy',
      update,
      200,
      'PUT',
    );
    expect(saved.version).to.equal(1);
    expect(saved.value.blockedPermissions).not.to.include('MentionEveryone');
    await call(XP_OWNER_ID, '/api/settings/rolepolicy', update, 409, 'PUT');
    for (const blockedPermissions of [
      ['MentionEveryone', 'MentionEveryone'],
      ['UnknownPermission'],
      'MentionEveryone',
    ]) {
      await call(
        XP_OWNER_ID,
        '/api/settings/rolepolicy',
        { version: 1, patch: { blockedPermissions } },
        400,
        'PUT',
      );
    }
    expect(
      (await call(XP_OWNER_ID, '/api/settings')).sections.rolepolicy,
    ).to.deep.equal(saved);
    expect((await call(XP_OWNER_ID, '/api/me')).permissions).to.include(
      'rolepolicy.manage',
    );
    expect((await call(USER, '/api/me')).permissions).not.to.include(
      'rolepolicy.manage',
    );
  });

  it('rejects owner-policy access even when a stored access record has forged owner-only grants', async () => {
    members.get(USER).roleIds = [ADMIN_ROLE];
    store.database
      .prepare(
        'INSERT INTO xp_settings (guild_id, section, version, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        GUILD,
        'access',
        1,
        JSON.stringify({
          adminRoles: {
            [ADMIN_ROLE]: ['access.manage', 'rolepolicy.manage', 'shop.manage'],
          },
        }),
        now,
        XP_OWNER_ID,
      );
    await issue(USER);
    const permissions = (await call(USER, '/api/me')).permissions;
    expect(permissions).to.include('shop.manage');
    expect(permissions).not.to.include('access.manage');
    expect(permissions).not.to.include('rolepolicy.manage');
    await call(USER, '/api/owner/role-policy', null, 403);
    await call(USER, '/api/settings/rolepolicy', null, 403);
    await call(
      USER,
      '/api/settings/rolepolicy',
      {
        version: 0,
        patch: { blockedPermissions: [] },
      },
      403,
      'PUT',
    );
    expect(store.settings(GUILD, 'rolepolicy').version).to.equal(0);
  });

  it('uses current role ownership for API purchase completion and allows a new keyed purchase after role loss', async () => {
    await economy.execute('xp.adjust', XP_OWNER_ID, {
      userId: USER,
      amount: 1000,
      operation: 'add',
      reason: '상점 검증',
      key: 'shop-credit',
    });
    const { product } = await call(XP_OWNER_ID, '/api/products', {
      version: 0,
      key: randomUUID(),
      product: {
        title: '역할 상품',
        description: '검증',
        roleId: PRODUCT_ROLE,
        priceXp: 100,
        enabled: true,
        sortOrder: 0,
        categoryId: 'default',
      },
    });
    const first = {
      productId: product.id,
      version: product.version,
      key: randomUUID(),
    };
    const order = await call(USER, '/api/purchases', first);
    expect((await call(USER, '/api/shop')).items[0]).to.include({
      roleName: '서버 역할',
      owned: true,
      purchased: true,
    });
    members.get(USER).roleIds = [];
    expect((await call(USER, '/api/shop')).items[0]).to.include({
      owned: false,
      purchased: false,
    });
    expect((await call(USER, '/api/purchases', first)).order.id).to.equal(
      order.order.id,
    );
    expect(store.profile(GUILD, USER).xp).to.equal(900);
    const rebuy = { ...first, key: randomUUID() };
    const second = await call(USER, '/api/purchases', rebuy);
    expect(second.order.state).to.equal('completed');
    expect(second.order.id).not.to.equal(order.order.id);
    expect((await call(USER, '/api/purchases', rebuy)).order.id).to.equal(
      second.order.id,
    );
    expect(store.profile(GUILD, USER).xp).to.equal(800);
    expect(roleCalls).to.equal(2);
    await call(USER, '/api/purchases', { ...rebuy, key: randomUUID() }, 409);
    members.get(OTHER).roleIds = [PRODUCT_ROLE];
    expect((await call(OTHER, '/api/shop')).items[0]).to.include({
      purchased: true,
      owned: true,
    });
    expect(verifyXpLedger(store.database).valid).to.equal(true);
  });

  it('refreshes a completed purchase when a delayed member event invalidates an in-flight role lookup', async () => {
    await economy.execute('xp.adjust', XP_OWNER_ID, {
      userId: USER,
      amount: 1000,
      operation: 'add',
      reason: '구매 후 조회 검증',
      key: randomUUID(),
    });
    const { product } = await call(XP_OWNER_ID, '/api/products', {
      version: 0,
      key: randomUUID(),
      product: {
        title: '역할 상품',
        description: '검증',
        roleId: PRODUCT_ROLE,
        priceXp: 100,
        enabled: true,
        sortOrder: 0,
        categoryId: 'default',
      },
    });
    const purchase = {
      productId: product.id,
      version: product.version,
      key: randomUUID(),
    };
    const completed = await call(USER, '/api/purchases', purchase);
    expect(completed.order.state).to.equal('completed');
    expect(members.get(USER).roleIds).to.include(PRODUCT_ROLE);
    let release;
    let signalStarted;
    let roleReads = 0;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const guild = {
      available: true,
      roles: {
        async fetch() {
          roleReads += 1;
          const name = roleReads === 1 ? '이전 역할 이름' : '현재 역할 이름';
          if (roleReads === 1) {
            signalStarted();
            await pending;
          }
          return new Map([
            [
              PRODUCT_ROLE,
              {
                id: PRODUCT_ROLE,
                name,
                position: 1,
                managed: false,
                permissions: { bitfield: 0n, has: () => false },
              },
            ],
          ]);
        },
      },
      members: {
        async fetchMe() {
          return {
            permissions: { has: () => true },
            roles: { highest: { comparePositionTo: () => 1 } },
          };
        },
      },
    };
    const metadata = createXpDiscord(
      {
        isReady: () => true,
        guilds: { cache: new Map([[GUILD, guild]]) },
      },
      GUILD,
    );
    const freshRoles = economy.discord.roles.bind(economy.discord);
    economy.discord.roles = (options = {}) =>
      options.cached ? metadata.roles(options) : freshRoles();
    const refreshed = call(USER, '/api/shop');
    await started;
    metadata.invalidateReadCache();
    release();
    const shop = await refreshed;
    expect(shop.items[0]).to.include({
      roleName: '현재 역할 이름',
      owned: true,
      purchased: true,
      pending: false,
    });
    expect(roleReads).to.equal(2);
    metadata.invalidateReadCache();
    const roleFetch = guild.roles.fetch;
    guild.roles.fetch = async () => {
      metadata.invalidateReadCache(USER);
      metadata.invalidateReadCache('666666666666666666');
      return roleFetch();
    };
    const activeShop = await call(USER, '/api/shop');
    expect(activeShop.items[0]).to.include({
      roleName: '현재 역할 이름',
      owned: true,
      purchased: true,
      pending: false,
    });
    expect(roleReads).to.equal(3);
    expect((await call(USER, '/api/purchases', purchase)).order.id).to.equal(
      completed.order.id,
    );
    expect(store.profile(GUILD, USER).xp).to.equal(900);
    expect(roleCalls).to.equal(1);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_orders').get().n,
    ).to.equal(1);
    expect(verifyXpLedger(store.database).valid).to.equal(true);
  });

  async function call(
    userId,
    path,
    body,
    expected = 200,
    method = body ? 'POST' : 'GET',
  ) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        Origin: new URL(config.dashboardUrl).origin,
        Authorization: `Bearer ${tokens.get(userId)}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).to.equal(expected);
    return result;
  }

  it('paginates complete role selections without exceeding the 50-item response limit', async () => {
    const roles = Array.from({ length: 75 }, (_, index) => ({
      id: String(600000000000000000n + BigInt(index)),
      name: '서버 역할',
    }));
    api.api.discord.roles = async () => roles.toReversed();
    const insert = store.database.prepare(
      'INSERT INTO xp_products (guild_id, version, title, description, role_id, price_xp, enabled, sort_order, updated_at) VALUES (?, 1, ?, ?, ?, 100, ?, 0, ?)',
    );
    insert.run(GUILD, '활성 상품', '', roles[0].id, 1, now);
    insert.run(GUILD, '비활성 상품', '', roles[60].id, 0, now);
    insert.run('777777777777777777', '다른 서버 상품', '', roles[1].id, 1, now);
    const first = await call(XP_OWNER_ID, '/api/roles');
    expect(first.items).to.have.length(50);
    expect(first.nextCursor).to.equal(roles[49].id);
    expect(first.items[0].productRegistered).to.equal(true);
    expect(first.items[1].productRegistered).to.equal(false);
    const second = await call(
      XP_OWNER_ID,
      `/api/roles?after=${first.nextCursor}`,
    );
    expect(second.items).to.have.length(25);
    expect(second.items[0].id).to.equal(roles[50].id);
    expect(second.nextCursor).to.equal(null);
    expect(
      second.items.find((role) => role.id === roles[60].id).productRegistered,
    ).to.equal(true);
    await call(USER, '/api/roles', undefined, 403);
    await call(XP_OWNER_ID, '/api/roles?after=invalid', undefined, 400);
  });

  it('persists authenticated immediate ordering, preserves shop order and rejects stale or unauthorized requests', async () => {
    const created = [];
    for (const roleId of [PRODUCT_ROLE, ADMIN_ROLE]) {
      const saved = await call(XP_OWNER_ID, '/api/products', {
        version: 0,
        product: {
          title: '역할 상품',
          description: '',
          roleId,
          priceXp: 100,
          enabled: true,
          sortOrder: 0,
          categoryId: 'default',
        },
        key: `create-${roleId}`,
      });
      created.push(saved.product);
    }
    const body = {
      items: created.toReversed().map(({ id, version }) => ({ id, version })),
      key: 'reorder-api',
    };
    await call(USER, '/api/products/reorder', body, 403);
    await call(
      XP_OWNER_ID,
      '/api/products/reorder',
      { items: body.items },
      400,
    );
    await call(
      XP_OWNER_ID,
      '/api/products/reorder',
      { ...body, actorId: XP_OWNER_ID },
      400,
    );
    await call(
      XP_OWNER_ID,
      '/api/products/reorder',
      { ...body, items: [body.items[0], body.items[0]] },
      400,
    );
    const result = await call(XP_OWNER_ID, '/api/products/reorder', body);
    expect(result.items.map((item) => item.id)).to.deep.equal(
      body.items.map((item) => item.id),
    );
    expect(
      (await call(USER, '/api/shop')).items.map((item) => item.id),
    ).to.deep.equal(body.items.map((item) => item.id));
    expect(
      await call(XP_OWNER_ID, '/api/products/reorder', body),
    ).to.deep.equal(result);
    const stale = await call(
      XP_OWNER_ID,
      '/api/products/reorder',
      { ...body, key: 'stale-order' },
      409,
    );
    expect(stale.error.code).to.equal('PRODUCT_CONFLICT');
    expect(store.profile(GUILD, USER).xp).to.equal(0);
    expect(roleCalls).to.equal(0);
  });

  it('rejects API product registration for roles already used by disabled products', async () => {
    const product = {
      title: '역할 상품',
      description: '',
      roleId: PRODUCT_ROLE,
      priceXp: 100,
      enabled: false,
      sortOrder: 0,
      categoryId: 'default',
    };
    const saved = await call(XP_OWNER_ID, '/api/products', {
      version: 0,
      product,
      key: 'first-product',
    });
    for (const enabled of [true, false]) {
      const result = await call(
        XP_OWNER_ID,
        '/api/products',
        {
          version: 0,
          product: { ...product, enabled },
          key: `duplicate-${enabled}`,
        },
        400,
      );
      expect(result.error.code).to.equal('DUPLICATE_ROLE');
    }
    const roles = await call(XP_OWNER_ID, '/api/roles');
    expect(
      roles.items.find((role) => role.id === PRODUCT_ROLE).productRegistered,
    ).to.equal(true);
    const edited = await call(
      XP_OWNER_ID,
      `/api/products/${saved.product.id}`,
      {
        version: 1,
        product: { ...product, title: '수정한 상품' },
        key: 'edit-product',
      },
      200,
      'PUT',
    );
    expect(edited.product.title).to.equal('수정한 상품');
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_products').get().n,
    ).to.equal(1);
  });

  it('identifies the exact blocked role while allowing Discord-admin and ordinary raffle roles', async () => {
    const normalRole = '789012345678901234';
    api.api.discord.roles = async () => [
      { id: PRODUCT_ROLE, name: '상품 역할', manageable: true },
      {
        id: ADMIN_ROLE,
        name: '서버 관리자',
        dangerous: true,
        managed: true,
        manageable: false,
      },
      { id: normalRole, name: '일반 역할', manageable: true },
    ];
    await economy.execute('products.save', XP_OWNER_ID, {
      version: 0,
      product: {
        title: '역할',
        description: '',
        roleId: PRODUCT_ROLE,
        priceXp: 1,
        enabled: true,
        sortOrder: 0,
        categoryId: 'default',
      },
    });
    const blocked = await call(
      XP_OWNER_ID,
      '/api/settings/raffle',
      { version: 0, patch: { adminRoleIds: [ADMIN_ROLE, PRODUCT_ROLE] } },
      400,
      'PUT',
    );
    expect(blocked.error.code).to.equal('ADMIN_ROLE_PRODUCT');
    expect(blocked.error.message).to.include('상품 역할:');
    expect(blocked.error.message).to.include('상점 상품');
    expect(store.settings(GUILD, 'raffle').version).to.equal(0);
    const missing = await call(
      XP_OWNER_ID,
      '/api/settings/raffle',
      { version: 0, patch: { adminRoleIds: [OTHER] } },
      400,
      'PUT',
    );
    expect(missing.error.code).to.equal('ADMIN_ROLE_MISSING');
    expect(missing.error.message).to.include(`${OTHER}:`);
    const admin = await call(
      XP_OWNER_ID,
      '/api/settings/raffle',
      { version: 0, patch: { adminRoleIds: [ADMIN_ROLE] } },
      200,
      'PUT',
    );
    expect(admin.value.adminRoleIds).to.deep.equal([ADMIN_ROLE]);
    const ordinary = await call(
      XP_OWNER_ID,
      '/api/settings/raffle',
      { version: 1, patch: { adminRoleIds: [normalRole] } },
      200,
      'PUT',
    );
    expect(ordinary.value.adminRoleIds).to.deep.equal([normalRole]);
  });

  it('runs gifts, purchases, PVE games and nickname jobs against one ledger while rejecting solo PVP requests', async () => {
    const initialNickname = await call(XP_OWNER_ID, '/api/settings/nickname');
    expect(initialNickname.value.enabled).to.equal(false);
    await call(
      XP_OWNER_ID,
      '/api/settings/nickname',
      {
        version: initialNickname.version,
        patch: { enabled: true },
      },
      200,
      'PUT',
    );
    await call(XP_OWNER_ID, '/api/xp/adjust', {
      userId: USER,
      amount: 1000,
      operation: 'add',
      reason: '초기 지급',
      key: randomUUID(),
    });
    const gift = await call(USER, '/api/gifts', {
      userId: OTHER,
      amount: 101,
      key: randomUUID(),
    });
    expect(gift).to.include({ feeXp: 15, receivedXp: 86 });
    expect((await call(OTHER, '/api/me')).profile.xp).to.equal(86);

    const product = {
      title: '역할 상품',
      description: '영구 역할 설명',
      roleId: PRODUCT_ROLE,
      priceXp: 100,
      enabled: true,
      sortOrder: 0,
      categoryId: 'default',
    };
    const created = (
      await call(XP_OWNER_ID, '/api/products', {
        version: 0,
        product,
        key: randomUUID(),
      })
    ).product;
    const updated = (
      await call(
        XP_OWNER_ID,
        `/api/products/${created.id}`,
        {
          version: created.version,
          product: { ...product, title: '새 상품 이름' },
          key: randomUUID(),
        },
        200,
        'PUT',
      )
    ).product;
    await call(
      USER,
      '/api/purchases',
      {
        productId: created.id,
        version: created.version,
        key: randomUUID(),
      },
      409,
    );
    expect(store.member(GUILD, USER).xp_milli).to.equal(899000);
    const purchase = {
      productId: updated.id,
      version: updated.version,
      key: randomUUID(),
    };
    const bought = await call(USER, '/api/purchases', purchase);
    expect(bought.order.state).to.equal('completed');
    expect(bought.profile.xp).to.equal(799);
    expect((await call(USER, '/api/purchases', purchase)).order.id).to.equal(
      bought.order.id,
    );
    expect(roleCalls).to.equal(1);
    const shop = await call(USER, '/api/shop');
    expect(shop.items[0]).to.include({
      purchased: true,
      owned: true,
      roleLocked: true,
    });
    await call(
      XP_OWNER_ID,
      `/api/products/${created.id}`,
      {
        version: updated.version,
        product: { ...product, roleId: ADMIN_ROLE },
        key: randomUUID(),
      },
      409,
      'PUT',
    );

    const gameSettings = await call(XP_OWNER_ID, '/api/settings/games');
    const configuredGames = await call(
      XP_OWNER_ID,
      '/api/settings/games',
      {
        version: gameSettings.version,
        patch: {
          oddEven: { feePercent: 12.34, waitSeconds: 45 },
          dice: { feePercent: 7.25, drawFeePercent: 2.5, decisionSeconds: 60 },
        },
      },
      200,
      'PUT',
    );
    expect(configuredGames.value.oddEven).to.include({
      mode: 'pvp',
      feePercent: 12.34,
      waitSeconds: 45,
    });
    expect(configuredGames.value.dice).to.include({
      mode: 'pvp',
      feePercent: 7.25,
      drawFeePercent: 2.5,
      decisionSeconds: 60,
    });
    expect(store.settings(GUILD, 'games').value).to.deep.equal(
      configuredGames.value,
    );
    expect(configuredGames.value.dice).not.to.have.property('outcomes');
    expect(configuredGames.value.dice).not.to.have.property('targetRtp');
    for (const [game, choice] of [
      ['slots', undefined],
      ['wheel', undefined],
    ]) {
      const request = {
        amount: 10,
        ...(choice ? { choice } : {}),
        key: randomUUID(),
      };
      const result = await call(USER, `/api/games/${game}`, request);
      expect(result.rtp).to.equal(94);
      expect(Number.isInteger(result.payoutXp)).to.equal(true);
      expect(Number.isInteger(result.netXp)).to.equal(true);
      if (game === 'slots') {
        expect(result.reels).to.deep.equal(['cherry', 'cherry', 'cherry']);
        expect(result.payoutXp).to.equal(16);
      }
    }
    for (const game of ['oddEven', 'dice']) {
      const result = await call(
        USER,
        `/api/games/${game}`,
        { amount: 10, key: randomUUID() },
        400,
      );
      expect(result.error.code).to.equal('PVP_DISCORD_ONLY');
    }
    expect(store.member(GUILD, USER).xp_milli).to.equal(795000);
    await call(
      XP_OWNER_ID,
      '/api/raffles/preview',
      {
        winners: 2,
        amount: 100,
      },
      404,
    );
    await call(
      XP_OWNER_ID,
      '/api/raffles',
      {
        previewId: 'retired',
        key: randomUUID(),
      },
      404,
    );
    for (let index = 0; index < 6; index += 1) await economy.tick();
    expect(members.get(USER).nickname).to.equal('[lv.4] 서버 회원');
    const nickname = await call(XP_OWNER_ID, '/api/settings/nickname');
    await call(
      XP_OWNER_ID,
      '/api/settings/nickname',
      {
        version: nickname.version,
        patch: { enabled: false },
      },
      200,
      'PUT',
    );
    const scheduled = await call(XP_OWNER_ID, '/api/jobs/sync', {});
    expect(scheduled).to.deep.equal({
      queued: 2,
      nextCursor: null,
      scheduled: false,
    });
    for (let index = 0; index < 8; index += 1) await economy.tick();
    expect(members.get(USER).nickname).to.equal(null);
    expect(verifyXpLedger(store.database).valid).to.equal(true);
  });

  it('does not expose dashboard raffle execution even to the owner', async () => {
    const original = economy.assertGeneration.bind(economy);
    economy.assertGeneration = (entry, expected) => {
      if (entry.userId === OTHER) throw new Error('persistence unavailable');
      return original(entry, expected);
    };
    const result = await call(
      XP_OWNER_ID,
      '/api/raffles/preview',
      { winners: 1, amount: 10 },
      404,
    );
    expect(result.error.code).to.equal('NOT_FOUND');
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_raffles').get().n,
    ).to.equal(0);
    expect(verifyXpLedger(store.database).valid).to.equal(true);
  });

  it('enforces delegated page permissions, validates role conflicts and observes live role revocation', async () => {
    const changed = await call(
      XP_OWNER_ID,
      '/api/settings/access',
      {
        version: 0,
        patch: {
          adminRoles: { [ADMIN_ROLE]: ['attendance.manage', 'orders.manage'] },
        },
      },
      200,
      'PUT',
    );
    expect(changed.version).to.equal(1);
    members.get(USER).roleIds.push(ADMIN_ROLE);
    await issue(USER);
    await issue(XP_OWNER_ID);
    const current = await call(USER, '/api/me');
    expect(current.permissions)
      .to.include('orders.manage')
      .and.not.include('shop.manage');
    await call(USER, '/api/orders?manage=true');
    await call(USER, '/api/shop?manage=true', null, 403);
    await call(
      USER,
      '/api/settings/attendance',
      { version: 0, patch: { rewardXp: 750 } },
      200,
      'PUT',
    );
    await call(
      USER,
      '/api/xp/adjust',
      {
        userId: OTHER,
        amount: 100,
        operation: 'add',
        reason: '금지된 지급',
        key: randomUUID(),
      },
      403,
    );
    const unsafe = await call(
      XP_OWNER_ID,
      '/api/products',
      {
        version: 0,
        key: randomUUID(),
        product: {
          title: '관리자 역할',
          description: '판매 금지',
          roleId: ADMIN_ROLE,
          priceXp: 100,
          enabled: true,
          sortOrder: 0,
          categoryId: 'default',
        },
      },
      400,
    );
    expect(unsafe.error.code).to.equal('UNSAFE_ROLE');
    members.get(USER).roleIds = [];
    await call(USER, '/api/settings/attendance', null, 403);
    await call(USER, '/api/orders?manage=true', null, 403);
    const audit = await call(XP_OWNER_ID, '/api/audit?limit=1');
    expect(audit.items).to.have.length(1);
    expect(audit.items[0].details).to.be.an('object');
  });
});
