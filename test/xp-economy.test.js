import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import {
  ButtonStyle,
  Client,
  Collection,
  EmbedBuilder,
  Message,
  MessageFlags,
  MessageFlagsBitField,
  PermissionFlagsBits,
  PermissionsBitField,
} from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { XpEconomy } from '../src/xp-economy.js';
import {
  XP_OWNER_ID,
  canManage,
  defaultXpSettings,
} from '../src/xp-settings.js';
import {
  basicOutcomes,
  defaultGameSettings,
  drawGame,
  gameRtp,
  GAME_EXECUTION_TIMEOUT_MS,
} from '../src/xp-games.js';
import {
  economyReply,
  isEconomyCommand,
  shopReply,
} from '../src/xp-economy-ui.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { profileGiftsReply } from '../src/xp-profile.js';
import { handleXpInteraction } from '../src/xp-bot.js';
import { readXpDashboardUrl } from '../src/xp-api-config.js';
import { DEFAULT_BLOCKED_ROLE_PERMISSIONS } from '../src/xp-role-policy.js';
import { XpError } from '../src/xp-errors.js';
import { gameReply, slotOddsReply } from '../src/xp-game-ui.js';
import { slotOddsImage } from '../src/xp-slot-image.js';

const guildId = '111111111111111111';
const maximumMilli = Math.floor(Number.MAX_SAFE_INTEGER / 1000) * 1000;
const alice = '222222222222222222';
const bob = '333333333333333333';
const roleId = '444444444444444444';
const adminRoleId = '555555555555555555';
const owner = XP_OWNER_ID;
const human = (userId, patch = {}) => ({
  userId,
  roleIds: [],
  bot: false,
  joinedAt: 1,
  displayName: `name-${userId}`,
  nickname: null,
  manageable: true,
  ...patch,
});

async function rejects(promise, code) {
  let caught;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught?.message).to.equal(code);
}

describe('XP economy transactions and durable recovery', () => {
  let store, economy, members, roles, discord, now, roleCalls, nicknameCalls;
  beforeEach(() => {
    store = new XpStore(':memory:');
    store.levelJobDelayMs = 0;
    now = 100000;
    members = new Map([owner, alice, bob].map((id) => [id, human(id)]));
    roles = [
      {
        id: roleId,
        name: '상품 역할',
        position: 1,
        managed: false,
        dangerous: false,
        manageable: true,
      },
      {
        id: adminRoleId,
        name: '관리 역할',
        position: 2,
        managed: false,
        dangerous: false,
        manageable: true,
      },
    ];
    roleCalls = [];
    nicknameCalls = [];
    discord = {
      async member(id) {
        return members.has(id) ? structuredClone(members.get(id)) : null;
      },
      async roles() {
        return structuredClone(roles);
      },
      async members(role) {
        return [...members.values()]
          .filter((item) => !role || item.roleIds.includes(role))
          .map((item) => structuredClone(item));
      },
      async addRole(id, role) {
        roleCalls.push([id, role]);
        members.get(id).roleIds.push(role);
      },
      async setNickname(id, name) {
        nicknameCalls.push([id, name]);
        members.get(id).nickname = name;
      },
    };
    for (const id of members.keys()) store.activate(guildId, id, now, 1);
    economy = new XpEconomy(store, {
      guildId,
      discord,
      clock: () => now,
      rng: () => 0,
    });
  });
  afterEach(async () => {
    await economy.close();
    store.close();
  });
  const credit = (id, amount = 10000, key = randomUUID()) =>
    economy.execute('xp.adjust', owner, {
      userId: id,
      amount,
      operation: 'add',
      reason: '시험 지급',
      key,
    });
  const product = (patch = {}, extra = {}) =>
    economy.execute('products.save', owner, {
      version: 0,
      product: {
        title: '역할 상품',
        description: '상품 설명',
        roleId,
        priceXp: 100,
        enabled: true,
        sortOrder: 0,
        categoryId: 'default',
        ...patch,
      },
      ...extra,
    });
  const enableNicknames = () =>
    economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 0,
      patch: { enabled: true },
    });

  const seedOrdering = (sortOrders = [-5, -5, 40]) => {
    const insert = store.database.prepare(
      'INSERT INTO xp_products (guild_id, version, title, description, role_id, price_xp, enabled, sort_order, role_locked, updated_at) VALUES (?, 1, ?, ?, ?, 100, 0, ?, 1, ?)',
    );
    sortOrders.forEach((sort, index) =>
      insert.run(guildId, `상품 ${index}`, '설명', roleId, sort, now),
    );
    return store.database
      .prepare(
        'SELECT * FROM xp_products WHERE guild_id = ? ORDER BY sort_order, id',
      )
      .all(guildId);
  };
  const orderingSnapshot = (rows) =>
    rows.map((row) => ({ id: String(row.id), version: row.version }));

  const seedBotMenu = (count) => {
    const insert = store.database.prepare(
      'INSERT INTO xp_products (guild_id, version, title, description, role_id, price_xp, enabled, sort_order, updated_at) VALUES (?, 1, ?, ?, ?, 100, 1, ?, ?)',
    );
    for (let index = 0; index < count; index += 1) {
      const id = String(730000000000000000n + BigInt(index));
      roles.push({
        id,
        name: `역할 ${index}`,
        position: count + 10 - index,
        managed: false,
        dangerous: false,
        manageable: true,
      });
      insert.run(guildId, `상품 ${index}`, '설명', id, count - index, now);
    }
    return store.database
      .prepare('SELECT * FROM xp_products WHERE guild_id = ? ORDER BY id')
      .all(guildId);
  };

  const policy = (blockedPermissions) =>
    store.updateSettings(
      guildId,
      'rolepolicy',
      { blockedPermissions },
      store.settings(guildId, 'rolepolicy').version,
      { userId: owner, roleIds: [] },
      now,
    );

  it('migrates schema 29 without changing any existing product, purchase or other table values', async () => {
    const saved = await product();
    await credit(alice);
    await economy.execute('purchase', alice, {
      productId: saved.product.id,
      version: saved.product.version,
      key: randomUUID(),
    });
    const db = store.database;
    db.exec(
      'ALTER TABLE xp_products DROP COLUMN removed_at; PRAGMA user_version=29;',
    );
    const snapshots = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all()
      .map(({ name }) => ({
        name,
        columns: db
          .prepare(`PRAGMA table_info("${name}")`)
          .all()
          .map(({ name: column }) => `"${column}"`),
        rows: db.prepare(`SELECT * FROM "${name}"`).all(),
      }));
    migrateXpDatabase(db);
    expect(db.prepare('PRAGMA user_version').get().user_version).to.equal(32);
    for (const { name, columns, rows } of snapshots)
      expect(
        db.prepare(`SELECT ${columns.join(',')} FROM "${name}"`).all(),
        name,
      ).to.deep.equal(rows);
    expect(
      db.prepare('SELECT removed_at FROM xp_products').get().removed_at,
    ).to.equal(null);
    migrateXpDatabase(db);
  });

  it('removes products idempotently while retaining purchase history, granted roles and reserved role identities', async () => {
    const saved = await product();
    await credit(alice);
    await economy.execute('purchase', alice, {
      productId: saved.product.id,
      version: saved.product.version,
      key: randomUUID(),
    });
    const tables = ['xp_orders', 'xp_entitlements', 'xp_ledger', 'xp_members'];
    const before = tables.map((table) =>
      store.database.prepare(`SELECT * FROM ${table}`).all(),
    );
    const input = {
      id: saved.product.id,
      version: saved.product.version,
      key: randomUUID(),
    };
    const removed = await economy.execute('products.remove', owner, input);
    expect(
      await economy.execute('products.remove', owner, input),
    ).to.deep.equal(removed);
    for (const [index, table] of tables.entries())
      expect(
        store.database.prepare(`SELECT * FROM ${table}`).all(),
        table,
      ).to.deep.equal(before[index]);
    expect(members.get(alice).roleIds).to.include(roleId);
    expect(
      (await economy.execute('shop.list', owner, { manage: true })).items,
    ).to.deep.equal([]);
    expect((await economy.execute('shop.list', bob)).items).to.deep.equal([]);
    expect((await economy.execute('shop.menu', bob)).items).to.deep.equal([]);
    expect(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_audit WHERE action='product.remove'",
        )
        .get().n,
    ).to.equal(1);
    await rejects(
      economy.execute('purchase', bob, {
        productId: saved.product.id,
        version: saved.product.version,
        key: randomUUID(),
      }),
      'PRODUCT_UNAVAILABLE',
    );
    await rejects(
      product({}, { id: saved.product.id, version: removed.version }),
      'PRODUCT_CONFLICT',
    );
    await rejects(product(), 'DUPLICATE_ROLE');
    await rejects(
      economy.execute('products.reorder', owner, {
        items: [{ id: saved.product.id, version: removed.version }],
        key: randomUUID(),
      }),
      'PRODUCT_CONFLICT',
    );
    const remaining = await product({ roleId: adminRoleId });
    const reordered = await economy.execute('products.reorder', owner, {
      items: [{ id: remaining.product.id, version: remaining.product.version }],
      key: randomUUID(),
    });
    expect(reordered.items.map(({ id }) => id)).to.deep.equal([
      remaining.product.id,
    ]);
  });

  it('checks product removal permissions and versions and still fulfills previously charged pending purchases', async () => {
    const saved = await product();
    const input = {
      id: saved.product.id,
      version: saved.product.version,
      key: randomUUID(),
    };
    await rejects(
      economy.execute('products.remove', alice, input),
      'FORBIDDEN',
    );
    await rejects(
      economy.execute('products.remove', owner, {
        ...input,
        version: input.version + 1,
      }),
      'PRODUCT_CONFLICT',
    );
    await credit(alice);
    const processing = sinon.stub(economy, 'processOrder').resolves();
    const purchase = await economy.execute('purchase', alice, {
      productId: saved.product.id,
      version: saved.product.version,
      key: randomUUID(),
    });
    processing.restore();
    const pending = store.database.prepare('SELECT * FROM xp_orders').get();
    expect(pending.state).to.equal('pending');
    await economy.execute('products.remove', owner, input);
    expect(
      store.database.prepare('SELECT * FROM xp_orders').get(),
    ).to.deep.equal(pending);
    await economy.processOrder(purchase.order.id);
    expect(economy.order(purchase.order.id).state).to.equal('completed');
    expect(members.get(alice).roleIds).to.include(roleId);
  });

  it('allows owner-unblocked mention roles and reblocks registration, purchases and both shop interfaces without spending XP', async () => {
    roles[0].permissionBits = String(PermissionFlagsBits.MentionEveryone);
    await rejects(product(), 'UNSAFE_ROLE');
    policy(
      DEFAULT_BLOCKED_ROLE_PERMISSIONS.filter((id) => id !== 'MentionEveryone'),
    );
    const saved = await product();
    await credit(alice, 1000);
    expect(
      (await economy.execute('shop.list', alice)).items[0].roleUnavailable,
    ).to.equal(false);
    policy([...DEFAULT_BLOCKED_ROLE_PERMISSIONS]);
    expect(
      (await economy.execute('shop.list', alice)).items[0].roleUnavailable,
    ).to.equal(true);
    const menu = await shopReply(economy, alice, {
      productId: saved.product.id,
    });
    expect(
      menu.components
        .flatMap((row) => row.components)
        .find((item) => item.label === XP_KO.buyButton).disabled,
    ).to.equal(true);
    expect(menu.embeds[0].description).to.include(
      `**${XP_KO.statusLabel}:** ${XP_KO.shopRoleUnavailable}`,
    );
    await rejects(
      product({}, { id: saved.product.id, version: saved.product.version }),
      'UNSAFE_ROLE',
    );
    await rejects(
      economy.execute('purchase', alice, {
        productId: saved.product.id,
        version: saved.product.version,
        key: 'blocked-role-policy',
      }),
      'UNSAFE_ROLE',
    );
    expect(store.profile(guildId, alice).xp).to.equal(1000);
    expect(
      store.database.prepare('SELECT COUNT(*) AS count FROM xp_orders').get()
        .count,
    ).to.equal(0);
    policy(
      DEFAULT_BLOCKED_ROLE_PERMISSIONS.filter((id) => id !== 'MentionEveryone'),
    );
    const result = await economy.execute('purchase', alice, {
      productId: saved.product.id,
      version: saved.product.version,
      key: 'allowed-role-policy',
    });
    expect(result.order.state).to.equal('completed');
    expect(store.profile(guildId, alice).xp).to.equal(900);
    policy([...DEFAULT_BLOCKED_ROLE_PERMISSIONS]);
    expect(members.get(alice).roleIds).to.include(roleId);
  });

  it('checks the current policy inside purchase transactions after asynchronous role reads', async () => {
    roles[0].permissionBits = String(PermissionFlagsBits.MentionEveryone);
    policy([]);
    const saved = await product();
    await credit(alice, 1000);
    discord.roles = async () => {
      const snapshot = structuredClone(roles);
      policy(['MentionEveryone']);
      return snapshot;
    };
    await rejects(
      economy.execute('purchase', alice, {
        productId: saved.product.id,
        version: saved.product.version,
        key: 'policy-race',
      }),
      'UNSAFE_ROLE',
    );
    expect(store.profile(guildId, alice).xp).to.equal(1000);
    expect(roleCalls).to.deep.equal([]);
  });

  it('returns XP for newly blocked queued roles and for a final dispatch policy rejection without retrying unsafe delivery', async () => {
    roles[0].permissionBits = String(PermissionFlagsBits.MentionEveryone);
    policy([]);
    const saved = await product();
    await credit(alice, 1000);
    economy.nicknameRunning = true;
    const queued = await economy.execute('purchase', alice, {
      productId: saved.product.id,
      version: saved.product.version,
      key: 'queued-policy',
    });
    expect(queued.order.state).to.equal('pending');
    expect(store.profile(guildId, alice).xp).to.equal(900);
    economy.nicknameRunning = false;
    policy(['MentionEveryone']);
    await economy.processOrder(queued.order.id);
    expect(economy.order(queued.order.id).state).to.equal('refunded');
    expect(store.profile(guildId, alice).xp).to.equal(1000);
    expect(roleCalls).to.deep.equal([]);
    policy([]);
    discord.addRole = async () => {
      policy(['MentionEveryone']);
      throw new XpError('UNSAFE_ROLE');
    };
    const rejected = await economy.execute('purchase', alice, {
      productId: saved.product.id,
      version: saved.product.version,
      key: 'dispatch-policy',
    });
    expect(rejected.order.state).to.equal('refunded');
    expect(rejected.order.errorCode).to.equal('UNSAFE_ROLE');
    expect(store.profile(guildId, alice).xp).to.equal(1000);
  });

  it('persists shop copy and categories with permission, version and stable category identity checks', async () => {
    const categories = [
      { id: 'default', name: '첫 카테고리' },
      { id: 'special', name: '특별한 역할' },
    ];
    const input = {
      section: 'shop',
      version: 0,
      patch: { intro: '새로운 안내\n경험치 상점', categories },
    };
    await rejects(
      economy.execute('settings.update', alice, input),
      'FORBIDDEN',
    );
    const saved = await economy.execute('settings.update', owner, input);
    expect(saved.value).to.include({ intro: input.patch.intro, enabled: true });
    const page = await economy.execute('shop.list', alice);
    expect(page.intro).to.equal(input.patch.intro);
    expect(page.categories).to.deep.equal(categories);
    await rejects(
      economy.execute('settings.update', owner, input),
      'SETTINGS_CONFLICT',
    );
    for (const patch of [
      { intro: 0 },
      { intro: '가'.repeat(4097) },
      { categories: [] },
      { categories: [categories[0], categories[0]] },
      {
        categories: [categories[0], { ...categories[1], name: '첫 카테고리 ' }],
      },
      { categories: [categories[0], { ...categories[1], name: '' }] },
      { categories: [categories[0], { ...categories[1], id: 'invalid.id' }] },
    ]) {
      await rejects(
        economy.execute('settings.update', owner, {
          section: 'shop',
          version: 1,
          patch,
        }),
        'INVALID_SETTINGS',
      );
    }
    expect(store.settings(guildId, 'shop')).to.deep.equal(saved);
    await economy.execute('settings.update', owner, {
      section: 'shop',
      version: 1,
      patch: {
        categories: categories.map((item) => ({
          ...item,
          name: `${item.name} 편집`,
        })),
      },
    });
    expect(
      (await economy.execute('shop.list', alice)).categories[0].name,
    ).to.equal('첫 카테고리 편집');
  });

  it('deletes only empty guild categories, preserves products and rejects stale or last-category removals', async () => {
    const categories = [
      { id: 'default', name: '기본' },
      { id: 'special', name: '빈 카테고리' },
    ];
    const update = (version, next) =>
      economy.execute('settings.update', owner, {
        section: 'shop',
        version,
        patch: { categories: next },
      });
    await update(0, categories);
    const saved = await product({ enabled: false });
    const before = store.database.prepare('SELECT * FROM xp_products').all();
    await rejects(update(1, [categories[1]]), 'CATEGORY_NOT_EMPTY');
    expect(store.settings(guildId, 'shop').version).to.equal(1);
    expect(
      store.database.prepare('SELECT * FROM xp_products').all(),
    ).to.deep.equal(before);
    const removed = await update(1, [categories[0]]);
    expect(removed.value.categories).to.deep.equal([categories[0]]);
    expect(
      (await economy.execute('shop.list', owner, { manage: true })).items[0].id,
    ).to.equal(saved.product.id);
    expect(
      store.database.prepare('SELECT * FROM xp_products').all(),
    ).to.deep.equal(before);
    await rejects(update(1, categories), 'SETTINGS_CONFLICT');
    await rejects(update(2, []), 'INVALID_SETTINGS');
    await rejects(product({ categoryId: 'special' }), 'INVALID_CATEGORY');
    expect(store.profile(guildId, owner).xp).to.equal(0);
    expect(roleCalls).to.deep.equal([]);
  });

  it('ignores removed products and other guild products when checking an empty category without rewriting their history', async () => {
    const categories = [
      { id: 'default', name: '기본' },
      { id: 'special', name: '삭제 대상' },
    ];
    await economy.execute('settings.update', owner, {
      section: 'shop',
      version: 0,
      patch: { categories },
    });
    const saved = await product({ categoryId: 'special' });
    await economy.execute('products.remove', owner, {
      id: saved.product.id,
      version: saved.product.version,
      key: 'remove-before-category',
    });
    store.database
      .prepare(
        "INSERT INTO xp_products (guild_id,version,title,description,role_id,price_xp,enabled,sort_order,category_id,updated_at) VALUES ('999999999999999999',1,'other','',?,100,0,0,'special',?)",
      )
      .run(roleId, now);
    const before = store.database
      .prepare('SELECT * FROM xp_products ORDER BY id')
      .all();
    await economy.execute('settings.update', owner, {
      section: 'shop',
      version: 1,
      patch: { categories: [categories[0]] },
    });
    expect(
      store.database.prepare('SELECT * FROM xp_products ORDER BY id').all(),
    ).to.deep.equal(before);
  });

  it('requires a saved guild category for every new or edited product and preserves its role reservation', async () => {
    await rejects(product({ categoryId: undefined }), 'INVALID_PRODUCT');
    await rejects(product({ categoryId: '' }), 'INVALID_PRODUCT');
    await rejects(product({ categoryId: 'missing' }), 'INVALID_CATEGORY');
    await economy.execute('settings.update', owner, {
      section: 'shop',
      version: 0,
      patch: {
        categories: [
          ...defaultXpSettings('shop').categories,
          { id: 'special', name: '특별한 역할' },
        ],
      },
    });
    const saved = await product({ categoryId: 'special' });
    expect(saved.product.categoryId).to.equal('special');
    const page = await economy.execute('shop.list', alice, {
      categoryId: 'special',
    });
    expect(page.items[0]).to.include({
      categoryId: 'special',
      categoryName: '특별한 역할',
    });
    expect(
      (await economy.execute('shop.list', alice, { categoryId: 'default' }))
        .items,
    ).to.deep.equal([]);
    await rejects(
      economy.execute('shop.list', alice, { categoryId: 'missing' }),
      'INVALID_CATEGORY',
    );
    await rejects(product({ categoryId: 'default' }), 'DUPLICATE_ROLE');
    const edited = await product(
      { categoryId: 'default' },
      { id: saved.product.id, version: saved.product.version },
    );
    expect(edited.product.categoryId).to.equal('default');
    expect(
      (await economy.execute('shop.list', alice)).items[0].categoryName,
    ).to.equal(defaultXpSettings('shop').categories[0].name);
  });

  it('atomically moves products between categories with ordering and rolls back invalid moves before any changes', async () => {
    const rows = seedOrdering();
    await economy.execute('settings.update', owner, {
      section: 'shop',
      version: 0,
      patch: {
        categories: [
          ...defaultXpSettings('shop').categories,
          { id: 'special', name: '특별한 역할' },
        ],
      },
    });
    const items = orderingSnapshot(rows).map((item, index) => ({
      ...item,
      categoryId: index ? 'default' : 'special',
    }));
    const invalid = items.map((item, index) =>
      index === 2 ? { ...item, categoryId: 'missing' } : item,
    );
    await rejects(
      economy.execute('products.reorder', owner, {
        items: invalid,
        key: 'invalid-category',
      }),
      'INVALID_CATEGORY',
    );
    expect(
      store.database
        .prepare('SELECT * FROM xp_products ORDER BY sort_order,id')
        .all(),
    ).to.deep.equal(rows);
    const input = { items, key: 'move-category' };
    const result = await economy.execute('products.reorder', owner, input);
    expect(result.items.map((item) => item.sortOrder)).to.deep.equal([0, 0, 1]);
    expect(result.items[0]).to.include({
      categoryId: 'special',
      version: 2,
      sortOrder: 0,
    });
    expect(
      await economy.execute('products.reorder', owner, input),
    ).to.deep.equal(result);
    await rejects(
      economy.execute('products.reorder', owner, {
        ...input,
        key: 'stale-category',
      }),
      'PRODUCT_CONFLICT',
    );
    const listing = await economy.execute('shop.list', owner, {
      manage: true,
      categoryId: 'special',
    });
    expect(listing.items.map((item) => item.id)).to.deep.equal([
      String(rows[0].id),
    ]);
    expect(listing.items[0]).to.include({
      roleId,
      priceXp: 100,
      roleLocked: true,
    });
    expect(roleCalls).to.deep.equal([]);
    expect(store.profile(guildId, alice).xp).to.equal(0);
  });

  it('numbers interleaved category snapshots independently and retains categories for legacy reorder requests', async () => {
    const rows = seedOrdering();
    await economy.execute('settings.update', owner, {
      section: 'shop',
      version: 0,
      patch: {
        categories: [
          ...defaultXpSettings('shop').categories,
          { id: 'special', name: '특별한 역할' },
        ],
      },
    });
    const items = orderingSnapshot(rows).map((item, index) => ({
      ...item,
      categoryId: index === 1 ? 'special' : 'default',
    }));
    const first = await economy.execute('products.reorder', owner, {
      items,
      key: 'independent-categories',
    });
    expect(first.items.map((item) => item.sortOrder)).to.deep.equal([0, 0, 1]);
    const second = await economy.execute('products.reorder', owner, {
      items: first.items
        .toReversed()
        .map(({ id, version }) => ({ id, version })),
      key: 'legacy-category-order',
    });
    expect(second.items.map((item) => item.categoryId)).to.deep.equal([
      'default',
      'special',
      'default',
    ]);
    expect(second.items.map((item) => item.sortOrder)).to.deep.equal([0, 0, 1]);
    const category = await economy.execute('shop.list', owner, {
      manage: true,
      categoryId: 'default',
    });
    expect(category.items.map((item) => item.id)).to.deep.equal([
      rows[2].id.toString(),
      rows[0].id.toString(),
    ]);
    expect(category.items.map((item) => item.sortOrder)).to.deep.equal([0, 1]);
    expect(store.profile(guildId, alice).xp).to.equal(0);
    expect(roleCalls).to.deep.equal([]);
  });

  it('paginates category filters independently without losing matching products beyond the first full-shop page', async () => {
    await economy.execute('settings.update', owner, {
      section: 'shop',
      version: 0,
      patch: {
        categories: [
          ...defaultXpSettings('shop').categories,
          { id: 'special', name: '특별한 역할' },
        ],
      },
    });
    const insert = store.database.prepare(
      'INSERT INTO xp_products (guild_id, version, title, description, role_id, price_xp, enabled, sort_order, category_id, updated_at) VALUES (?, 1, ?, ?, ?, 100, 0, ?, ?, ?)',
    );
    for (let index = 0; index < 100; index += 1) {
      insert.run(
        guildId,
        `상품 ${index}`,
        '',
        roleId,
        index,
        index < 25 ? 'default' : 'special',
        now,
      );
    }
    const first = await economy.execute('shop.list', owner, {
      manage: true,
      categoryId: 'special',
    });
    const second = await economy.execute('shop.list', owner, {
      manage: true,
      categoryId: 'special',
      after: first.nextCursor,
    });
    expect(first.items).to.have.length(50);
    expect(second.items).to.have.length(25);
    expect(second.nextCursor).to.equal(null);
    expect(
      new Set([...first.items, ...second.items].map((item) => item.id)).size,
    ).to.equal(75);
    expect(
      [...first.items, ...second.items].every(
        (item) => item.categoryId === 'special',
      ),
    ).to.equal(true);
    expect(
      (await economy.execute('shop.list', alice, { categoryId: 'special' }))
        .items,
    ).to.deep.equal([]);
    await rejects(
      economy.execute('shop.list', alice, {
        manage: true,
        categoryId: 'special',
      }),
      'FORBIDDEN',
    );
  });

  it('atomically reorders all guild products without changing roles, prices, locks or XP and safely replays', async () => {
    const rows = seedOrdering();
    roles[0].dangerous = true;
    const otherGuild = '777777777777777777';
    store.database
      .prepare(
        'INSERT INTO xp_products (guild_id, version, title, description, role_id, price_xp, enabled, sort_order, updated_at) VALUES (?, 1, ?, ?, ?, 100, 0, 99, ?)',
      )
      .run(otherGuild, '다른 서버 상품', '', roleId, now);
    const other = store.database
      .prepare('SELECT * FROM xp_products WHERE guild_id = ?')
      .get(otherGuild);
    const input = {
      items: orderingSnapshot(rows.toReversed()),
      key: 'reorder-once',
    };
    const result = await economy.execute('products.reorder', owner, input);
    expect(result.items.map((item) => item.id)).to.deep.equal(
      input.items.map((item) => item.id),
    );
    expect(result.items.map((item) => item.sortOrder)).to.deep.equal([0, 1, 2]);
    expect(result.items.every((item) => item.version === 2)).to.equal(true);
    const saved = store.database
      .prepare('SELECT * FROM xp_products WHERE guild_id = ? ORDER BY id')
      .all(guildId);
    const unchangedFields = (row) =>
      Object.fromEntries(
        Object.entries(row).filter(
          ([key]) => !['version', 'sort_order', 'updated_at'].includes(key),
        ),
      );
    expect(saved.map(unchangedFields)).to.deep.equal(rows.map(unchangedFields));
    expect(
      store.database
        .prepare('SELECT * FROM xp_products WHERE guild_id = ?')
        .get(otherGuild),
    ).to.deep.equal(other);
    expect(store.profile(guildId, alice).xp).to.equal(0);
    expect(roleCalls).to.deep.equal([]);
    expect(
      await economy.execute('products.reorder', owner, input),
    ).to.deep.equal(result);
    expect(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_audit WHERE action = 'products.reorder'",
        )
        .get().n,
    ).to.equal(1);
    expect(
      (await economy.execute('shop.list', owner, { manage: true })).items.map(
        (item) => item.id,
      ),
    ).to.deep.equal(input.items.map((item) => item.id));
  });

  it('rejects invalid, partial and stale reorder snapshots before writing anything', async () => {
    const rows = seedOrdering();
    const items = orderingSnapshot(rows);
    await rejects(
      economy.execute('products.reorder', alice, { items, key: 'forbidden' }),
      'FORBIDDEN',
    );
    for (const invalid of [
      [],
      [items[0], items[0]],
      [{ ...items[0], id: Number(items[0].id) }],
      [{ ...items[0], version: 0 }],
      [{ ...items[0], roleId }],
    ]) {
      await rejects(
        economy.execute('products.reorder', owner, {
          items: invalid,
          key: randomUUID(),
        }),
        'INVALID_PRODUCT',
      );
    }
    for (const stale of [
      items.slice(1),
      items.map((item, index) => (index ? item : { ...item, version: 2 })),
      items.map((item, index) => (index ? item : { ...item, id: '999' })),
    ]) {
      await rejects(
        economy.execute('products.reorder', owner, {
          items: stale,
          key: randomUUID(),
        }),
        'PRODUCT_CONFLICT',
      );
    }
    expect(
      store.database
        .prepare('SELECT * FROM xp_products ORDER BY sort_order, id')
        .all(),
    ).to.deep.equal(rows);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_audit').get().n,
    ).to.equal(0);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_requests').get().n,
    ).to.equal(0);
  });

  it('keeps reordered products consistent across the 50-product shop page boundary', async () => {
    seedOrdering();
    const insert = store.database.prepare(
      'INSERT INTO xp_products (guild_id, version, title, description, role_id, price_xp, enabled, sort_order, updated_at) VALUES (?, 1, ?, ?, ?, 100, 0, ?, ?)',
    );
    for (let index = 3; index < 75; index += 1)
      insert.run(guildId, `상품 ${index}`, '', roleId, index, now);
    const rows = store.database
      .prepare('SELECT * FROM xp_products ORDER BY sort_order, id')
      .all();
    const items = orderingSnapshot(rows.toReversed());
    await economy.execute('products.reorder', owner, {
      items,
      key: 'large-order',
    });
    const first = await economy.execute('shop.list', owner, { manage: true });
    const second = await economy.execute('shop.list', owner, {
      manage: true,
      after: first.nextCursor,
    });
    expect(first.items).to.have.length(50);
    expect(second.items).to.have.length(25);
    expect(
      [...first.items, ...second.items].map((item) => item.id),
    ).to.deep.equal(items.map((item) => item.id));
    expect(second.nextCursor).to.equal(null);
  });

  it('paginates all and filtered categories without skipping products with matching category-local sort numbers', async () => {
    const rows = seedOrdering(Array.from({ length: 102 }, (_, index) => index));
    await economy.execute('settings.update', owner, {
      section: 'shop',
      version: 0,
      patch: {
        categories: [
          ...defaultXpSettings('shop').categories,
          { id: 'special', name: '특별한 역할' },
        ],
      },
    });
    const items = orderingSnapshot(rows).map((item, index) => ({
      ...item,
      categoryId: index % 2 ? 'special' : 'default',
    }));
    await economy.execute('products.reorder', owner, {
      items,
      key: 'category-pages',
    });
    for (const categoryId of [undefined, 'default', 'special']) {
      const pages = [];
      let after;
      do {
        const page = await economy.execute('shop.list', owner, {
          manage: true,
          categoryId,
          after,
        });
        pages.push(page.items);
        after = page.nextCursor;
      } while (after);
      expect(pages.map((page) => page.length)).to.deep.equal(
        categoryId ? [50, 1] : [50, 50, 2],
      );
      const products = pages.flat();
      expect(new Set(products.map((item) => item.id)).size).to.equal(
        categoryId ? 51 : 102,
      );
      for (const category of categoryId
        ? [categoryId]
        : ['default', 'special']) {
        expect(
          products
            .filter((item) => item.categoryId === category)
            .map((item) => item.sortOrder),
        ).to.deep.equal(Array.from({ length: 51 }, (_, index) => index));
      }
    }
  });

  it('rolls back the whole reorder on a late write failure and detects concurrent ordering and additions', async () => {
    const rows = seedOrdering();
    const items = orderingSnapshot(rows.toReversed());
    store.database.exec(
      `CREATE TRIGGER fail_reorder BEFORE UPDATE OF sort_order ON xp_products
       WHEN NEW.id = ${rows[0].id} BEGIN SELECT RAISE(ABORT, 'ordering failed'); END`,
    );
    await rejects(
      economy.execute('products.reorder', owner, {
        items,
        key: 'failed-order',
      }),
      'ordering failed',
    );
    expect(
      store.database
        .prepare('SELECT * FROM xp_products ORDER BY sort_order, id')
        .all(),
    ).to.deep.equal(rows);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_requests').get().n,
    ).to.equal(0);
    store.database.exec('DROP TRIGGER fail_reorder');
    const attempts = await Promise.allSettled([
      economy.execute('products.reorder', owner, { items, key: 'first-order' }),
      economy.execute('products.reorder', owner, {
        items: orderingSnapshot([rows[1], rows[2], rows[0]]),
        key: 'second-order',
      }),
    ]);
    expect(
      attempts.filter((attempt) => attempt.status === 'fulfilled'),
    ).to.have.length(1);
    expect(
      attempts.find((attempt) => attempt.status === 'rejected').reason.message,
    ).to.equal('PRODUCT_CONFLICT');
    const current = (
      await economy.execute('shop.list', owner, { manage: true })
    ).items;
    await product({ roleId: adminRoleId, enabled: false });
    await rejects(
      economy.execute('products.reorder', owner, {
        items: current.map(({ id, version }) => ({ id, version })),
        key: 'missing-new-product',
      }),
      'PRODUCT_CONFLICT',
    );
  });

  it('rounds the configured fee before determining the recipient payment', async () => {
    await credit(alice);
    await economy.execute('settings.update', owner, {
      section: 'gift',
      patch: { feePercent: 2.5 },
      version: store.settings(guildId, 'gift').version,
    });
    const input = { userId: bob, amount: 100, key: 'rounded-fee' };
    const result = await economy.execute('gift.send', alice, input);
    expect(result).to.include({ feeXp: 3, receivedXp: 97 });
    expect(store.member(guildId, bob).xp_milli).to.equal(97000);
    expect(await economy.execute('gift.send', alice, input)).to.deep.equal(
      result,
    );
    expect(store.giftRecords(guildId, alice)).to.include({ totalXp: 100 });
    expect(store.giftRecords(guildId, alice).recipients).to.deep.equal([
      { userId: bob, amountXp: 100 },
    ]);
    const details = profileGiftsReply(store, guildId, alice).embeds[0];
    expect(details.fields[1].value).to.equal('100xp');
    expect(details.fields[2].value).to.equal('총 경험치 100xp');
    expect(details.footer.text).to.include('수수료 차감 전 기준');
  });

  it('rounds whole-XP fees per transaction and keeps activity separate', async () => {
    await credit(alice);
    const result = await economy.execute('gift.send', alice, {
      userId: bob,
      amount: 101,
      key: 'gift',
    });
    expect(result).to.include({
      amountXp: 101,
      feeXp: 15,
      feePercent: 15,
      receivedXp: 86,
    });
    for (let index = 0; index < 3; index += 1) {
      expect(
        (
          await economy.execute('gift.send', alice, {
            userId: bob,
            amount: 5,
            key: `small-${index}`,
          })
        ).feeXp,
      ).to.equal(1);
    }
    expect(store.stats(guildId, null, 1, now)).to.include({
      earnedXp: 0,
      messages: 0,
      voiceMs: 0,
    });
    expect(store.profile(guildId, alice).xp).to.equal(9884);
    expect(store.profile(guildId, bob).xp).to.equal(98);
    expect(store.giftRecords(guildId, alice).recipients).to.deep.equal([
      { userId: bob, amountXp: 116 },
    ]);
  });

  it('persistently fingerprints gift and adjustment requests and rejects mismatched retries', async () => {
    const input = {
      userId: alice,
      amount: 1000,
      operation: 'add',
      reason: '지원',
      key: 'adjust-once',
    };
    const first = await economy.execute('xp.adjust', owner, input);
    expect(await economy.execute('xp.adjust', owner, input)).to.deep.equal(
      first,
    );
    await rejects(
      economy.execute('xp.adjust', owner, { ...input, reason: '다른 사유' }),
      'TRANSACTION_CONFLICT',
    );
    const gift = { userId: bob, amount: 100, key: 'gift-once' };
    const sent = await economy.execute('gift.send', alice, gift);
    expect(await economy.execute('gift.send', alice, gift)).to.deep.equal(sent);
    await rejects(
      economy.execute('gift.send', alice, { ...gift, amount: 101 }),
      'TRANSACTION_CONFLICT',
    );
    expect(store.profile(guildId, alice).xp).to.equal(900);
  });

  it('renders a heading and recipient-only mention with the actual configured gift fee', async () => {
    await credit(alice);
    const displayName = `[Lv.4] @everyone <@&${roleId}> <@${owner}>`;
    members.get(bob).displayName = displayName;
    store.rememberMemberNames(guildId, [members.get(bob)], now);
    const interaction = {
      commandName: XP_KO.giftCommand,
      id: 'gift-message-format',
      user: { id: alice },
      options: {
        getUser: () => ({ id: bob }),
        getInteger: (name) => (name === XP_KO.amountOption ? 5000 : null),
      },
    };
    const reply = await economyReply(economy, interaction);
    expect(reply.content).to.equal(
      `### <@${bob}>님에게 4,250xp를 선물했습니다. (보낸 5,000xp · 수수료(15%) 차감 750xp)`,
    );
    expect(reply.allowedMentions).to.deep.equal({
      parse: [],
      repliedUser: false,
      users: [bob],
    });
    expect(await economyReply(economy, interaction)).to.deep.equal(reply);
    expect(store.profile(guildId, alice).xp).to.equal(5000);
    expect(store.profile(guildId, bob).xp).to.equal(4250);
    const orders = await economyReply(economy, {
      commandName: XP_KO.ordersCommand,
      user: { id: alice },
    });
    expect(orders.allowedMentions).to.deep.equal({
      parse: [],
      repliedUser: false,
    });
  });

  for (const [commandName, operation, label] of [
    [XP_KO.addCommand, 'add', '추가'],
    [XP_KO.removeCommand, 'remove', '제거'],
  ]) {
    it(`renders ${operation} adjustment headings with target-only mentions independently of cached names`, async () => {
      if (operation === 'remove') await credit(bob, 1000);
      const before = store.profile(guildId, bob).xp;
      const displayName = `[Lv.4] @everyone <@&${roleId}> <@${owner}>`;
      for (const userId of [alice, bob]) {
        members.get(userId).displayName = displayName;
        store.rememberMemberNames(guildId, [members.get(userId)], now);
      }
      store.withMemberNames = () => {
        throw new Error('Adjustments must not depend on cached display names.');
      };
      const reason = `시험 사유 @everyone <@&${roleId}> <@${alice}>`;
      const interaction = {
        commandName,
        id: `adjust-message-${operation}`,
        user: { id: owner },
        options: {
          getUser: () => ({ id: bob }),
          getInteger: () => 100,
          getString: () => reason,
        },
      };
      const reply = await economyReply(economy, interaction);
      expect(reply.content).to.equal(
        `### <@${bob}>님의 경험치를 ${label}했습니다. 100 xp · 사유: ${reason}`,
      );
      expect(reply.allowedMentions).to.deep.equal({
        parse: [],
        repliedUser: false,
        users: [bob],
      });
      expect(await economyReply(economy, interaction)).to.deep.equal(reply);
      expect(store.profile(guildId, bob).xp).to.equal(
        before + (operation === 'add' ? 100 : -100),
      );
    });
  }

  it('captures fractional configured gift fees in immutable receipts rather than deriving a rounded effective rate', async () => {
    await credit(alice);
    await economy.execute('settings.update', owner, {
      section: 'gift',
      version: store.settings(guildId, 'gift').version,
      patch: { feePercent: 12.34 },
    });
    const input = { userId: bob, amount: 5000, key: 'gift-rate-snapshot' };
    const sent = await economy.execute('gift.send', alice, input);
    expect(sent).to.include({
      amountXp: 5000,
      feeXp: 617,
      feePercent: 12.34,
      receivedXp: 4383,
    });
    await economy.execute('settings.update', owner, {
      section: 'gift',
      version: store.settings(guildId, 'gift').version,
      patch: { feePercent: 5.5 },
    });
    expect(await economy.execute('gift.send', alice, input)).to.deep.equal(
      sent,
    );
    expect(XP_KO.giftResult(store.withMemberNames(guildId, sent))).to.include(
      '(보낸 5,000xp · 수수료(12.34%) 차감 617xp)',
    );
    const small = await economy.execute('gift.send', alice, {
      userId: bob,
      amount: 5,
      key: 'gift-rate-small',
    });
    expect(small).to.include({ feeXp: 0, feePercent: 5.5, receivedXp: 5 });
    expect(XP_KO.giftResult(store.withMemberNames(guildId, small))).to.include(
      '(보낸 5xp · 수수료(5.5%) 차감 0xp)',
    );
  });

  it('shows missing legacy gift rate metadata explicitly and rejects invalid confirmation values', () => {
    const receipt = {
      userId: bob,
      displayName: '회원',
      amountXp: 5000,
      feeXp: 750,
      receivedXp: 4250,
    };
    expect(XP_KO.giftResult(receipt)).to.equal(
      `### <@${bob}>님에게 4,250xp를 선물했습니다. (보낸 5,000xp · 수수료(비율 확인 불가) 차감 750xp)`,
    );
    for (const feePercent of [NaN, Infinity, -1, 101, null])
      expect(() => XP_KO.giftResult({ ...receipt, feePercent })).to.throw(
        TypeError,
      );
    expect(() => XP_KO.giftResult({ ...receipt, amountXp: NaN })).to.throw(
      TypeError,
    );
    for (const feePercent of [0, 100])
      expect(XP_KO.giftResult({ ...receipt, feePercent })).to.include(
        `수수료(${feePercent}%)`,
      );
  });

  describe('dashboard role experience adjustment', () => {
    const input = (patch = {}) => ({
      roleId,
      amount: 50,
      operation: 'add',
      reason: '역할별 조정',
      ...patch,
    });
    const preview = (patch = {}) =>
      economy.execute('xp.adjustRole.preview', owner, input(patch));
    const execute = (prepared, patch = {}) =>
      economy.execute('xp.adjustRole', owner, {
        ...input(),
        targetHash: prepared.targetHash,
        key: randomUUID(),
        ...patch,
      });
    beforeEach(() => {
      members.get(alice).roleIds = [roleId];
      members.get(bob).roleIds = [roleId];
    });

    it('previews without writes, excludes bots, deduplicates members and includes every role holder', async () => {
      const bot = '777777777777777777';
      members.set(bot, human(bot, { bot: true, roleIds: [roleId] }));
      const original = discord.members;
      discord.members = async (role) => [
        ...(await original(role)),
        human(alice, { roleIds: [roleId] }),
      ];
      const prepared = await preview();
      expect(prepared).to.include({
        roleName: '상품 역할',
        memberCount: 2,
        operation: 'add',
        amountXp: 50,
      });
      expect(prepared.targetHash).to.match(/^[a-f0-9]{64}$/);
      expect(
        store.database.prepare('SELECT COUNT(*) AS n FROM xp_ledger').get().n,
      ).to.equal(0);
      expect(
        store.database.prepare('SELECT COUNT(*) AS n FROM xp_audit').get().n,
      ).to.equal(0);
      const result = await execute(prepared);
      expect(result.memberCount).to.equal(2);
      expect(store.profile(guildId, alice).xp).to.equal(50);
      expect(store.profile(guildId, bob).xp).to.equal(50);
      expect(store.profile(guildId, owner).xp).to.equal(0);
    });

    it('clamps removal to zero per member and preserves exact assignment semantics and nickname jobs', async () => {
      await enableNicknames();
      await credit(alice, 200);
      await credit(bob, 10);
      store.transaction(() => {
        store.applyXp(guildId, bob, 125, {
          key: 'fraction',
          kind: 'adjust',
          timestamp: now,
        });
      });
      store.database.prepare('DELETE FROM xp_jobs').run();
      let prepared = await preview({ operation: 'remove' });
      const result = await execute(prepared, { operation: 'remove' });
      expect(result).to.include({ memberCount: 2, zeroedCount: 1 });
      expect(store.profile(guildId, alice).xp).to.equal(150);
      expect(store.profile(guildId, bob).xp).to.equal(0);
      for (const amount of [0, 750, 1000000000]) {
        prepared = await preview({ amount, operation: 'set' });
        await execute(prepared, { amount, operation: 'set' });
        expect(store.profile(guildId, alice).xp).to.equal(amount);
        expect(store.profile(guildId, bob).xp).to.equal(amount);
      }
      expect(
        store.database.prepare('SELECT COUNT(*) AS n FROM xp_jobs').get().n,
      ).to.equal(2);
      expect(
        JSON.parse(
          store.database
            .prepare(
              "SELECT details_json FROM xp_audit WHERE action='xp.adjust' AND details_json LIKE '%deltaXp%' ORDER BY id LIMIT 1",
            )
            .get().details_json,
        ),
      ).to.include({ roleId, deltaXp: -50 });
    });

    it('replays receipts after restart and role deletion without reapplying or expanding the target set', async () => {
      const prepared = await preview();
      const request = {
        ...input(),
        targetHash: prepared.targetHash,
        key: randomUUID(),
      };
      const result = await economy.execute('xp.adjustRole', owner, request);
      await credit(alice, 25);
      members.get(owner).roleIds = [roleId];
      discord.roles = async () => [];
      discord.members = async () => {
        throw new Error('retries must not fetch targets');
      };
      await economy.close();
      economy = new XpEconomy(store, { guildId, discord, clock: () => now });
      expect(
        await economy.execute('xp.adjustRole', owner, request),
      ).to.deep.equal(result);
      expect(store.profile(guildId, alice).xp).to.equal(75);
      expect(store.profile(guildId, owner).xp).to.equal(0);
      await rejects(
        economy.execute('xp.adjustRole', owner, { ...request, amount: 51 }),
        'TRANSACTION_CONFLICT',
      );
    });

    it('rechecks role holders and lifecycle versions before the atomic transaction', async () => {
      let prepared = await preview();
      members.get(bob).roleIds = [];
      await rejects(execute(prepared), 'ROLE_ADJUST_CHANGED');
      expect(store.profile(guildId, alice).xp).to.equal(0);
      members.get(bob).roleIds = [roleId];
      prepared = await preview();
      store.leave(guildId, bob, now);
      members.get(bob).joinedAt = 2;
      store.activate(guildId, bob, now, 2);
      await rejects(execute(prepared), 'ROLE_ADJUST_CHANGED');
      expect(store.profile(guildId, alice).xp).to.equal(0);
      const fresh = await preview();
      await credit(alice, 10);
      await execute(fresh);
      expect(store.profile(guildId, alice).xp).to.equal(60);
    });

    it('rolls back all balances, nickname jobs, audits and receipts on a later member failure', async () => {
      store.database.prepare('DELETE FROM xp_jobs').run();
      const prepared = await preview({ amount: 750 });
      store.database
        .exec(`CREATE TRIGGER reject_bulk_audit BEFORE INSERT ON xp_audit
        WHEN NEW.action='xp.adjust' AND json_extract(NEW.details_json, '$.userId')='${bob}'
        BEGIN SELECT RAISE(ABORT, 'audit failure'); END;`);
      let error;
      try {
        await execute(prepared, { amount: 750 });
      } catch (caught) {
        error = caught;
      }
      expect(error?.message).to.include('audit failure');
      for (const table of ['xp_ledger', 'xp_jobs', 'xp_audit', 'xp_requests'])
        expect(
          store.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
        ).to.equal(0);
      expect(store.profile(guildId, alice).xp).to.equal(0);
      expect(store.profile(guildId, bob).xp).to.equal(0);
    });

    it('enforces current permissions, role validity and adjustment input without silent skips', async () => {
      await rejects(
        economy.execute('xp.adjustRole.preview', alice, input()),
        'FORBIDDEN',
      );
      await rejects(preview({ roleId: adminRoleId }), 'EMPTY_ADJUST_ROLE');
      await rejects(
        preview({ roleId: '999999999999999999' }),
        'INVALID_ADJUST_ROLE',
      );
      for (const patch of [
        { amount: 0 },
        { amount: 0, operation: 'remove' },
        { amount: -1 },
        { amount: 0.5 },
        { amount: 1000000001 },
        { operation: 'invalid' },
        { reason: '' },
        { reason: ' ' },
        { reason: 'x'.repeat(501) },
      ])
        await rejects(preview(patch), 'INVALID_TRANSACTION');
      const prepared = await preview();
      await rejects(
        execute(prepared, { targetHash: 'invalid' }),
        'INVALID_TRANSACTION',
      );
      await rejects(execute(prepared, { key: '' }), 'INVALID_KEY');
      discord.members = async () => {
        throw new Error('Discord failure');
      };
      let error;
      try {
        await preview();
      } catch (caught) {
        error = caught;
      }
      expect(error?.message).to.equal('Discord failure');
      expect(store.profile(guildId, alice).xp).to.equal(0);
    });

    it('applies concurrent identical requests exactly once', async () => {
      const prepared = await preview();
      const request = {
        ...input(),
        targetHash: prepared.targetHash,
        key: randomUUID(),
      };
      const [first, second] = await Promise.all([
        economy.execute('xp.adjustRole', owner, request),
        economy.execute('xp.adjustRole', owner, request),
      ]);
      expect(second).to.deep.equal(first);
      expect(store.profile(guildId, alice).xp).to.equal(50);
      expect(store.profile(guildId, bob).xp).to.equal(50);
      expect(
        store.database.prepare('SELECT COUNT(*) AS n FROM xp_requests').get().n,
      ).to.equal(1);
    });

    it('rolls back earlier members if a later member would exceed the safe experience range', async () => {
      store.transaction(() => {
        store.applyXp(guildId, bob, maximumMilli, {
          key: 'maximum',
          kind: 'adjust',
          timestamp: now,
        });
      });
      const prepared = await preview();
      await rejects(execute(prepared), 'INVALID_BALANCE');
      expect(store.profile(guildId, alice).xp).to.equal(0);
      expect(store.member(guildId, bob).xp_milli).to.equal(maximumMilli);
      expect(
        store.database.prepare('SELECT COUNT(*) AS n FROM xp_requests').get().n,
      ).to.equal(0);
      expect(
        store.database.prepare('SELECT COUNT(*) AS n FROM xp_ledger').get().n,
      ).to.equal(1);
    });

    it('revalidates delegated adjustment permission after fetching the role members', async () => {
      members.get(owner).roleIds = [];
      await economy.execute('settings.update', owner, {
        section: 'access',
        version: 0,
        patch: { adminRoles: { [adminRoleId]: ['xp.adjust'] } },
      });
      members.get(alice).roleIds.push(adminRoleId);
      const original = discord.members;
      discord.members = async (role) => {
        const result = await original(role);
        members.get(alice).roleIds = [roleId];
        return result;
      };
      await rejects(
        economy.execute('xp.adjustRole.preview', alice, input()),
        'FORBIDDEN',
      );
    });

    it('adjusts a large role in one transaction without missing members', async () => {
      for (let index = 0; index < 500; index += 1) {
        const id = String(700000000000000000n + BigInt(index));
        members.set(id, human(id, { roleIds: [roleId] }));
        store.activate(guildId, id, now, 1);
      }
      const prepared = await preview();
      const result = await execute(prepared);
      expect(result.memberCount).to.equal(502);
      expect(
        store.database
          .prepare("SELECT COUNT(*) AS n FROM xp_ledger WHERE kind='adjust'")
          .get().n,
      ).to.equal(502);
      expect(
        store.database
          .prepare('SELECT SUM(xp_milli) AS n FROM xp_members')
          .get().n,
      ).to.equal(502 * 50 * 1000);
    });
  });

  describe('exact experience assignment', () => {
    const assign = (amount, key = randomUUID(), actor = owner) =>
      economy.execute('xp.adjust', actor, {
        userId: alice,
        amount,
        operation: 'set',
        reason: '경험치 지정',
        key,
      });

    it('sets exact integer targets including zero, unchanged values and the maximum', async () => {
      await credit(alice, 100);
      store.transaction(() =>
        store.applyXp(guildId, alice, 237, {
          key: 'fraction',
          kind: 'adjust',
          timestamp: now,
        }),
      );
      let beforeMilli = 100000;
      for (const amount of [750, 125, 125, 0, 1000000000]) {
        const key = randomUUID();
        const result = await assign(amount, key);
        expect(result).to.include({ amountXp: amount, operation: 'set' });
        expect(result.profile.xp).to.equal(amount);
        expect(store.member(guildId, alice).xp_milli).to.equal(amount * 1000);
        const ledger = store.database
          .prepare('SELECT * FROM xp_ledger WHERE operation_key = ?')
          .get(`adjust:${owner}:${key}`);
        expect(ledger).to.include({
          kind: 'adjust',
          delta_milli: amount * 1000 - beforeMilli,
          balance_after: amount * 1000,
        });
        const audit = store.database
          .prepare(
            "SELECT details_json FROM xp_audit WHERE action = 'xp.adjust' ORDER BY id DESC LIMIT 1",
          )
          .get();
        expect(JSON.parse(audit.details_json)).to.deep.equal({
          userId: alice,
          amount,
          operation: 'set',
          reason: '경험치 지정',
          ledgerId: ledger.id,
        });
        expect(XP_KO.adjustResult(result)).to.include('경험치를 지정했습니다.');
        beforeMilli = amount * 1000;
      }
      expect(store.stats(guildId, null, 1, now).earnedXp).to.equal(0);
    });

    it('uses the latest transactional balance even when experience changes during Discord lookups', async () => {
      await credit(alice, 1000);
      const original = discord.member;
      let reads = 0;
      discord.member = async (id) => {
        if (++reads === 3)
          store.transaction(() =>
            store.applyXp(guildId, alice, 1, {
              key: 'interleaved-activity',
              kind: 'voice',
              timestamp: now,
            }),
          );
        return original(id);
      };
      await assign(300, 'latest-balance');
      expect(store.member(guildId, alice).xp_milli).to.equal(300000);
      expect(
        store.database
          .prepare('SELECT delta_milli FROM xp_ledger WHERE operation_key = ?')
          .get(`adjust:${owner}:latest-balance`).delta_milli,
      ).to.equal(-700000);
    });

    it('does not reapply a retried assignment over later activity and rejects changed request bodies', async () => {
      const first = await assign(500, 'assign-once');
      await credit(alice, 25);
      expect(await assign(500, 'assign-once')).to.deep.equal(first);
      expect(store.profile(guildId, alice).xp).to.equal(525);
      await rejects(assign(600, 'assign-once'), 'TRANSACTION_CONFLICT');
      expect(
        store.database
          .prepare(
            'SELECT COUNT(*) AS n FROM xp_ledger WHERE operation_key = ?',
          )
          .get(`adjust:${owner}:assign-once`).n,
      ).to.equal(1);
    });

    it('preserves amount validation and rejects unauthorized and inactive targets', async () => {
      for (const amount of [
        -1,
        0.001,
        1.5,
        1000000001,
        NaN,
        Infinity,
        '0',
        null,
      ])
        await rejects(assign(amount), 'INVALID_TRANSACTION');
      for (const operation of ['add', 'remove', 'invalid'])
        await rejects(
          economy.execute('xp.adjust', owner, {
            userId: alice,
            amount: 0,
            operation,
            reason: '검증',
            key: randomUUID(),
          }),
          'INVALID_TRANSACTION',
        );
      await rejects(assign(0, 'not-authorized', bob), 'FORBIDDEN');
      store.leave(guildId, alice, now);
      await rejects(assign(0), 'STALE_MEMBER');
    });

    it('rolls back the assignment and all its side effects if the audit write fails', async () => {
      await credit(alice, 1000);
      const counts = () =>
        ['xp_ledger', 'xp_audit', 'xp_requests', 'xp_jobs'].map(
          (table) =>
            store.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
              .n,
        );
      const before = counts();
      store.database.exec(
        `CREATE TRIGGER reject_assignment BEFORE INSERT ON xp_audit WHEN NEW.action = 'xp.adjust' BEGIN SELECT RAISE(ABORT, 'audit failure'); END;`,
      );
      await rejects(assign(0), 'audit failure');
      expect(store.profile(guildId, alice).xp).to.equal(1000);
      expect(counts()).to.deep.equal(before);
    });

    it('updates level prefixes after both upward and downward assignments', async () => {
      await enableNicknames();
      for (let index = 0; index < 3; index += 1) await economy.tick();
      for (const [amount, level] of [
        [1000, 5],
        [0, 0],
      ]) {
        await assign(amount);
        now += 1000;
        await economy.tick();
        expect(members.get(alice).nickname).to.match(
          new RegExp(`^\\[lv\\.${level}\\] `),
        );
        expect(store.profile(guildId, alice).level).to.equal(level);
      }
    });
  });

  it('rolls back both gift legs and receipts if an outbox write fails', async () => {
    await credit(alice, 1000);
    store.database.exec(
      `CREATE TRIGGER reject_recipient BEFORE INSERT ON xp_ledger WHEN NEW.kind = 'gift_receive' BEGIN SELECT RAISE(ABORT, 'ledger failure'); END;`,
    );
    await rejects(
      economy.execute('gift.send', alice, {
        userId: bob,
        amount: 100,
        key: 'atomic',
      }),
      'ledger failure',
    );
    expect(store.profile(guildId, alice).xp).to.equal(1000);
    expect(store.profile(guildId, bob).xp).to.equal(0);
    expect(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_requests WHERE action = 'gift.send'",
        )
        .get().n,
    ).to.equal(0);
    expect(store.giftRecords(guildId, alice).totalXp).to.equal(0);
  });

  it('rolls back gift balances, audit and receipts if the recipient aggregate cannot be saved', async () => {
    await credit(alice, 1000);
    store.database.exec(
      "CREATE TRIGGER reject_gift_total BEFORE INSERT ON xp_gift_totals BEGIN SELECT RAISE(ABORT, 'gift total failure'); END;",
    );
    await rejects(
      economy.execute('gift.send', alice, {
        userId: bob,
        amount: 100,
        key: 'atomic-gift-total',
      }),
      'gift total failure',
    );
    expect(store.profile(guildId, alice).xp).to.equal(1000);
    expect(store.profile(guildId, bob).xp).to.equal(0);
    expect(
      store.database
        .prepare("SELECT COUNT(*) AS n FROM xp_audit WHERE action='gift'")
        .get().n,
    ).to.equal(0);
    expect(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_requests WHERE action='gift.send'",
        )
        .get().n,
    ).to.equal(0);
  });

  it('allows disabling an existing role that has become dangerous without permitting a new unsafe listing', async () => {
    const { product: saved } = await product();
    roles[0].dangerous = true;
    await product({ enabled: false }, { id: saved.id, version: 1 });
    expect((await economy.execute('shop.list', alice)).items).to.deep.equal([]);
    await rejects(product({ enabled: false }), 'UNSAFE_ROLE');
  });

  it('rejects unauthorized actions, invalid reasons, overdrafts, bots and self-gifts', async () => {
    await rejects(credit(bob, 0), 'INVALID_TRANSACTION');
    await rejects(
      economy.execute('xp.adjust', alice, {
        userId: bob,
        amount: 1,
        operation: 'add',
        reason: '권한 없음',
        key: 'forbidden',
      }),
      'FORBIDDEN',
    );
    await rejects(
      economy.execute('xp.adjust', owner, {
        userId: bob,
        amount: 1,
        operation: 'remove',
        reason: '차감',
        key: 'overdraft',
      }),
      'INVALID_BALANCE',
    );
    await rejects(
      economy.execute('gift.send', alice, {
        userId: alice,
        amount: 1,
        key: 'self',
      }),
      'INVALID_TRANSACTION',
    );
    members.get(bob).bot = true;
    await rejects(
      economy.execute('gift.send', alice, {
        userId: bob,
        amount: 1,
        key: 'bot',
      }),
      'INVALID_MEMBER',
    );
  });

  it('rejects stale trusted membership instead of silently reactivating it', async () => {
    await credit(alice, 100);
    store.leave(guildId, alice, now);
    await rejects(economy.execute('shop.list', alice), 'STALE_MEMBER');
    expect(store.member(guildId, alice).active).to.equal(0);
    store.activate(guildId, alice, now + 1, 2);
    await rejects(economy.execute('shop.list', alice), 'STALE_MEMBER');
    members.get(alice).joinedAt = 2;
    expect((await economy.execute('shop.list', alice)).profile.xp).to.equal(0);
  });

  it('enforces versions and permanent role locks while allowing repurchases after role loss and product reactivation', async () => {
    await credit(alice);
    const { product: saved } = await product();
    const result = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: saved.version,
      key: 'buy',
    });
    expect(result.order.state).to.equal('completed');
    expect(roleCalls).to.deep.equal([[alice, roleId]]);
    expect(store.profile(guildId, alice).xp).to.equal(9900);
    const listed = (await economy.execute('shop.list', alice)).items[0];
    expect(listed).to.include({
      purchased: true,
      owned: true,
      roleLocked: true,
      pending: false,
    });
    await rejects(
      product({ roleId: adminRoleId }, { id: saved.id, version: 1 }),
      'ROLE_LOCKED',
    );
    await rejects(
      economy.execute('purchase', bob, {
        productId: saved.id,
        version: 99,
        key: 'price',
      }),
      'PRODUCT_CONFLICT',
    );
    await product({ enabled: false }, { id: saved.id, version: 1 });
    await rejects(product(), 'DUPLICATE_ROLE');
    const { product: replacement } = await product(
      {},
      { id: saved.id, version: 2 },
    );
    members.get(alice).roleIds = [];
    expect((await economy.execute('shop.list', alice)).items[0]).to.include({
      purchased: false,
      owned: false,
      roleName: '상품 역할',
    });
    const rebought = await economy.execute('purchase', alice, {
      productId: replacement.id,
      version: replacement.version,
      key: 'rebuy',
    });
    expect(rebought.order.state).to.equal('completed');
    expect(rebought.order.id).not.to.equal(result.order.id);
    expect(store.profile(guildId, alice).xp).to.equal(9800);
    expect(roleCalls).to.deep.equal([
      [alice, roleId],
      [alice, roleId],
    ]);
    expect((await economy.execute('shop.list', alice)).items[0]).to.include({
      purchased: true,
      owned: true,
    });
    await rejects(
      economy.execute('purchase', alice, {
        productId: replacement.id,
        version: replacement.version,
        key: 'already-has-role',
      }),
      'ROLE_OWNED',
    );
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_orders').get().n,
    ).to.equal(2);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_entitlements').get()
        .n,
    ).to.equal(1);
  });

  it('reports completion for any role holder and names roles with one cached lookup per shop page', async () => {
    const { product: saved } = await product();
    members.get(bob).roleIds = [roleId];
    const original = discord.roles;
    const options = [];
    discord.roles = async (option) => {
      options.push(option);
      return original();
    };
    expect((await economy.execute('shop.list', bob)).items[0]).to.include({
      purchased: true,
      owned: true,
      roleName: '상품 역할',
    });
    expect(options).to.deep.equal([{ cached: true }]);
    roles[0].name = '변경된 역할 이름';
    expect(
      (await economy.execute('shop.list', bob)).items[0].roleName,
    ).to.equal('변경된 역할 이름');
    await rejects(
      economy.execute('purchase', bob, {
        productId: saved.id,
        version: 1,
        key: 'external-role',
      }),
      'ROLE_OWNED',
    );
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_orders').get().n,
    ).to.equal(0);
    roles.length = 0;
    expect(
      (await economy.execute('shop.list', alice)).items[0].roleName,
    ).to.equal(null);
    await rejects(
      economy.execute('purchase', alice, {
        productId: saved.id,
        version: 1,
        key: 'deleted-role',
      }),
      'UNSAFE_ROLE',
    );
    discord.roles = async () => {
      throw new Error('role lookup failed');
    };
    await rejects(economy.execute('shop.list', alice), 'role lookup failed');
  });

  it('rechecks current role ownership immediately before charging instead of trusting the earlier shop view', async () => {
    await credit(alice);
    const { product: saved } = await product();
    expect((await economy.execute('shop.list', alice)).items[0].owned).to.equal(
      false,
    );
    const original = discord.roles;
    discord.roles = async (options) => {
      expect(options).to.equal(undefined);
      members.get(alice).roleIds = [roleId];
      return original();
    };
    await rejects(
      economy.execute('purchase', alice, {
        productId: saved.id,
        version: 1,
        key: 'late-role-grant',
      }),
      'ROLE_OWNED',
    );
    expect(store.profile(guildId, alice).xp).to.equal(10000);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_orders').get().n,
    ).to.equal(0);
  });

  it('allows a new purchase after rejoining without a role and preserves history and duplicate protection', async () => {
    await credit(alice);
    const { product: saved } = await product();
    const first = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: 1,
      key: 'first-generation',
    });
    store.leave(guildId, alice, now);
    store.activate(guildId, alice, now + 1, 2);
    members.get(alice).joinedAt = 2;
    members.get(alice).roleIds = [];
    await credit(alice);
    expect(
      (await economy.execute('shop.list', alice)).items[0].purchased,
    ).to.equal(false);
    const second = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: 1,
      key: 'second-generation',
    });
    expect(second.order.state).to.equal('completed');
    expect(second.order.id).not.to.equal(first.order.id);
    expect(store.profile(guildId, alice).xp).to.equal(9900);
    expect((await economy.execute('orders.list', alice)).items).to.have.length(
      2,
    );
  });

  it('blocks concurrent repurchases while delivery is pending and does not reuse old completion keys', async () => {
    await credit(alice);
    const { product: saved } = await product();
    const original = {
      productId: saved.id,
      version: 1,
      key: 'original-purchase',
    };
    const first = await economy.execute('purchase', alice, original);
    members.get(alice).roleIds = [];
    const replay = await economy.execute('purchase', alice, original);
    expect(replay.order.id).to.equal(first.order.id);
    expect(store.profile(guildId, alice).xp).to.equal(9900);
    expect(roleCalls).to.have.length(1);
    discord.addRole = async () => {};
    const retry = { productId: saved.id, version: 1, key: 'new-purchase' };
    const pending = await economy.execute('purchase', alice, retry);
    expect(pending.order.state).to.equal('pending');
    expect((await economy.execute('shop.list', alice)).items[0]).to.include({
      purchased: false,
      owned: false,
      pending: true,
    });
    await rejects(
      economy.execute('purchase', alice, {
        ...retry,
        key: 'another-purchase',
      }),
      'ORDER_PENDING',
    );
    await economy.execute('purchase', alice, retry);
    expect(store.profile(guildId, alice).xp).to.equal(9800);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_orders').get().n,
    ).to.equal(2);
  });

  it('prevents dangerous/delegated role sales and inverse delegation conflicts atomically', async () => {
    roles[0].dangerous = true;
    await rejects(product(), 'UNSAFE_ROLE');
    roles[0].dangerous = false;
    await product();
    await rejects(
      economy.execute('settings.update', owner, {
        section: 'casinoban',
        version: 0,
        patch: { adminRoleIds: [roleId] },
      }),
      'ADMIN_ROLE_PRODUCT',
    );
    await rejects(
      economy.execute('settings.update', owner, {
        section: 'access',
        version: 0,
        patch: { adminRoles: { [roleId]: ['xp.adjust'] } },
      }),
      'ADMIN_ROLE_PRODUCT',
    );
    await economy.execute('settings.update', owner, {
      section: 'access',
      version: 0,
      patch: { adminRoles: { [adminRoleId]: ['shop.manage'] } },
    });
    await rejects(product({ roleId: adminRoleId }), 'UNSAFE_ROLE');
    expect(store.settings(guildId, 'access').version).to.equal(1);
    roles[1].dangerous = true;
    roles[1].managed = true;
    roles[1].manageable = false;
    await economy.execute('settings.update', owner, {
      section: 'access',
      version: 1,
      patch: { adminRoles: { [adminRoleId]: ['xp.adjust'] } },
    });
    expect(store.settings(guildId, 'access').version).to.equal(2);
    members.get(alice).roleIds.push(adminRoleId);
    await economy.execute('xp.adjust', alice, {
      userId: bob,
      amount: 1,
      operation: 'add',
      reason: '명시적 권한 위임',
      key: randomUUID(),
    });
    expect(store.profile(guildId, bob).xp).to.equal(1);
  });

  it('keeps owner-only policy, unions delegated permissions and rechecks revocation', async () => {
    await economy.execute('settings.update', owner, {
      section: 'access',
      version: 0,
      patch: { adminRoles: { [adminRoleId]: ['shop.manage', 'xp.adjust'] } },
    });
    members.get(alice).roleIds = [adminRoleId];
    await economy.execute('xp.adjust', alice, {
      userId: bob,
      amount: 1,
      operation: 'add',
      reason: '권한 있음',
      key: 'delegated',
    });
    await rejects(
      economy.execute('settings.update', alice, {
        section: 'access',
        version: 1,
        patch: { adminRoles: {} },
      }),
      'FORBIDDEN',
    );
    members.get(alice).roleIds = [];
    await rejects(
      economy.execute('xp.adjust', alice, {
        userId: bob,
        amount: 1,
        operation: 'add',
        reason: '권한 해제',
        key: 'revoked',
      }),
      'FORBIDDEN',
    );
    expect(canManage(owner, [], {}, 'xp.adjust')).to.equal(true);
    expect(
      canManage(
        alice,
        [roleId, adminRoleId],
        {
          adminRoles: {
            [roleId]: ['attendance.manage'],
            [adminRoleId]: ['xp.adjust'],
          },
        },
        'xp.adjust',
      ),
    ).to.equal(true);
  });

  it('reserves product roles even when either product is disabled, without blocking same-product edits', async () => {
    const { product: saved } = await product();
    for (const enabled of [true, false]) {
      await rejects(product({ enabled }), 'DUPLICATE_ROLE');
    }
    await product({ enabled: false }, { id: saved.id, version: 1 });
    for (const enabled of [true, false]) {
      await rejects(product({ enabled }), 'DUPLICATE_ROLE');
    }
    const edited = await product(
      { enabled: false, title: '수정한 상품' },
      { id: saved.id, version: 2 },
    );
    expect(edited.product).to.include({
      id: saved.id,
      version: 3,
      roleId,
      enabled: false,
      title: '수정한 상품',
    });
    const other = await product({ roleId: adminRoleId, enabled: false });
    await rejects(
      product({ roleId, enabled: false }, { id: other.product.id, version: 1 }),
      'DUPLICATE_ROLE',
    );
    expect(
      store.database
        .prepare('SELECT role_id, version FROM xp_products WHERE id = ?')
        .get(other.product.id),
    ).to.include({ role_id: adminRoleId, version: 1 });
    const otherGuild = '666666666666666666';
    store.activate(otherGuild, owner, now, 1);
    const otherEconomy = new XpEconomy(store, {
      guildId: otherGuild,
      discord,
      clock: () => now,
    });
    try {
      const result = await otherEconomy.execute('products.save', owner, {
        version: 0,
        product: {
          title: saved.title,
          description: saved.description,
          roleId,
          priceXp: saved.priceXp,
          enabled: false,
          sortOrder: saved.sortOrder,
          categoryId: saved.categoryId,
        },
      });
      expect(result.product.roleId).to.equal(roleId);
    } finally {
      await otherEconomy.close();
    }
  });

  it('rejects concurrent new products for one role atomically, including disabled products', async () => {
    const results = await Promise.allSettled([
      product({ enabled: false }, { key: 'first-product' }),
      product({ enabled: false }, { key: 'second-product' }),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).to.have.length(1);
    expect(
      results.find((result) => result.status === 'rejected').reason.code,
    ).to.equal('DUPLICATE_ROLE');
    for (const table of ['xp_products', 'xp_requests', 'xp_audit']) {
      expect(
        store.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
      ).to.equal(1);
    }
  });

  it('preserves edits of legacy duplicate-role products without allowing new registrations or simultaneous activation', async () => {
    const { product: saved } = await product();
    const legacyId = String(
      store.database
        .prepare(
          'INSERT INTO xp_products (guild_id, version, title, description, role_id, price_xp, enabled, sort_order, updated_at) VALUES (?, 1, ?, ?, ?, 100, 0, 0, ?)',
        )
        .run(guildId, '이전 비활성 상품', '', roleId, now).lastInsertRowid,
    );
    await product({ title: '현재 상품 수정' }, { id: saved.id, version: 1 });
    await product(
      { title: '이전 상품 수정', enabled: false },
      { id: legacyId, version: 1 },
    );
    await rejects(product(), 'DUPLICATE_ROLE');
    await rejects(product({ enabled: false }), 'DUPLICATE_ROLE');
    await rejects(product({}, { id: legacyId, version: 2 }), 'DUPLICATE_ROLE');
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_products').get().n,
    ).to.equal(2);
  });

  it('does not double charge concurrent purchases or duplicate product creation retries', async () => {
    await credit(alice);
    const first = await product({}, { key: 'create-once' });
    const duplicate = await product({}, { key: 'create-once' });
    expect(duplicate).to.deep.equal(first);
    const input = {
      productId: first.product.id,
      version: 1,
      key: 'same-button',
    };
    const [a, b] = await Promise.all([
      economy.execute('purchase', alice, input),
      economy.execute('purchase', alice, input),
    ]);
    expect(a.order.id).to.equal(b.order.id);
    expect(roleCalls).to.have.length(1);
    expect(store.profile(guildId, alice).xp).to.equal(9900);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_products').get().n,
    ).to.equal(1);
  });

  it('verifies actual role state when the delivery response is lost', async () => {
    await credit(alice);
    const { product: saved } = await product();
    discord.addRole = async (id, role) => {
      members.get(id).roleIds.push(role);
      throw new Error('response lost');
    };
    expect(
      (
        await economy.execute('purchase', alice, {
          productId: saved.id,
          version: 1,
          key: 'lost',
        })
      ).order.state,
    ).to.equal('completed');
    expect(store.profile(guildId, alice).xp).to.equal(9900);
  });

  it('stops automatic role delivery after exactly three failed verified attempts', async () => {
    await credit(alice);
    const { product: saved } = await product();
    discord.addRole = async () => {
      roleCalls.push('attempt');
      throw new Error('network');
    };
    const first = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: 1,
      key: 'failed',
    });
    expect(first.order).to.include({ state: 'pending', attempts: 1 });
    for (let index = 0; index < 5; index += 1) {
      now += 100000;
      await economy.tick();
    }
    expect(economy.order(first.order.id)).to.include({
      state: 'review',
      attempts: 3,
    });
    expect(roleCalls).to.have.length(3);
    expect(store.profile(guildId, alice).xp).to.equal(9900);
    const refunded = await economy.execute('order.review', owner, {
      id: first.order.id,
      action: 'refund',
      key: 'refund',
    });
    expect(refunded.order).to.include({ state: 'refunded', refundXp: 100 });
    await economy.execute('order.review', owner, {
      id: first.order.id,
      action: 'refund',
      key: 'refund',
    });
    expect(store.profile(guildId, alice).xp).to.equal(10000);
  });

  it('routes unverifiable results to review, then allows state-verified manual completion', async () => {
    await credit(alice);
    const { product: saved } = await product();
    const original = discord.member;
    let verifying = false;
    discord.addRole = async (id, role) => {
      members.get(id).roleIds.push(role);
      verifying = true;
    };
    discord.member = async (id) => {
      if (verifying && id === alice) throw new Error('read unavailable');
      return original(id);
    };
    const result = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: 1,
      key: 'unknown',
    });
    expect(result.order.state).to.equal('review');
    verifying = false;
    await rejects(
      economy.execute('order.review', owner, {
        id: result.order.id,
        action: 'refund',
        key: 'no-refund',
      }),
      'ROLE_ALREADY_GRANTED',
    );
    expect(
      (
        await economy.execute('order.review', owner, {
          id: result.order.id,
          action: 'complete',
          key: 'manual',
        })
      ).order.state,
    ).to.equal('completed');
  });

  it('never retries stale generations, and forfeits refunds after balance reset', async () => {
    await credit(alice);
    const { product: saved } = await product();
    discord.addRole = async () => {
      throw new Error('network');
    };
    const result = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: 1,
      key: 'old-order',
    });
    store.leave(guildId, alice, now);
    members.delete(alice);
    now += 100000;
    await economy.tick();
    expect(economy.order(result.order.id).state).to.equal('review');
    const refunded = await economy.execute('order.review', owner, {
      id: result.order.id,
      action: 'refund',
      key: 'old-refund',
    });
    expect(refunded.order).to.include({
      state: 'refund_forfeited',
      refundXp: 0,
    });
    expect(store.profile(guildId, alice).xp).to.equal(0);
    expect(store.member(guildId, alice).active).to.equal(0);
  });

  it('refunds preserved balances while keeping departed users inactive', async () => {
    await economy.execute('settings.update', owner, {
      section: 'lifecycle',
      version: 0,
      patch: { resetOnLeave: false },
    });
    await credit(alice);
    const { product: saved } = await product();
    discord.addRole = async () => {
      throw new Error('network');
    };
    const result = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: 1,
      key: 'preserve',
    });
    store.leave(guildId, alice, now);
    members.delete(alice);
    now += 100000;
    await economy.tick();
    expect(
      (
        await economy.execute('order.review', owner, {
          id: result.order.id,
          action: 'refund',
          key: 'preserve-refund',
        })
      ).order.state,
    ).to.equal('refunded');
    expect(store.profile(guildId, alice).xp).to.equal(10000);
    expect(store.member(guildId, alice).active).to.equal(0);
  });

  it('rolls back purchase debit, role lock and order if the ledger fails', async () => {
    await credit(alice);
    const { product: saved } = await product();
    store.database.exec(
      "CREATE TRIGGER reject_purchase BEFORE INSERT ON xp_ledger WHEN NEW.kind = 'purchase' BEGIN SELECT RAISE(ABORT, 'purchase failure'); END;",
    );
    await rejects(
      economy.execute('purchase', alice, {
        productId: saved.id,
        version: 1,
        key: 'atomic-buy',
      }),
      'purchase failure',
    );
    expect(store.profile(guildId, alice).xp).to.equal(10000);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_orders').get().n,
    ).to.equal(0);
    expect(
      (await economy.execute('shop.list', alice)).items[0].roleLocked,
    ).to.equal(false);
    expect(roleCalls).to.have.length(0);
  });

  it('snapshots game results/settings and settles exactly once across retries', async () => {
    await credit(alice);
    economy.rng = () => 8000;
    const input = { game: 'wheel', amount: 1, key: 'round' };
    const result = await economy.execute('game.play', alice, input);
    expect(result).to.include({
      payoutMilli: 2000,
      payoutXp: 2,
      rtp: 94,
      settingsVersion: 0,
    });
    expect(await economy.execute('game.play', alice, input)).to.deep.equal(
      result,
    );
    expect(store.member(guildId, alice).xp_milli).to.equal(10001000);
    await rejects(
      economy.execute('game.play', alice, { ...input, choice: 'even' }),
      'TRANSACTION_CONFLICT',
    );
    await economy.execute('game.play', alice, { ...input, key: 'next-round' });
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(2);
    expect(store.stats(guildId, alice, 1, now).earnedXp).to.equal(0);
  });

  it('settles the lemon-cherry-cherry pair once with integer XP and retains its match count', async () => {
    await credit(alice);
    const tickets = [6000, 0, 0];
    economy.rng = () => tickets.shift();
    const input = { game: 'slots', amount: 1000, key: 'paid-cherry-pair' };
    const result = await economy.execute('game.play', alice, input);
    expect(result).to.include({
      outcome: 'cherry',
      matchCount: 2,
      payoutXp: 500,
      netXp: -500,
    });
    expect(result.reels).to.deep.equal(['lemon', 'cherry', 'cherry']);
    expect(store.member(guildId, alice).xp_milli).to.equal(9500000);
    const row = store.database
      .prepare('SELECT snapshot_json FROM xp_game_rounds WHERE id = ?')
      .get(result.id);
    expect(JSON.parse(row.snapshot_json).matchCount).to.equal(2);
    expect(await economy.execute('game.play', alice, input)).to.deep.equal(
      result,
    );
    expect(store.member(guildId, alice).xp_milli).to.equal(9500000);
    expect(tickets).to.have.length(0);
  });

  for (const { game, tickets, expectedXp, level } of [
    { game: 'slots', tickets: [0, 0, 0], expectedXp: 1600, level: 6 },
    { game: 'slots', tickets: [0, 6000, 9999], expectedXp: 0, level: 0 },
    { game: 'wheel', tickets: [8000], expectedXp: 1880, level: 7 },
    { game: 'wheel', tickets: [0], expectedXp: 0, level: 0 },
  ])
    it(`keeps actual XP, levels, records, receipts and nicknames unchanged throughout ${game} animation before ${expectedXp} XP`, async () => {
      await credit(alice, 1000);
      await enableNicknames();
      for (let index = 0; index < 5; index += 1) await economy.tick();
      const before = store.profile(guildId, alice);
      const nickname = members.get(alice).nickname;
      const ledgerCount = store.database
        .prepare('SELECT COUNT(*) n FROM xp_ledger')
        .get().n;
      const input = { game, amount: 1000, key: `reveal-${game}` };
      let drawn = 0;
      const draws = [...tickets];
      economy.rng = () => {
        drawn += 1;
        return draws.shift();
      };
      const result = await economy.execute(
        'game.play',
        alice,
        input,
        async (preview, signal, reveal) => {
          expect(signal.aborted).to.equal(false);
          expect(preview.game).to.equal(game);
          expect(store.profile(guildId, alice)).to.deep.equal(before);
          expect(
            store.database.prepare('SELECT COUNT(*) n FROM xp_ledger').get().n,
          ).to.equal(ledgerCount);
          expect(store.gameRecords(guildId, alice).total.roundCount).to.equal(
            0,
          );
          expect(
            store.database
              .prepare(
                "SELECT COUNT(*) n FROM xp_requests WHERE action='game.play'",
              )
              .get().n,
          ).to.equal(0);
          await economy.tick();
          expect(members.get(alice).nickname).to.equal(nickname);
          const settled = reveal();
          expect(reveal()).to.deep.equal(settled);
          expect(store.profile(guildId, alice).xp).to.equal(expectedXp);
          expect(store.gameRecords(guildId, alice).total.roundCount).to.equal(
            1,
          );
          const job = store.database
            .prepare(
              "SELECT * FROM xp_jobs WHERE user_id=? AND state='pending' ORDER BY id DESC LIMIT 1",
            )
            .get(alice);
          expect(job.attempts).to.equal(0);
          await economy.tick();
          expect(members.get(alice).nickname).to.equal(nickname);
          expect(
            store.database
              .prepare('SELECT attempts FROM xp_jobs WHERE id=?')
              .get(job.id).attempts,
          ).to.equal(0);
        },
      );
      expect(store.gameReservations.size).to.equal(0);
      await economy.tick();
      expect(members.get(alice).nickname).to.match(
        new RegExp(`^\\[lv\\.${level}\\] `),
      );
      const calls = drawn;
      expect(await economy.execute('game.play', alice, input)).to.deep.equal(
        result,
      );
      expect(drawn).to.equal(calls);
      expect(store.gameRecords(guildId, alice).total.roundCount).to.equal(1);
    });

  it('reserves the unspent stake across gifts, purchases and administrative removals while preserving concurrent earned XP', async () => {
    await credit(alice, 1000);
    const { product: item } = await product();
    const result = await economy.execute(
      'game.play',
      alice,
      {
        game: 'wheel',
        amount: 1000,
        key: 'reserved-stake',
      },
      async (_preview, _signal, reveal) => {
        expect(store.member(guildId, alice).xp_milli).to.equal(1000000);
        await rejects(
          economy.execute('gift.send', alice, {
            userId: bob,
            amount: 1,
            key: 'cannot-gift-reserved',
          }),
          'GAME_FUNDS_RESERVED',
        );
        await rejects(
          economy.execute('xp.adjust', owner, {
            userId: alice,
            amount: 1,
            operation: 'remove',
            reason: '시험',
            key: 'cannot-remove-reserved',
          }),
          'GAME_FUNDS_RESERVED',
        );
        await rejects(
          economy.execute('purchase', alice, {
            productId: item.id,
            version: item.version,
            key: 'cannot-purchase-reserved',
          }),
          'GAME_FUNDS_RESERVED',
        );
        await credit(alice, 20);
        const settled = reveal();
        expect(settled.profile.xp).to.equal(20);
      },
    );
    expect(result.profile.xp).to.equal(20);
    expect(store.profile(guildId, bob).xp).to.equal(0);
    expect(roleCalls).to.deep.equal([]);
    expect(store.gameReservations.size).to.equal(0);
  });

  it('cancels an unrevealed failed presentation without writing a wager, payout or receipt and releases the stake', async () => {
    await credit(alice, 1000);
    const input = { game: 'slots', amount: 1000, key: 'unrevealed-failure' };
    await rejects(
      economy.execute('game.play', alice, input, async () => {
        throw new XpError('DISCORD_UNAVAILABLE');
      }),
      'DISCORD_UNAVAILABLE',
    );
    expect(store.profile(guildId, alice).xp).to.equal(1000);
    expect(store.gameRecords(guildId, alice).total.roundCount).to.equal(0);
    expect(
      store.database
        .prepare("SELECT COUNT(*) n FROM xp_requests WHERE action='game.play'")
        .get().n,
    ).to.equal(0);
    expect(store.gameReservations.size).to.equal(0);
    expect(
      (await economy.execute('game.play', alice, input)).profile.xp,
    ).to.equal(1600);
  });

  it('protects payout headroom against concurrent incoming gifts without changing the displayed wallet during animation', async () => {
    await credit(bob, 1000);
    store.transaction(() =>
      store.applyXp(guildId, alice, maximumMilli - 6000, {
        key: 'near-maximum',
        kind: 'adjust',
        timestamp: now,
      }),
    );
    await economy.execute(
      'game.play',
      alice,
      {
        game: 'slots',
        amount: 10,
        key: 'reserved-payout-headroom',
      },
      async (_preview, _signal, reveal) => {
        expect(store.member(guildId, alice).xp_milli).to.equal(
          maximumMilli - 6000,
        );
        await rejects(
          economy.execute('gift.send', bob, {
            userId: alice,
            amount: 1,
            key: 'cannot-overfill-payout',
          }),
          'INVALID_BALANCE',
        );
        expect(store.profile(guildId, bob).xp).to.equal(1000);
        reveal();
      },
    );
    expect(store.member(guildId, alice).xp_milli).to.equal(maximumMilli);
    expect(store.gameReservations.size).to.equal(0);
  });

  it('cancels an uncommitted animation on shutdown and rejects its late reveal without charging XP', async () => {
    await credit(alice, 1000);
    let resume, started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    const running = economy.execute(
      'game.play',
      alice,
      {
        game: 'slots',
        amount: 1000,
        key: 'shutdown-before-reveal',
      },
      async (_preview, signal) => {
        started();
        await new Promise((resolve) => {
          resume = resolve;
        });
        expect(signal.aborted).to.equal(true);
      },
    );
    await ready;
    await economy.close();
    expect(store.gameReservations.size).to.equal(0);
    resume();
    await rejects(running, 'UNAVAILABLE');
    expect(store.profile(guildId, alice).xp).to.equal(1000);
    expect(store.gameRecords(guildId, alice).total.roundCount).to.equal(0);
  });

  it('defers a nickname job already fetching a member when animation starts without consuming retry attempts', async () => {
    await credit(owner, 1000);
    await enableNicknames();
    let resumeNickname, started, finishGame;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    const member = discord.member;
    discord.member = async (id) => {
      discord.member = member;
      return new Promise((resolve) => {
        resumeNickname = () => resolve(structuredClone(members.get(id)));
      });
    };
    const job = store.claimJob(guildId, now);
    const runningNickname = economy.runNickname(job);
    await credit(alice, 1000);
    const runningGame = economy.execute(
      'game.play',
      job.user_id,
      {
        game: 'slots',
        amount: 10,
        key: 'nickname-lookup-race',
      },
      async () => {
        started();
        await new Promise((resolve) => {
          finishGame = resolve;
        });
      },
    );
    await ready;
    resumeNickname();
    await runningNickname;
    expect(
      store.database
        .prepare('SELECT state,attempts FROM xp_jobs WHERE id=?')
        .get(job.id),
    ).to.include({ state: 'pending', attempts: job.attempts - 1 });
    expect(nicknameCalls).to.deep.equal([]);
    finishGame();
    await runningGame;
  });

  it('does not settle a prepared result after a reset or leave/rejoin and never resurrects the old balance', async () => {
    for (const leave of [false, true]) {
      await credit(alice, 1000);
      await rejects(
        economy.execute(
          'game.play',
          alice,
          {
            game: 'slots',
            amount: 1000,
            key: `reset-before-reveal-${leave}`,
          },
          async () => {
            if (leave) {
              store.leave(guildId, alice, now);
              store.activate(guildId, alice, now, 2);
              members.get(alice).joinedAt = 2;
            } else
              store.transaction(() =>
                store.resetBalance(guildId, alice, now, 'test'),
              );
          },
        ),
        'STALE_MEMBER',
      );
      expect(store.profile(guildId, alice).xp).to.equal(0);
      expect(store.gameRecords(guildId, alice).total.roundCount).to.equal(0);
      expect(store.gameReservations.size).to.equal(0);
    }
  });

  it('retains the original drawn result and settings across edits during animation without rerolling at reveal', async () => {
    await credit(alice, 1000);
    let calls = 0;
    economy.rng = () => {
      calls += 1;
      return 8000;
    };
    const result = await economy.execute(
      'game.play',
      alice,
      {
        game: 'wheel',
        amount: 1000,
        key: 'immutable-prepared-result',
      },
      async (preview, _signal, reveal) => {
        expect(calls).to.equal(1);
        const image = gameReply(preview).files[0].attachment;
        const frames = [...preview.wheelFrames];
        preview.wheelFrames.fill('not-the-prepared-animation');
        const wheel = store.settings(guildId, 'games').value.wheel;
        wheel.enabled = false;
        await economy.execute('settings.update', owner, {
          section: 'games',
          patch: { wheel },
          version: 0,
        });
        const settled = reveal();
        expect(settled.id).not.to.equal(preview.id);
        expect(settled.wheelVisualSeed).to.equal(preview.wheelVisualSeed);
        expect(gameReply(settled).files[0].attachment).to.deep.equal(image);
        const snapshot = JSON.parse(
          store.database
            .prepare('SELECT snapshot_json FROM xp_game_rounds WHERE id = ?')
            .get(settled.id).snapshot_json,
        );
        expect(snapshot.wheelVisualSeed).to.equal(preview.wheelVisualSeed);
        expect(settled.settingsVersion).to.equal(0);
        expect(settled.payoutXp).to.equal(1880);
        expect(settled.wheelFrames).to.deep.equal(frames);
      },
    );
    expect(result.profile.xp).to.equal(1880);
    expect(calls).to.equal(1);
  });

  it('blocks all game types during one user presentation, allows other users, and releases immediately at completion', async () => {
    await credit(alice);
    await credit(bob);
    let finish, started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    const first = economy.execute(
      'game.play',
      alice,
      { game: 'slots', amount: 10, key: 'busy-slot' },
      async () => {
        started();
        await new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    await ready;
    for (const game of ['slots', 'wheel', 'oddEven', 'dice'])
      await rejects(
        economy.execute('game.play', alice, {
          game,
          amount: 10,
          choice: 'odd',
          key: `blocked-${game}`,
        }),
        'GAME_IN_PROGRESS',
      );
    await economy.execute('game.play', bob, {
      game: 'slots',
      amount: 10,
      key: 'other-user',
    });
    expect(store.profile(guildId, alice).xp).to.equal(10000);
    expect(economy.activeGames.size).to.equal(1);
    finish();
    await first;
    await economy.execute('game.play', alice, {
      game: 'slots',
      amount: 10,
      key: 'immediate-next',
    });
    expect(store.profile(guildId, alice).xp).to.equal(10012);
    expect(economy.activeGames.size).to.equal(0);
  });

  it('keeps PVP prompts private while sharing per-user game availability', async () => {
    await credit(alice);
    await credit(bob);
    discord.pvpChannel = async () => {};
    discord.pvpMessage = async () => ({ id: '999999999999999999' });
    const privately = async (interaction) => {
      const flags = [];
      const original = interaction.deferReply.bind(interaction);
      interaction.deferReply = async (reply) => {
        flags.push(reply.flags);
        await original(reply);
      };
      await handleXpInteraction(
        interaction,
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      expect(flags).to.deep.equal([64]);
      expect(interaction.responses.edited).to.have.length(1);
    };
    for (const game of ['oddEven']) {
      const interaction = shopInteraction();
      interaction.id = `private:${game}`;
      interaction.channelId = roleId;
      interaction.commandName = XP_KO.games[game].command;
      interaction.options = { getInteger: () => 1 };
      await privately(interaction);
    }
    const match = store.database
      .prepare(
        "SELECT id, round_index FROM xp_pvp_matches WHERE game='oddEven'",
      )
      .get();
    for (const [operation, actorId, choice] of [
      ['select', alice, 'odd'],
      ['join', bob, 'even'],
    ]) {
      const interaction = shopInteraction();
      interaction.id = `private:button:${operation}`;
      interaction.channelId = roleId;
      interaction.commandName = undefined;
      interaction.isChatInputCommand = () => false;
      interaction.isButton = () => true;
      interaction.user = { id: actorId, bot: false };
      interaction.customId = `xe:p:${operation}:${match.id}:${match.round_index}:${choice}`;
      await privately(interaction);
    }
    const diceInteraction = shopInteraction();
    diceInteraction.id = 'private:dice';
    diceInteraction.channelId = roleId;
    diceInteraction.commandName = XP_KO.games.dice.command;
    diceInteraction.options = { getInteger: () => 1 };
    await privately(diceInteraction);
    const diceMatch = store.database
      .prepare("SELECT id, round_index FROM xp_pvp_matches WHERE game='dice'")
      .get();
    expect(diceMatch).not.to.equal(undefined);
    await economy.execute('pvp.cancel', alice, {
      id: diceMatch.id,
      roundIndex: diceMatch.round_index,
      channelId: roleId,
      key: 'private:cancel-dice',
    });
    await economy.execute('game.play', alice, {
      game: 'slots',
      amount: 10,
      key: 'api-after-reply',
    });
    expect(economy.activeGames.size).to.equal(0);
  });

  it('expires a stalled guard at exactly ten seconds and prevents late completion from unlocking its replacement', async () => {
    await credit(alice);
    const timers = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    });
    let firstFinish, secondFinish, firstStarted, secondStarted, signal;
    const firstReady = new Promise((resolve) => {
      firstStarted = resolve;
    });
    const secondReady = new Promise((resolve) => {
      secondStarted = resolve;
    });
    try {
      const first = economy.execute(
        'game.play',
        alice,
        { game: 'slots', amount: 10, key: 'stalled-first' },
        async (_result, activeSignal) => {
          signal = activeSignal;
          firstStarted();
          await new Promise((resolve) => {
            firstFinish = resolve;
          });
        },
      );
      await firstReady;
      await timers.tickAsync(GAME_EXECUTION_TIMEOUT_MS - 1);
      await rejects(
        economy.execute('game.play', alice, {
          game: 'wheel',
          amount: 10,
          key: 'not-yet',
        }),
        'GAME_IN_PROGRESS',
      );
      await timers.tickAsync(1);
      expect(signal.aborted).to.equal(true);
      expect(economy.activeGames.size).to.equal(0);
      const second = economy.execute(
        'game.play',
        alice,
        { game: 'slots', amount: 10, key: 'replacement' },
        async () => {
          secondStarted();
          await new Promise((resolve) => {
            secondFinish = resolve;
          });
        },
      );
      await secondReady;
      firstFinish();
      await rejects(first, 'GAME_TIMEOUT');
      await rejects(
        economy.execute('game.play', alice, {
          game: 'wheel',
          amount: 10,
          key: 'still-busy',
        }),
        'GAME_IN_PROGRESS',
      );
      secondFinish();
      await second;
      expect(economy.activeGames.size).to.equal(0);
      expect(store.profile(guildId, alice).xp).to.equal(10006);
    } finally {
      firstFinish?.();
      secondFinish?.();
      timers.restore();
    }
  });

  it('does not settle expired member lookups or hold a failed game guard', async () => {
    await credit(alice);
    let finishLookup;
    const original = discord.member;
    discord.member = (id) =>
      id === alice
        ? new Promise((resolve) => {
            finishLookup = resolve;
          })
        : original(id);
    const old = economy.execute('game.play', alice, {
      game: 'slots',
      amount: 10,
      key: 'late-lookup',
    });
    now += GAME_EXECUTION_TIMEOUT_MS;
    discord.member = original;
    await economy.execute('game.play', alice, {
      game: 'slots',
      amount: 10,
      key: 'fresh-lookup',
    });
    finishLookup(human(alice));
    await rejects(old, 'GAME_TIMEOUT');
    expect(store.profile(guildId, alice).xp).to.equal(10006);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(1);
    await rejects(
      economy.execute('game.play', alice, {
        game: 'slots',
        amount: 999999,
        key: 'invalid-game',
      }),
      'INVALID_BET',
    );
    expect(economy.activeGames.size).to.equal(0);
    await economy.execute('game.play', alice, {
      game: 'slots',
      amount: 10,
      key: 'after-error',
    });
  });

  it('removes retired cooldown fields on read without rewriting legacy settings or changing saved probabilities', async () => {
    const legacy = defaultXpSettings('games');
    for (const config of Object.values(legacy)) config.cooldownSeconds = 60;
    const saved = JSON.stringify(legacy);
    store.database
      .prepare(
        'INSERT INTO xp_settings (guild_id, section, version, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(guildId, 'games', 3, saved, now, owner);
    const loaded = store.settings(guildId, 'games');
    expect(loaded.version).to.equal(3);
    for (const config of Object.values(loaded.value))
      expect(config).not.to.have.property('cooldownSeconds');
    expect(
      store.database
        .prepare("SELECT value_json FROM xp_settings WHERE section='games'")
        .get().value_json,
    ).to.equal(saved);
    expect(loaded.value.slots.outcomes).to.deep.equal(legacy.slots.outcomes);
    const next = await economy.execute('settings.update', owner, {
      section: 'games',
      version: 3,
      patch: { slots: { maxBetXp: 500 } },
    });
    expect(next.version).to.equal(4);
    for (const config of Object.values(next.value))
      expect(config).not.to.have.property('cooldownSeconds');
    await rejects(
      economy.execute('settings.update', owner, {
        section: 'games',
        version: 4,
        patch: { slots: { cooldownSeconds: 5 } },
      }),
      'INVALID_SETTINGS',
    );
  });

  it('enforces PVE game channels, roles, payout caps and atomic overdraft rejection', async () => {
    await credit(alice);
    await economy.execute('settings.update', owner, {
      section: 'games',
      version: 0,
      patch: {
        wheel: {
          allowedRoleIds: [roleId],
          allowedChannelIds: [adminRoleId],
          maxPayoutXp: 10,
        },
      },
    });
    const play = {
      game: 'wheel',
      amount: 1,
      channelId: adminRoleId,
      key: 'restricted',
    };
    await rejects(economy.execute('game.play', alice, play), 'GAME_RESTRICTED');
    members.get(alice).roleIds = [roleId];
    await rejects(
      economy.execute('game.play', alice, { ...play, channelId: roleId }),
      'GAME_RESTRICTED',
    );
    await rejects(
      economy.execute('game.play', alice, { ...play, amount: 2 }),
      'PAYOUT_LIMIT',
    );
    await rejects(
      economy.execute('game.play', bob, {
        game: 'slots',
        amount: 10,
        key: 'broke',
      }),
      'INVALID_BALANCE',
    );
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(0);
  });

  it('rejects the retired snapshot raffle actions', async () => {
    for (const action of ['raffle.preview', 'raffle.execute'])
      await rejects(economy.execute(action, owner, {}), 'INVALID_ACTION');
  });

  it('leaves nicknames unchanged by default across level changes until explicitly enabled', async () => {
    expect(defaultXpSettings('nickname').enabled).to.equal(false);
    members.get(alice).nickname = '[Lv.9] 기존 별명';
    members.get(bob).nickname = '[lv.7] 기존 별명';
    for (let index = 0; index < 3; index += 1) await economy.tick();
    await credit(alice, 1000);
    await economy.tick();
    expect(nicknameCalls).to.deep.equal([]);
    expect(members.get(alice).nickname).to.equal('[Lv.9] 기존 별명');
    expect(members.get(bob).nickname).to.equal('[lv.7] 기존 별명');
    await enableNicknames();
    for (let index = 0; index < 3; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal('[lv.5] 기존 별명');
  });

  it('preserves original names, limits Unicode code points and restores only applied prefixes', async () => {
    await enableNicknames();
    members.get(alice).nickname = '😀'.repeat(32);
    await economy.tick();
    await economy.tick();
    await economy.tick();
    expect(Array.from(members.get(alice).nickname)).to.have.length(32);
    expect(members.get(alice).nickname).to.match(/^\[lv\.0\] /);
    await credit(alice, 1000);
    now += 1000;
    await economy.tick();
    expect(members.get(alice).nickname).to.match(/^\[lv\.5\] /);
    expect(members.get(alice).nickname.match(/\[lv\./g)).to.have.length(1);
    await economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 1,
      patch: { enabled: false },
    });
    for (let index = 0; index < 5; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal('😀'.repeat(32));
    expect(members.get(bob).nickname).to.equal(null);
  });

  it('replaces retained and duplicated prefixes after a manual rename and restores the edited base on disable', async () => {
    await enableNicknames();
    await credit(alice, 1000);
    for (let index = 0; index < 5; index += 1) await economy.tick();
    for (const edited of ['[lv.5] 새 이름', '[lv.5] [lv.3] [Lv.2] 새 이름']) {
      const previous = structuredClone(members.get(alice));
      members.get(alice).nickname = edited;
      economy.memberUpdated(previous, structuredClone(members.get(alice)));
      await economy.tick();
      expect(members.get(alice).nickname).to.equal('[lv.5] 새 이름');
      const saved = store.database
        .prepare('SELECT * FROM xp_nicknames WHERE guild_id=? AND user_id=?')
        .get(guildId, alice);
      expect(saved.base_name).to.equal('새 이름');
      expect(saved.original_nickname).to.equal('새 이름');
    }
    await economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 1,
      patch: { enabled: false },
    });
    for (let index = 0; index < 5; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal('새 이름');
  });

  it('recognizes escaped custom templates and the previous applied prefix during offline renames and template replacement', async () => {
    await economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 0,
      patch: { enabled: true, template: '[L+({레벨})]' },
    });
    members.get(alice).nickname = '[L+(99)] 이름 [lv.7] 중간';
    for (let index = 0; index < 5; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal('[L+(0)] 이름 [lv.7] 중간');
    members.get(alice).nickname = '[L+(0)] 새 이름';
    await economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 1,
      patch: { template: '등급{레벨}' },
    });
    for (let index = 0; index < 5; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal('등급0 새 이름');
    await credit(alice, 1000);
    await economy.tick();
    expect(members.get(alice).nickname).to.equal('등급5 새 이름');
  });

  it('repairs previously saved duplicated bases without requiring a new nickname edit', async () => {
    await enableNicknames();
    for (let index = 0; index < 5; index += 1) await economy.tick();
    members.get(alice).nickname = '[lv.0] [lv.9] 중복';
    store.database
      .prepare(
        `
      UPDATE xp_nicknames SET base_name='[lv.9] 중복', original_nickname='[lv.9] 중복',
        applied_name='[lv.0] [lv.9] 중복', applied_prefix='[lv.0]'
      WHERE guild_id=? AND user_id=?
    `,
      )
      .run(guildId, alice);
    store.enqueueNickname(guildId, alice, now);
    await economy.tick();
    expect(members.get(alice).nickname).to.equal('[lv.0] 중복');
  });

  it('pauses nickname changes and restorations durably without advancing sweeps, then resumes', async () => {
    await enableNicknames();
    for (let index = 0; index < 3; index += 1) await economy.tick();
    const applied = members.get(alice).nickname;
    expect(applied).to.match(/^\[lv\.0\] /);
    await economy.close();
    economy = new XpEconomy(store, {
      guildId,
      discord,
      clock: () => now,
      nicknamePaused: true,
    });
    nicknameCalls.length = 0;
    await credit(alice, 1000);
    await economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 1,
      patch: { enabled: false },
    });
    const jobs = () =>
      store.database
        .prepare('SELECT id, state, attempts FROM xp_jobs ORDER BY id')
        .all();
    const pending = jobs();
    expect(pending.some((job) => job.state === 'pending')).to.equal(true);
    for (let index = 0; index < 5; index += 1) await economy.tick();
    expect(nicknameCalls).to.deep.equal([]);
    expect(members.get(alice).nickname).to.equal(applied);
    expect(jobs()).to.deep.equal(pending);
    expect(
      store.database
        .prepare(
          'SELECT active, after_user_id FROM xp_nickname_sweeps WHERE guild_id = ?',
        )
        .get(guildId),
    ).to.include({ active: 1, after_user_id: '' });
    await economy.close();
    economy = new XpEconomy(store, {
      guildId,
      discord,
      clock: () => now,
    });
    for (let index = 0; index < 5; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal(null);
    expect(nicknameCalls.length).to.be.greaterThan(0);
  });

  it('continues pending role delivery while nickname processing is paused', async () => {
    await economy.close();
    economy = new XpEconomy(store, {
      guildId,
      discord,
      clock: () => now,
      nicknamePaused: true,
    });
    await credit(alice);
    const { product: saved } = await product();
    const addRole = discord.addRole;
    discord.addRole = async () => {
      throw Object.assign(new Error('rate limited'), { retryAfter: 60000 });
    };
    const result = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: 1,
      key: 'paused-nickname-role',
    });
    expect(economy.order(result.order.id).state).to.equal('pending');
    discord.addRole = addRole;
    now += 60000;
    await economy.tick();
    expect(economy.order(result.order.id).state).to.equal('completed');
    expect(roleCalls).to.deep.equal([[alice, roleId]]);
    expect(nicknameCalls).to.deep.equal([]);
  });

  it('handles user renames, role exclusions, template replacement and ignores Gateway echoes', async () => {
    await enableNicknames();
    members.get(alice).nickname = '[lv.9] 원래이름';
    for (let index = 0; index < 3; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal('[lv.0] 원래이름');
    let previous = structuredClone(members.get(alice));
    members.get(alice).nickname = '새이름';
    economy.memberUpdated(previous, structuredClone(members.get(alice)));
    await economy.tick();
    expect(members.get(alice).nickname).to.equal('[lv.0] 새이름');
    previous = { ...structuredClone(members.get(alice)), nickname: '새이름' };
    const count = store.database
      .prepare('SELECT COUNT(*) AS n FROM xp_jobs')
      .get().n;
    economy.memberUpdated(previous, structuredClone(members.get(alice)));
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_jobs').get().n,
    ).to.equal(count);
    await economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 1,
      patch: { template: '등급{레벨}', excludedRoleIds: [roleId] },
    });
    members.get(alice).roleIds = [roleId];
    for (let index = 0; index < 4; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal('새이름');
    previous = structuredClone(members.get(alice));
    members.get(alice).roleIds = [];
    economy.memberUpdated(previous, structuredClone(members.get(alice)));
    await economy.tick();
    expect(members.get(alice).nickname).to.equal('등급0 새이름');
  });

  it('never queues or retries owner nickname changes through XP, sweeps, manual sync or restoration', async () => {
    members.get(owner).manageable = false;
    members.get(owner).nickname = 'owner-original';
    await enableNicknames();
    await credit(owner, 1000);
    const sync = await economy.execute('nickname.sync', owner, { after: bob });
    expect(sync.queued).to.equal(0);
    for (let index = 0; index < 5; index += 1) await economy.tick();
    await economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 1,
      patch: { enabled: false },
    });
    for (let index = 0; index < 5; index += 1) await economy.tick();
    expect(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_jobs WHERE user_id=? AND kind='nickname'",
        )
        .get(owner).n,
    ).to.equal(0);
    expect(nicknameCalls.some(([id]) => id === owner)).to.equal(false);
    expect(members.get(owner).nickname).to.equal('owner-original');
    expect(store.profile(guildId, owner).xp).to.equal(1000);
  });

  it('cancels legacy owner nickname work before fetching a member or touching a nickname', async () => {
    const member = store.member(guildId, owner);
    store.database
      .prepare("DELETE FROM xp_jobs WHERE user_id=? AND kind='nickname'")
      .run(owner);
    for (const state of ['pending', 'processing', 'review'])
      store.database
        .prepare(
          `INSERT INTO xp_jobs
        (guild_id,user_id,kind,generation,reset_version,state,available_at,created_at,attempts,error_code,claim_token,claimed_until)
        VALUES (?,?,'nickname',?,?,?,0,0,2,'NICKNAME_UNMANAGEABLE','old-claim',?)`,
        )
        .run(
          guildId,
          owner,
          member.generation,
          member.reset_version,
          state,
          now + 30000,
        );
    const claimed = store.database
      .prepare("SELECT * FROM xp_jobs WHERE user_id=? AND state='processing'")
      .get(owner);
    const trusted = sinon.spy(economy, 'trusted');
    try {
      await economy.runNickname(claimed);
      expect(trusted.callCount).to.equal(0);
      const jobs = store.database
        .prepare(
          "SELECT state,error_code,claim_token,claimed_until,attempts FROM xp_jobs WHERE user_id=? AND kind='nickname'",
        )
        .all(owner);
      expect(jobs).to.have.length(3);
      expect(
        jobs.every(
          (job) =>
            job.state === 'cancelled' &&
            job.error_code === null &&
            job.claim_token === null &&
            job.claimed_until === null &&
            job.attempts === 2,
        ),
      ).to.equal(true);
      expect(nicknameCalls).to.deep.equal([]);
      expect(
        store.database
          .prepare(
            "SELECT COUNT(*) AS n FROM xp_audit WHERE action='diagnostic.nickname'",
          )
          .get().n,
      ).to.equal(0);
    } finally {
      trusted.restore();
    }
  });

  it('still grants automatic level roles to the owner while excluding only nickname jobs', async () => {
    await economy.execute('settings.update', owner, {
      section: 'levelroles',
      version: 0,
      patch: {
        enabled: true,
        rules: [{ roleId, fromLevel: 0, removeLevel: null }],
      },
    });
    await credit(owner, 1000);
    for (let index = 0; index < 8; index += 1) await economy.tick();
    expect(members.get(owner).roleIds).to.include(roleId);
    expect(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_jobs WHERE user_id=? AND kind='nickname'",
        )
        .get(owner).n,
    ).to.equal(0);
    expect(store.profile(guildId, owner).xp).to.equal(1000);
  });

  it('cancels legacy owner review jobs while claiming another member nickname without consuming owner attempts', () => {
    const member = store.member(guildId, owner);
    for (const state of ['pending', 'review'])
      store.database
        .prepare(
          `INSERT INTO xp_jobs
        (guild_id,user_id,kind,generation,reset_version,state,available_at,created_at,attempts,error_code)
        VALUES (?,?,'nickname',?,?,?,0,0,2,'NICKNAME_UNMANAGEABLE')`,
        )
        .run(guildId, owner, member.generation, member.reset_version, state);
    const claimed = store.claimJob(guildId, now);
    expect(claimed.user_id).to.equal(alice);
    expect(
      store.database
        .prepare(
          "SELECT state,attempts FROM xp_jobs WHERE user_id=? AND kind='nickname'",
        )
        .all(owner),
    ).to.deep.equal([
      { state: 'cancelled', attempts: 2 },
      { state: 'cancelled', attempts: 2 },
    ]);
  });

  it('persists nickname failures without reverting XP and stops after three automatic attempts', async () => {
    await enableNicknames();
    members.get(alice).manageable = false;
    await credit(alice, 1000);
    for (let index = 0; index < 10; index += 1) {
      await economy.tick();
      now += 100000;
    }
    const row = store.database
      .prepare("SELECT * FROM xp_jobs WHERE user_id = ? AND state = 'review'")
      .get(alice);
    expect(row).to.include({
      attempts: 3,
      error_code: 'NICKNAME_UNMANAGEABLE',
    });
    expect(store.profile(guildId, alice).xp).to.equal(1000);
  });

  it('treats a cleared nickname as a real user rename rather than a null echo', async () => {
    await enableNicknames();
    members.get(alice).nickname = '기존 별명';
    for (let index = 0; index < 3; index += 1) await economy.tick();
    const previous = structuredClone(members.get(alice));
    members.get(alice).nickname = null;
    economy.memberUpdated(previous, structuredClone(members.get(alice)));
    await economy.tick();
    expect(members.get(alice).nickname).to.equal(
      `[lv.0] ${members.get(alice).displayName}`,
    );
    await economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 1,
      patch: { enabled: false },
    });
    for (let index = 0; index < 4; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal(null);
  });

  it('restores an applied-but-unacknowledged nickname and preserves offline renames', async () => {
    await enableNicknames();
    members.get(alice).nickname = '원래 별명';
    for (let index = 0; index < 3; index += 1) await economy.tick();
    await credit(alice, 1000);
    const set = discord.setNickname;
    discord.setNickname = async (id, value) => {
      await set(id, value);
      throw new Error('lost acknowledgement');
    };
    await economy.tick();
    expect(members.get(alice).nickname).to.equal('[lv.5] 원래 별명');
    discord.setNickname = set;
    now += 10000;
    await economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 1,
      patch: { enabled: false },
    });
    for (let index = 0; index < 4; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal('원래 별명');
    members.get(alice).nickname = '오프라인 변경';
    await economy.execute('settings.update', owner, {
      section: 'nickname',
      version: 2,
      patch: { enabled: true },
    });
    for (let index = 0; index < 4; index += 1) await economy.tick();
    expect(members.get(alice).nickname).to.equal('[lv.5] 오프라인 변경');
  });

  it('rejects retired Discord nickname commands and continuation buttons without queuing jobs', async () => {
    const executed = [];
    const stub = {
      execute: async (...args) => executed.push(args),
    };
    expect(isEconomyCommand('별명동기화')).to.equal(false);
    await rejects(
      economyReply(stub, {
        user: { id: owner },
        commandName: '별명동기화',
        options: {},
      }),
      'INVALID_ACTION',
    );
    await rejects(
      economyReply(stub, {
        user: { id: owner },
        customId: `xe:nick:${owner}:${Math.floor(Date.now() / 1000) + 600}:${alice}`,
      }),
      'INVALID_ACTION',
    );
    expect(executed).to.deep.equal([]);
  });

  it('continues a full nickname sync durably in <=50-member internal batches', async () => {
    await enableNicknames();
    for (let index = 0; index < 100; index += 1) {
      const id = String(700000000000000000n + BigInt(index));
      members.set(id, human(id));
      store.activate(guildId, id, now, 1);
    }
    store.database.prepare('DELETE FROM xp_jobs').run();
    const result = await economy.execute('nickname.sync', owner);
    expect(result).to.include({ queued: 50, scheduled: true });
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_jobs').get().n,
    ).to.equal(50);
    await economy.tick();
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_jobs').get().n,
    ).to.equal(100);
    await economy.tick();
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_jobs').get().n,
    ).to.equal(102);
    const status = await economy.execute('nickname.status', owner);
    expect(status.items).to.have.length(50);
    expect(status.sweep.active).to.equal(false);
    expect(status.counts).to.include({ completed: 2, pending: 100 });
  });

  it('honors provider retry delays for role delivery rather than retrying early', async () => {
    await credit(alice);
    const { product: saved } = await product();
    discord.addRole = async () => {
      roleCalls.push('rate');
      throw Object.assign(new Error('rate limited'), { retryAfter: 60000 });
    };
    const result = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: 1,
      key: 'rate',
    });
    expect(economy.order(result.order.id).available_at).to.equal(now + 60000);
    now += 59000;
    await economy.tick();
    expect(roleCalls).to.have.length(1);
    now += 1000;
    await economy.tick();
    expect(roleCalls).to.have.length(2);
  });

  it('rechecks delegated roles after provider reads and before committing mutations', async () => {
    await economy.execute('settings.update', owner, {
      section: 'access',
      version: 0,
      patch: { adminRoles: { [adminRoleId]: ['shop.manage'] } },
    });
    members.get(alice).roleIds = [adminRoleId];
    discord.roles = async () => {
      members.get(alice).roleIds = [];
      return roles;
    };
    await rejects(
      economy.execute('products.save', alice, {
        version: 0,
        product: {
          title: '권한 검사',
          description: '',
          roleId,
          priceXp: 1,
          enabled: true,
          sortOrder: 0,
          categoryId: 'default',
        },
      }),
      'FORBIDDEN',
    );
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_products').get().n,
    ).to.equal(0);
  });

  it('never completes or retries an old-generation role write after a rejoin during delivery', async () => {
    await credit(alice);
    const { product: saved } = await product();
    discord.addRole = async (id, role) => {
      store.leave(guildId, id, now);
      store.activate(guildId, id, now + 1, 2);
      members.get(id).joinedAt = 2;
      members.get(id).roleIds = [role];
    };
    const result = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: 1,
      key: 'cross-generation',
    });
    expect(result.order).to.include({
      state: 'review',
      errorCode: 'STALE_MEMBER',
    });
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_entitlements').get()
        .n,
    ).to.equal(0);
    await rejects(
      economy.execute('order.review', owner, {
        id: result.order.id,
        action: 'retry',
        key: 'no-reenable',
      }),
      'STALE_MEMBER',
    );
  });
  it('retains rewarded and zero-XP message replay evidence for 30 days and then expires it', () => {
    now = Date.now();
    store.message(guildId, alice, 'rewarded', now);
    store.message(guildId, alice, 'cooldown', now + 1);
    const before = store.member(guildId, alice);
    store.checkpoint(now + 8 * 86400000);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_messages').get().n,
    ).to.equal(2);
    expect(
      store.message(guildId, alice, 'rewarded', now + 9 * 86400000),
    ).to.equal(0);
    expect(
      store.message(guildId, alice, 'cooldown', now + 9 * 86400000),
    ).to.equal(0);
    expect(store.member(guildId, alice)).to.deep.equal(before);
    store.transaction(() =>
      store.applyXp(guildId, bob, 1000, {
        kind: 'adjust',
        key: 'new-anchor',
        timestamp: now + 31 * 86400000,
      }),
    );
    store.pruneHistory(now + 31 * 86400000);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_messages').get().n,
    ).to.equal(0);
    expect(
      store.message(guildId, alice, 'rewarded', now + 31 * 86400000 + 1),
    ).to.be.greaterThan(0);
  });

  it('keeps durable processing single-flight and suspends unavailable workers', async () => {
    let release, started;
    const entered = new Promise((resolve) => {
      started = resolve;
    });
    const original = discord.member;
    let blocked = true;
    discord.member = async (id) => {
      if (blocked) {
        blocked = false;
        await new Promise((resolve) => {
          release = resolve;
          started();
        });
      }
      return original(id);
    };
    const first = economy.tick();
    expect(economy.tick()).to.equal(first);
    await entered;
    release();
    await first;
    economy.isAvailable = () => false;
    await economy.tick();
    await rejects(economy.execute('shop.list', alice), 'UNAVAILABLE');
  });

  it('renders <=25-item Korean shop menus, confirmations and user-bound components without pings', async () => {
    await credit(alice);
    await product();
    const reply = await shopReply(economy, alice);
    expect(reply.allowedMentions).to.deep.equal({
      parse: [],
      repliedUser: false,
    });
  });

  it('rejects the removed purchase-review slash command without executing order management', async () => {
    expect(isEconomyCommand('구매관리')).to.equal(false);
    await rejects(
      economyReply(economy, {
        commandName: '구매관리',
        user: { id: owner },
        id: 'removed-review-command',
      }),
      'INVALID_ACTION',
    );
    expect(roleCalls).to.deep.equal([]);
  });

  for (const count of [0, 1, 25, 26, 43, 50, 51, 125, 126]) {
    it(`renders numbered page controls within Discord limits for ${count} eligible products`, async () => {
      seedBotMenu(count);
      const data = await economy.execute('shop.menu', alice);
      expect(data.pageNumber).to.equal(1);
      expect(data.pageCount).to.equal(Math.max(1, Math.ceil(count / 25)));
      const reply = await shopReply(economy, alice);
      const components = reply.components.flatMap((row) => row.components);
      const pages = components.filter((item) =>
        item.custom_id?.startsWith('xe:page:'),
      );
      expect(pages.map((item) => item.label)).to.deep.equal(
        count > 25
          ? Array.from({ length: Math.min(5, data.pageCount) }, (_, index) =>
              XP_KO.shopPageButton(index + 1),
            )
          : [],
      );
      if (pages.length) {
        expect(pages[0]).to.include({
          disabled: true,
          style: ButtonStyle.Primary,
        });
        expect(
          pages
            .slice(1)
            .every(
              (item) =>
                item.disabled === false && item.style === ButtonStyle.Secondary,
            ),
        ).to.equal(true);
      }
      expect(reply.components.length).to.be.at.most(5);
      expect(
        reply.components.every((row) => row.components.length <= 5),
      ).to.equal(true);
      expect(
        new Set(
          components
            .filter((item) => item.custom_id)
            .map((item) => item.custom_id),
        ).size,
      ).to.equal(components.filter((item) => item.custom_id).length);
      expect(JSON.stringify(reply)).not.to.include('묶음');
      if (count)
        expect(components.find((item) => item.options).options).to.have.length(
          Math.min(25, count),
        );
    });
  }

  it('jumps directly between numbered pages and preserves page 2 through selection, confirmation and cancellation', async () => {
    const rows = seedBotMenu(43);
    await credit(alice);
    const first = await shopReply(economy, alice);
    const page2 = first.components
      .flatMap((row) => row.components)
      .find((item) => item.label === XP_KO.shopPageButton(2));
    const second = await economyReply(economy, {
      customId: page2.custom_id,
      user: { id: alice },
    });
    const menu = second.components
      .flatMap((row) => row.components)
      .find((item) => item.options);
    expect(menu.options).to.have.length(18);
    expect(menu.options[0].value).to.equal(String(rows[25].id));
    const selected = await economyReply(economy, {
      customId: menu.custom_id,
      values: [String(rows[30].id)],
      user: { id: alice },
    });
    expect(
      selected.components[0].components[0].options.find(
        (item) => item.value === String(rows[30].id),
      ).default,
    ).to.equal(true);
    const buy = selected.components
      .flatMap((row) => row.components)
      .find((item) => item.label === XP_KO.buyButton);
    const confirmation = await economyReply(economy, {
      customId: buy.custom_id,
      user: { id: alice },
    });
    expect(confirmation.content).to.equal(XP_KO.confirmPurchase);
    const current = confirmation.components
      .flatMap((row) => row.components)
      .find((item) => item.label === XP_KO.shopPageButton(2));
    expect(current).to.include({ disabled: true, style: ButtonStyle.Primary });
    const cancel = confirmation.components
      .flatMap((row) => row.components)
      .find((item) => item.label === XP_KO.cancelButton);
    const cancelled = await economyReply(economy, {
      customId: cancel.custom_id,
      user: { id: alice },
    });
    expect(cancelled.components[0].components[0].options).to.have.length(18);
    const page1 = cancelled.components
      .flatMap((row) => row.components)
      .find((item) => item.label === XP_KO.shopPageButton(1));
    const returned = await economyReply(economy, {
      customId: page1.custom_id,
      user: { id: alice },
    });
    expect(returned.components[0].components[0].options[0].value).to.equal(
      String(rows[0].id),
    );
    expect(returned.components[0].components[0].options).to.have.length(25);
    expect(store.profile(guildId, alice).xp).to.equal(10000);
    expect(roleCalls).to.deep.equal([]);
  });

  for (const count of [1, 25, 26, 43, 126]) {
    it(`keeps every shop component ID unique through selection, confirmation and cancellation for ${count} products`, async () => {
      const rows = seedBotMenu(count);
      await credit(alice);
      for (const index of [
        ...new Set([0, Math.min(25, count - 1), count - 1]),
      ]) {
        const selected = await shopReply(economy, alice, {
          productId: String(rows[index].id),
        });
        const buy = selected.components
          .flatMap((row) => row.components)
          .find((item) => item.label === XP_KO.buyButton);
        const confirmation = await economyReply(economy, {
          customId: buy.custom_id,
          user: { id: alice },
        });
        const cancel = confirmation.components
          .flatMap((row) => row.components)
          .find((item) => item.label === XP_KO.cancelButton);
        const cancelled = await economyReply(economy, {
          customId: cancel.custom_id,
          user: { id: alice },
        });
        for (const reply of [selected, confirmation, cancelled]) {
          const ids = reply.components
            .flatMap((row) => row.components)
            .filter((item) => item.custom_id)
            .map((item) => item.custom_id);
          expect(
            new Set(ids).size,
            `Discord rejects duplicate custom_id in ${reply.content || 'shop menu'}`,
          ).to.equal(ids.length);
          expect(reply.components.length).to.be.at.most(5);
          expect(ids.every((id) => id.length <= 100)).to.equal(true);
        }
        expect(cancelled.components[0].components[0].options[0].value).to.equal(
          String(rows[Math.floor(index / 25) * 25].id),
        );
      }
      expect(store.profile(guildId, alice).xp).to.equal(10000);
      expect(roleCalls).to.deep.equal([]);
    });
  }

  it('accepts legacy page-action cancellation and keeps distinct cancel buttons bound to the original user and expiry', async () => {
    const rows = seedBotMenu(26);
    const confirmation = await shopReply(economy, alice, {
      productId: String(rows[25].id),
      confirm: true,
    });
    const cancel = confirmation.components
      .flatMap((row) => row.components)
      .find((item) => item.label === XP_KO.cancelButton);
    expect(cancel.custom_id).to.match(/^xe:cancel:/);
    const modern = await economyReply(economy, {
      customId: cancel.custom_id,
      user: { id: alice },
    });
    const legacy = await economyReply(economy, {
      customId: cancel.custom_id.replace('xe:cancel:', 'xe:page:'),
      user: { id: alice },
    });
    expect(legacy).to.deep.equal(modern);
    expect(
      (
        await economyReply(economy, {
          customId: cancel.custom_id,
          user: { id: bob },
        })
      ).content,
    ).to.equal(XP_KO.componentOtherUser);
    const expired = shopInteraction({
      customId: `xe:cancel:${alice}:1:p2`,
      message: {
        id: '777777777777777777',
        flags: new MessageFlagsBitField(MessageFlags.Ephemeral),
      },
    });
    await handleXpInteraction(
      expired,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(expired.responses.updated).to.equal(1);
    expect(expired.responses.deferred).to.deep.equal([]);
    expect(expired.responses.edited[0].content).to.equal(
      XP_KO.componentExpired,
    );
    expect(roleCalls).to.deep.equal([]);
  });

  it('keeps large page windows reachable and confirmation/cancel buttons within five-row limits', async () => {
    const rows = seedBotMenu(126);
    const first = await shopReply(economy, alice);
    const page5 = first.components
      .flatMap((row) => row.components)
      .find((item) => item.label === XP_KO.shopPageButton(5));
    const fifth = await economyReply(economy, {
      customId: page5.custom_id,
      user: { id: alice },
    });
    const page6 = fifth.components
      .flatMap((row) => row.components)
      .find((item) => item.label === XP_KO.shopPageButton(6));
    expect(page6.disabled).to.equal(false);
    const selected = await shopReply(economy, alice, {
      productId: String(rows[125].id),
      confirm: true,
    });
    const components = selected.components.flatMap((row) => row.components);
    expect(selected.components[0].components[0].options).to.have.length(1);
    expect(
      components.find((item) => item.label === XP_KO.shopPageButton(6))
        .disabled,
    ).to.equal(true);
    expect(
      components.filter((item) => item.label?.startsWith('페이지 ')),
    ).to.have.length(5);
    expect(
      components.find((item) => item.label === XP_KO.cancelButton).custom_id,
    ).to.match(/:p6$/);
    expect(selected.components.length).to.be.at.most(5);
    expect(
      selected.components.every((row) => row.components.length <= 5),
    ).to.equal(true);
  });

  it('clamps a stale numbered page to the last remaining page and rejects malformed page selectors', async () => {
    const rows = seedBotMenu(26);
    const oldCursor = (await economy.execute('shop.menu', alice)).nextCursor;
    members.get(alice).roleIds.push(rows[25].role_id);
    const last = await economy.execute('shop.menu', alice, { after: 'p2' });
    expect(last).to.include({ pageNumber: 1, pageCount: 1 });
    expect(last.items).to.have.length(25);
    expect(
      (await economy.execute('shop.menu', alice, { after: 'p1000000' })).items,
    ).to.deep.equal(last.items);
    for (const after of [oldCursor, `${rows[24].sort_order}.${rows[24].id}`]) {
      const legacy = await economy.execute('shop.menu', alice, { after });
      expect(legacy).to.include({ pageNumber: 1, pageCount: 1 });
      expect(legacy.items).to.deep.equal(last.items);
    }
    for (const after of ['p0', 'p-1', 'p1x', 'p1000001', 'p1.2']) {
      await rejects(
        economy.execute('shop.menu', alice, { after }),
        'INVALID_CURSOR',
      );
    }
    await rejects(
      economy.execute('shop.list', alice, { after: 'p2' }),
      'INVALID_CURSOR',
    );
  });

  it('shows only eligible dropdown products while retaining unaffordable options and detailed purchase restrictions', async () => {
    const saved = [];
    for (let index = 0; index < 8; index += 1) {
      const id = String(700000000000000000n + BigInt(index));
      roles.push({
        id,
        name: `역할 ${index}`,
        position: 20 - index,
        managed: false,
        dangerous: false,
        manageable: true,
      });
      saved.push(
        (
          await product({
            title: `상품 ${index}`,
            roleId: id,
            description: index ? '설명' : '첫 줄\n둘째 줄',
            priceXp: index ? 100 : 1000000000,
            enabled: index !== 7,
          })
        ).product,
      );
    }
    await credit(alice, 1000);
    members.get(alice).roleIds.push(saved[1].roleId);
    economy.nicknameRunning = true;
    const queued = await economy.execute('purchase', alice, {
      productId: saved[2].id,
      version: saved[2].version,
      key: 'pending-menu',
    });
    expect(queued.order.state).to.equal('pending');
    economy.nicknameRunning = false;
    roles.find((role) => role.id === saved[3].roleId).dangerous = true;
    roles.find((role) => role.id === saved[4].roleId).managed = true;
    roles.find((role) => role.id === saved[5].roleId).manageable = false;
    roles = roles.filter((role) => role.id !== saved[6].roleId);
    const reply = await shopReply(economy, alice);
    const options = reply.components[0].components[0].options;
    expect(options).to.have.length(1);
    expect(options[0]).to.include({
      value: saved[0].id,
      label: '상품 0 · 1,000,000,000xp',
      description: '첫 줄 둘째 줄',
    });
    const selected = await shopReply(economy, alice, {
      productId: saved[0].id,
    });
    expect(selected.embeds[0].title).to.equal(saved[0].title);
    expect(selected.embeds[0].description).to.include(
      `**${XP_KO.priceLabel}:** ${XP_KO.xpValue(saved[0].priceXp)}`,
    );
    expect(
      selected.components
        .flatMap((row) => row.components)
        .find((item) => item.label === XP_KO.buyButton).disabled,
    ).to.equal(true);
    for (const state of ['processing', 'review']) {
      store.database
        .prepare('UPDATE xp_orders SET state = ? WHERE id = ?')
        .run(state, queued.order.id);
      expect(
        (await economy.execute('shop.menu', alice)).items.map(
          (item) => item.id,
        ),
      ).to.deep.equal([saved[0].id]);
    }
    expect((await economy.execute('shop.list', alice)).items).to.have.length(7);
    members.get(alice).roleIds.push(saved[0].roleId);
    const empty = await shopReply(economy, alice);
    expect(empty.embeds[0].description).to.equal(
      `${XP_KO.shopNoAvailable}\n\n**보유 경험치:** 900 xp`,
    );
    expect(
      empty.components
        .flatMap((row) => row.components)
        .some((item) => item.options),
    ).to.equal(false);
    await economy.execute('settings.update', owner, {
      section: 'shop',
      version: 0,
      patch: { enabled: false },
    });
    expect((await shopReply(economy, alice)).embeds[0].description).to.equal(
      `${XP_KO.shopClosed}\n\n**보유 경험치:** 900 xp`,
    );
  });

  it('filters owned products before role pagination, handles vanished eligibility at page anchors and keeps all 51 remaining products reachable', async () => {
    const insert = store.database.prepare(
      'INSERT INTO xp_products (guild_id, version, title, description, role_id, price_xp, enabled, sort_order, updated_at) VALUES (?, 1, ?, ?, ?, 100, 1, ?, ?)',
    );
    for (let index = 0; index < 81; index += 1) {
      const id = String(710000000000000000n + BigInt(index));
      roles.push({
        id,
        name: `역할 ${index}`,
        position: 100 - index,
        managed: false,
        dangerous: false,
        manageable: true,
      });
      insert.run(guildId, `상품 ${index}`, '', id, 81 - index, now);
      if (index < 30) members.get(alice).roleIds.push(id);
    }
    const first = await economy.execute('shop.menu', alice);
    expect(first.items).to.have.length(25);
    expect(first.items[0].title).to.equal('상품 30');
    expect(first.items.at(-1).title).to.equal('상품 54');
    expect(first.nextCursor).to.match(/^r46\.710000000000000054\.55$/);
    expect(first.nextCursor.length).to.be.at.most(50);
    const anchor = first.items.at(-1);
    members.get(alice).roleIds.push(anchor.roleId);
    const second = await economy.execute('shop.menu', alice, {
      after: first.nextCursor,
    });
    const legacy = await economy.execute('shop.menu', alice, {
      after: `${anchor.sortOrder}.${anchor.id}`,
    });
    expect(legacy).to.deep.equal(second);
    expect(second.items).to.have.length(25);
    expect(second.items[0].title).to.equal('상품 55');
    const third = await economy.execute('shop.menu', alice, {
      after: second.nextCursor,
    });
    expect(third.items.map((item) => item.title)).to.deep.equal(['상품 80']);
    expect(third.nextCursor).to.equal(null);
    expect(
      new Set(
        [...first.items, ...second.items, ...third.items].map(
          (item) => item.id,
        ),
      ).size,
    ).to.equal(51);
    const web = await economy.execute('shop.list', alice);
    expect(web.items[0].title).to.equal('상품 80');
    const dropdown = await shopReply(economy, alice);
    expect(dropdown.components[0].components[0].options[0].label).to.equal(
      '상품 30 · 100xp',
    );
    expect(
      dropdown.components[0].components[0].options[0],
    ).not.to.have.property('description');
    expect(
      dropdown.components.every((row) =>
        row.components.every(
          (item) => !item.custom_id || item.custom_id.length <= 100,
        ),
      ),
    ).to.equal(true);
    for (const after of [
      'r-1.710000000000000000.1',
      'r1000001.710000000000000000.1',
      'r1.invalid.1',
      'r1.710000000000000000.0',
      'r1.710000000000000000.9999999999999999',
    ]) {
      await rejects(
        economy.execute('shop.menu', alice, { after }),
        'INVALID_CURSOR',
      );
    }
    await rejects(
      economy.execute('shop.list', alice, { after: first.nextCursor }),
      'INVALID_CURSOR',
    );
  });

  it('uses exact Discord snowflake tie ordering and reorders the bot menu when server roles move without changing web positions', async () => {
    const lowerId = '720000000000000001';
    const higherId = '720000000000000002';
    roles.push(
      ...[higherId, lowerId].map((id) => ({
        id,
        name: id,
        position: 10,
        managed: false,
        dangerous: false,
        manageable: true,
      })),
    );
    const first = (
      await product({ roleId: higherId, title: '웹 첫 상품', sortOrder: 0 })
    ).product;
    const second = (
      await product({ roleId: lowerId, title: '웹 둘째 상품', sortOrder: 1 })
    ).product;
    expect(
      (await economy.execute('shop.menu', alice)).items.map((item) => item.id),
    ).to.deep.equal([second.id, first.id]);
    roles.find((role) => role.id === higherId).position = 11;
    expect(
      (await economy.execute('shop.menu', alice)).items.map((item) => item.id),
    ).to.deep.equal([first.id, second.id]);
    expect(
      (await economy.execute('shop.list', alice)).items.map(
        (item) => item.sortOrder,
      ),
    ).to.deep.equal([0, 1]);
    roles.find((role) => role.id === higherId).position = undefined;
    await rejects(economy.execute('shop.menu', alice), 'INVALID_ROLE_POSITION');
  });

  it('registers and routes a dashboard command for ordinary members with a native URL button', async () => {
    expect(isEconomyCommand(XP_KO.dashboardCommand)).to.equal(true);
    let response;
    let acknowledged = false;
    const original = discord.member;
    discord.member = (id) => {
      expect(acknowledged).to.equal(true);
      return original(id);
    };
    await handleXpInteraction(
      {
        guildId,
        id: randomUUID(),
        commandName: XP_KO.dashboardCommand,
        user: { id: alice },
        isChatInputCommand: () => true,
        async deferReply() {
          acknowledged = true;
        },
        async editReply(value) {
          response = value;
        },
      },
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(response.content).to.equal(XP_KO.dashboardIntro);
    expect(response.components).to.have.length(1);
    expect(response.components[0].components[0]).to.include({
      style: ButtonStyle.Link,
      label: XP_KO.dashboardButton,
      url: 'https://dashboard.off-record-bot.workers.dev/',
    });
    expect(response.components[0].components[0]).not.to.have.property(
      'custom_id',
    );
    expect(response.allowedMentions.parse).to.deep.equal([]);
  });

  it('keeps a web shop URL button in empty, populated, selected and confirmation menus', async () => {
    const check = (reply) => {
      expect(reply.components.length).to.be.at.most(5);
      const links = reply.components
        .flatMap((item) => item.components)
        .filter((component) => component.style === ButtonStyle.Link);
      expect(links).to.have.length(1);
      expect(links[0]).to.include({
        label: XP_KO.webShopButton,
        url: `${readXpDashboardUrl()}#/shop`,
      });
      expect(links[0]).not.to.have.property('custom_id');
    };
    check(await shopReply(economy, alice));
    await credit(alice);
    await product();
    check(await shopReply(economy, alice));
    const selected = await shopReply(economy, alice, { productId: '1' });
    check(selected);
    const confirmation = await economyReply(economy, {
      customId: selected.components[1].components[0].custom_id,
      user: { id: alice },
    });
    check(confirmation);
    check(
      await economyReply(economy, {
        id: randomUUID(),
        customId: confirmation.components[1].components[0].custom_id,
        message: { id: '777777777777777777' },
        user: { id: alice },
      }),
    );
  });

  it('renders valid emoji-rich product descriptions within Discord UTF-16 menu limits', async () => {
    const music = '\u{1F3B5}';
    await product({ title: music.repeat(50), description: music.repeat(100) });
    const reply = await shopReply(economy, alice);
    const option = reply.components[0].components[0].options[0];
    expect(option.label.length).to.be.at.most(100);
    expect(option.label.isWellFormed()).to.equal(true);
    expect(option.label).to.match(/ · 100xp$/);
    expect(option.label).to.include(music);
    expect(option.description.length).to.be.at.most(100);
    expect(option.description.isWellFormed()).to.equal(true);
    expect(option.description).to.include(music);
  });

  it('preserves configured web ordering while ordering bot menus by server roles across 25-choice pages', async () => {
    for (let index = 0; index < 52; index += 1) {
      const id = String(600000000000000000n + BigInt(index));
      roles.push({
        id,
        name: String(index),
        position: 52 - index,
        dangerous: false,
        managed: false,
        manageable: true,
      });
      await product({
        title: `상품 ${index}`,
        roleId: id,
        sortOrder: 51 - index,
      });
    }
    const first = await economy.execute('shop.list', alice);
    expect(first.items).to.have.length(50);
    expect(first.items[0].title).to.equal('상품 51');
    const second = await economy.execute('shop.list', alice, {
      after: first.nextCursor,
    });
    expect(second.items.map((item) => item.title)).to.deep.equal([
      '상품 1',
      '상품 0',
    ]);
    const display = await shopReply(economy, alice);
    expect(display.components[0].components[0].options).to.have.length(25);
    expect(display.components[0].components[0].options[0].label).to.equal(
      '상품 0 · 100xp',
    );
    const next = await economyReply(economy, {
      customId: display.components
        .flatMap((row) => row.components)
        .find((item) => item.label === XP_KO.shopPageButton(2)).custom_id,
      user: { id: alice },
    });
    expect(next.components[0].components[0].options[0].label).to.equal(
      '상품 25 · 100xp',
    );
    expect(next.components[0].components[0].options).to.have.length(25);
  });

  it('manually retries reviewed role deliveries only for the original active generation', async () => {
    await credit(alice);
    const { product: saved } = await product();
    const grant = discord.addRole;
    discord.addRole = async () => {
      throw new Error('network');
    };
    const result = await economy.execute('purchase', alice, {
      productId: saved.id,
      version: 1,
      key: 'manual-retry',
    });
    for (let index = 0; index < 3; index += 1) {
      now += 100000;
      await economy.tick();
    }
    discord.addRole = grant;
    expect(
      (
        await economy.execute('order.review', owner, {
          id: result.order.id,
          action: 'retry',
          key: 'retry',
        })
      ).order,
    ).to.include({ state: 'completed', attempts: 1 });
    expect(store.profile(guildId, alice).xp).to.equal(9900);
    const { product: other } = await product({ roleId: adminRoleId });
    discord.addRole = async () => {
      throw new Error('network');
    };
    const old = await economy.execute('purchase', alice, {
      productId: other.id,
      version: 1,
      key: 'old-retry',
    });
    store.leave(guildId, alice, now);
    store.activate(guildId, alice, now + 1, 2);
    members.get(alice).joinedAt = 2;
    now += 100000;
    await economy.tick();
    await rejects(
      economy.execute('order.review', owner, {
        id: old.order.id,
        action: 'retry',
        key: 'stale-retry',
      }),
      'STALE_MEMBER',
    );
  });

  it('verifies absence and refunds a definitive role failure exactly once', async () => {
    await credit(alice);
    const { product: saved } = await product();
    discord.addRole = async () => {
      throw Object.assign(new Error('permission'), { code: 50013 });
    };
    const input = { productId: saved.id, version: 1, key: 'permanent' };
    const result = await economy.execute('purchase', alice, input);
    expect(result.order).to.include({ state: 'refunded', refundXp: 100 });
    expect(
      (await economy.execute('purchase', alice, input)).order.state,
    ).to.equal('refunded');
    expect(store.profile(guildId, alice).xp).to.equal(10000);
    expect(
      store.database
        .prepare("SELECT COUNT(*) AS n FROM xp_ledger WHERE kind = 'refund'")
        .get().n,
    ).to.equal(1);
    expect(
      (await economy.execute('shop.list', alice)).items[0].roleLocked,
    ).to.equal(true);
  });
  it('binds shop menus to the calling user and shows current details', async () => {
    await credit(alice);
    await product();
    const reply = await shopReply(economy, alice);
    const menu = reply.components[0].components[0];
    expect(menu.options).to.have.length(1);
    expect(menu.placeholder).to.equal(XP_KO.shopPlaceholder);
    expect(
      (
        await economyReply(economy, {
          customId: menu.custom_id,
          values: ['1'],
          user: { id: bob },
        })
      ).content,
    ).to.equal(XP_KO.componentOtherUser);
    const selected = await economyReply(economy, {
      customId: menu.custom_id,
      values: ['1'],
      user: { id: alice },
    });
    expect(selected.components[1].components[0].disabled).to.equal(false);
  });

  describe('Bounded attendance snapshots', () => {
    it('reuses rank work across profile/buttons and does not invalidate for unrelated local writes', () => {
      const store = new XpStore(':memory:');
      try {
        store.activate(guildId, alice, 0, 1);
        store.attendance(guildId, alice, 100000);
        const prepare = store.database.prepare.bind(store.database);
        let rankingQueries = 0;
        store.database.prepare = (sql) => {
          if (sql.includes('FROM ranked')) rankingQueries += 1;
          return prepare(sql);
        };
        expect(store.attendanceProfile(guildId, alice, 100000).total).to.equal(
          1,
        );
        const mutable = store.attendanceProfile(guildId, alice, 100000);
        mutable.total = 100;
        store.attendanceLeaderboard(guildId, 'total', 100000)[0].total = 500;
        expect(store.attendanceProfile(guildId, alice, 100000).total).to.equal(
          1,
        );
        store.activate(guildId, alice, 100001, 1);
        store.message(guildId, alice, 'cache-message', 100001);
        store.updateSettings(
          guildId,
          'attendance',
          { rewardXp: 1 },
          0,
          { userId: owner, roleIds: [] },
          100001,
        );
        store.checkIn(guildId, alice, 100002);
        store.attendanceLeaderboard(guildId, 'streak', 100002);
        expect(rankingQueries).to.equal(1);
        store.attendanceProfile(guildId, alice, 100000 + 86400000);
        expect(rankingQueries).to.equal(2);
        store.attendanceProfile(guildId, alice, 100000);
        expect(rankingQueries).to.equal(3);
        store.leave(guildId, alice, 100003);
        expect(
          store.attendanceLeaderboard(guildId, 'total', 100003),
        ).to.deep.equal([]);
        expect(rankingQueries).to.equal(4);
      } finally {
        store.close();
      }
    });

    it('detects other-connection writes with data_version and discards rolled-back snapshots', () => {
      const directory = `.xp-attendance-${randomUUID()}`;
      mkdirSync(directory);
      const first = new XpStore(`${directory}/xp.sqlite`);
      const second = new XpStore(`${directory}/xp.sqlite`);
      try {
        first.activate(guildId, alice, 0, 1);
        first.attendance(guildId, alice, 100000);
        expect(first.attendanceProfile(guildId, alice, 100000).total).to.equal(
          1,
        );
        second.activate(guildId, bob, 0, 1);
        second.attendance(guildId, bob, 100000);
        expect(
          first.attendanceLeaderboard(guildId, 'total', 100000),
        ).to.have.length(2);
        expect(() =>
          first.transaction(() => {
            first.attendance(guildId, alice, 100000 + 86400000);
            expect(
              first.attendanceProfile(guildId, alice, 100000 + 86400000).total,
            ).to.equal(2);
            throw new Error('rollback');
          }),
        ).to.throw('rollback');
        expect(
          first.attendanceProfile(guildId, alice, 100000 + 86400000).total,
        ).to.equal(1);
      } finally {
        first.close();
        second.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });
  it('requires final confirmation before purchase and disables completed purchases', async () => {
    await credit(alice);
    await product();
    const selected = await shopReply(economy, alice, { productId: '1' });
    const buy = selected.components[1].components[0];
    const confirmation = await economyReply(economy, {
      customId: buy.custom_id,
      user: { id: alice },
    });
    expect(confirmation.content).to.equal(XP_KO.confirmPurchase);
    expect(store.profile(guildId, alice).xp).to.equal(10000);
    const result = await economyReply(economy, {
      id: 'interaction',
      customId: confirmation.components[1].components[0].custom_id,
      message: { id: '777777777777777777' },
      user: { id: alice },
    });
    expect(result.content).to.include(XP_KO.shopBought);
    const purchased = await shopReply(economy, alice, { productId: '1' });
    expect(
      purchased.components
        .flatMap((row) => row.components)
        .find((item) => item.label === XP_KO.buyButton).disabled,
    ).to.equal(true);
    expect(
      purchased.components
        .flatMap((row) => row.components)
        .some((item) => item.options),
    ).to.equal(false);
  });

  it('preserves a full-length product description with compact metadata and unchanged purchase controls', async () => {
    await credit(alice);
    const description = '상'.repeat(4096);
    const saved = await product({ description });
    const reply = await shopReply(economy, alice, {
      productId: saved.product.id,
      confirm: true,
    });
    expect(reply.embeds[0].description).to.equal(description);
    expect(reply.embeds[0].fields).to.have.length(1);
    expect(reply.embeds[0].fields[0].name).to.equal('상세 정보');
    expect(reply.embeds[0].fields[0].value.split('\n')).to.have.length(3);
    for (const label of [
      XP_KO.priceLabel,
      XP_KO.roleLabel,
      XP_KO.balanceLabel,
      XP_KO.afterBalanceLabel,
      XP_KO.afterLevelLabel,
      XP_KO.statusLabel,
    ])
      expect(reply.embeds[0].fields[0].value).to.include(`**${label}:** `);
    expect(() => new EmbedBuilder(reply.embeds[0]).toJSON()).not.to.throw();
    expect(reply.content).to.equal(XP_KO.confirmPurchase);
    expect(reply.components[1].components[0].label).to.equal(
      XP_KO.confirmButton,
    );
    expect(reply.components[1].components[0].disabled).to.equal(false);
    expect(reply.allowedMentions.parse).to.deep.equal([]);
  });

  it('creates a fresh bot confirmation key for repurchases on the same message while duplicate confirms stay idempotent', async () => {
    await credit(alice);
    await product();
    const selected = await shopReply(economy, alice, { productId: '1' });
    expect(selected.embeds[0].description).to.include(
      '**지급 역할:** 상품 역할',
    );
    expect(selected.embeds[0].description).not.to.include(roleId);
    const confirm = () =>
      economyReply(economy, {
        customId: selected.components[1].components[0].custom_id,
        user: { id: alice },
      });
    const first = await confirm();
    const click = (reply) =>
      economyReply(economy, {
        id: 'interaction',
        customId: reply.components[1].components[0].custom_id,
        message: { id: '777777777777777777' },
        user: { id: alice },
      });
    await click(first);
    await click(first);
    expect(store.profile(guildId, alice).xp).to.equal(9900);
    members.get(alice).roleIds = [];
    const restored = await shopReply(economy, alice, { productId: '1' });
    expect(restored.components[1].components[0].disabled).to.equal(false);
    expect(
      restored.components[0].components[0].options[0].description,
    ).not.to.include(XP_KO.shopUnowned);
    const second = await confirm();
    expect(second.components[1].components[0].custom_id).not.to.equal(
      first.components[1].components[0].custom_id,
    );
    await click(second);
    await click(second);
    expect(store.profile(guildId, alice).xp).to.equal(9800);
    expect(roleCalls).to.have.length(2);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_orders').get().n,
    ).to.equal(2);
  });

  function shopInteraction({ customId, values, message, userId = alice } = {}) {
    const responses = { deferred: [], updated: 0, edited: [], immediate: [] };
    return {
      guildId,
      id: randomUUID(),
      commandName: customId ? undefined : XP_KO.shopCommand,
      customId,
      values,
      message,
      user: { id: userId },
      appPermissions: new PermissionsBitField([
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
      ]),
      isChatInputCommand: () => !customId,
      isButton: () => Boolean(customId) && !values,
      isStringSelectMenu: () => Boolean(values),
      responses,
      async deferReply(options) {
        responses.deferred.push(options);
        this.deferred = true;
      },
      async deferUpdate() {
        responses.updated += 1;
        this.deferred = true;
      },
      async editReply(value) {
        responses.edited.push(value);
        return {
          channelId: '666666666666666666',
          embeds: (value.embeds ?? []).map((embed) => ({
            ...embed,
            ...(embed.image
              ? {
                  image: {
                    ...embed.image,
                    url: embed.image.url.replace(
                      'attachment://',
                      'https://cdn.discordapp.com/attachments/666666666666666666/700000000000000000/',
                    ),
                  },
                }
              : {}),
          })),
          attachments: new Collection(
            (value.files ?? []).map((file, index) => [
              String(700000000000000000n + BigInt(index)),
              {
                id: String(700000000000000000n + BigInt(index)),
                name: file.name,
              },
            ]),
          ),
        };
      },
      async reply(value) {
        responses.immediate.push(value);
      },
    };
  }

  it('opens a new public current-settings table on each click without changing XP or updating earlier replies', async () => {
    await credit(alice);
    const result = await economy.execute('game.play', alice, {
      game: 'slots',
      amount: 1000,
      key: 'table-round',
    });
    const settings = store.settings(guildId, 'games');
    settings.value.slots.outcomes[2].multiplierMilli = 40000;
    await economy.execute('settings.update', owner, {
      section: 'games',
      version: settings.version,
      patch: settings.value,
    });
    const snapshot = () =>
      JSON.stringify(
        [
          'xp_members',
          'xp_game_rounds',
          'xp_requests',
          'xp_ledger',
          'xp_audit',
          'xp_jobs',
          'xp_settings',
        ].map((name) =>
          store.database
            .prepare(
              `SELECT * FROM ${name} ${
                name === 'xp_audit'
                  ? "WHERE action NOT LIKE 'diagnostic.%'"
                  : ''
              }`,
            )
            .all(),
        ),
      );
    const before = snapshot();
    const interaction = shopInteraction({
      customId: `xe:slot-table:${result.id}`,
      userId: bob,
      message: { id: '987654321098765432' },
    });
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(interaction.responses.deferred).to.deep.equal([undefined]);
    expect(interaction.responses.updated).to.equal(0);
    expect(interaction.responses.edited).to.have.length(1);
    const reply = interaction.responses.edited[0];
    expect(reply.embeds[0].description).to.match(/^\*\*꽝 확률: 5\.91%\*\*/);
    const applied = await economy.execute('game.odds', bob, { id: result.id });
    expect(applied.settingsVersion).to.equal(settings.version + 1);
    expect(applied.config).to.deep.equal(
      store.settings(guildId, 'games').value.slots,
    );
    expect(reply.allowedMentions.parse).to.deep.equal([]);
    expect(reply.files).to.have.length(1);
    expect(
      reply.files[0].attachment.equals(
        slotOddsReply(applied).files[0].attachment,
      ),
    ).to.equal(true);
    expect(
      reply.files[0].attachment.equals(
        slotOddsReply({ ...applied, config: defaultGameSettings('slots') })
          .files[0].attachment,
      ),
    ).to.equal(false);
    expect(reply.attachments).to.deep.equal([]);
    expect(snapshot()).to.equal(before);
    const next = store.settings(guildId, 'games');
    next.value.slots.outcomes.forEach((item, index) => {
      item.weight = [5000, 4000, 1000][index];
    });
    next.value.slots.outcomes[2].pairMultiplierMilli = 4000;
    next.value.slots.outcomes[2].multiplierMilli = 30000;
    await economy.execute('settings.update', owner, {
      section: 'games',
      version: next.version,
      patch: next.value,
    });
    const beforeNextClick = snapshot();
    const oldReply = JSON.stringify(reply);
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(snapshot()).to.equal(beforeNextClick);
    expect(JSON.stringify(reply)).to.equal(oldReply);
    const latestReply = interaction.responses.edited.at(-1);
    const latest = latestReply.embeds[0];
    expect(latest.description).to.match(/^\*\*꽝 확률: 12%\*\*/);
    const expectedImage = slotOddsImage(XP_KO.slotTableHeaders, [
      {
        symbol: 'cherry',
        cells: ['체리', '50%', '0.5배 (37.5%)', '1.6배 (12.5%)'],
      },
      {
        symbol: 'lemon',
        cells: ['레몬', '40%', '0.96배 (28.8%)', '2.1배 (6.4%)'],
      },
      { symbol: 'seven', cells: ['세븐', '10%', '4배 (2.7%)', '30배 (0.1%)'] },
    ]);
    expect(latestReply.files[0].attachment.equals(expectedImage)).to.equal(
      true,
    );
    expect(latestReply.files[0].name).to.equal(
      `slots-odds-${result.id}-v${next.version + 1}.png`,
    );
    expect(economy.activeGames.size).to.equal(0);
  });

  it('reports missing table image permissions without charging XP or changing the settled game', async () => {
    await credit(alice);
    const result = await economy.execute('game.play', alice, {
      game: 'slots',
      amount: 10,
      key: 'table-image-permissions',
    });
    const before = store.profile(guildId, alice).xp;
    const interaction = shopInteraction({
      customId: `xe:slot-table:${result.id}`,
    });
    interaction.appPermissions = new PermissionsBitField();
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(interaction.responses.edited.at(-1).content).to.equal(
      XP_KO.errors.GAME_TABLE_IMAGE_PERMISSION,
    );
    expect(store.profile(guildId, alice).xp).to.equal(before);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(1);
  });

  it('opens current wheel probabilities publicly for any member on every click, including while paused, without attachments or XP changes', async () => {
    await credit(alice);
    const round = await economy.execute('game.play', alice, {
      game: 'wheel',
      amount: 10,
      key: 'wheel-probabilities',
    });
    const settings = store.settings(guildId, 'games');
    const wheel = settings.value.wheel;
    wheel.enabled = false;
    wheel.outcomes[0].name = '현재 꽝';
    wheel.outcomes.forEach((item, index) => {
      item.weight = [7000, 2000, 900, 100][index];
    });
    Object.assign(wheel.outcomes[3], { name: '잭팟', multiplierMilli: 50000 });
    await economy.execute('settings.update', owner, {
      section: 'games',
      version: settings.version,
      patch: { wheel },
    });
    await economy.botControl.change(owner, { paused: true, version: 0 });
    economy.rng = economy.visualRng = () => {
      throw new Error('Viewing odds must not draw another game.');
    };
    const snapshot = () =>
      JSON.stringify(
        [
          'xp_members',
          'xp_game_rounds',
          'xp_requests',
          'xp_ledger',
          'xp_audit',
          'xp_jobs',
          'xp_settings',
        ].map((name) =>
          store.database
            .prepare(
              `SELECT * FROM ${name} ${
                name === 'xp_audit'
                  ? "WHERE action NOT LIKE 'diagnostic.%'"
                  : ''
              }`,
            )
            .all(),
        ),
      );
    const before = snapshot();
    const interaction = shopInteraction({
      customId: `xe:wheel-table:${round.id}`,
      userId: bob,
      message: { id: '987654321098765432' },
    });
    interaction.appPermissions = new PermissionsBitField([
      PermissionFlagsBits.EmbedLinks,
    ]);
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(interaction.responses.deferred).to.deep.equal([undefined]);
    expect(interaction.responses.updated).to.equal(0);
    expect(interaction.responses.edited).to.have.length(1);
    const reply = interaction.responses.edited[0];
    expect(reply.embeds[0].title).to.equal('돌림판 확률표');
    expect(reply.embeds[0].description).to.match(/^💀 현재 꽝 · 70%\n/);
    expect(reply.embeds[0].footer.text).to.equal('잭팟: ×50');
    expect(reply.files).to.deep.equal([]);
    expect(reply.allowedMentions).to.deep.equal({ parse: [] });
    const applied = await economy.execute('game.odds', bob, {
      id: round.id,
      game: 'wheel',
    });
    expect(applied.config).to.deep.equal(
      store.settings(guildId, 'games').value.wheel,
    );
    expect(applied.settingsVersion).to.equal(settings.version + 1);
    expect(snapshot()).to.equal(before);
    const oldReply = JSON.stringify(reply);
    const latest = store.settings(guildId, 'games');
    latest.value.wheel.outcomes.forEach((item, index) => {
      item.weight = [9000, 500, 400, 100][index];
    });
    latest.value.wheel.outcomes[3].multiplierMilli = 60000;
    await economy.execute('settings.update', owner, {
      section: 'games',
      version: latest.version,
      patch: { wheel: latest.value.wheel },
    });
    const beforeNext = snapshot();
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    const updatedEmbed = interaction.responses.edited.at(-1).embeds[0];
    expect(updatedEmbed.description).to.match(/^💀 현재 꽝 · 90%\n/);
    expect(updatedEmbed.footer.text).to.equal('잭팟: ×60');
    expect(JSON.stringify(reply)).to.equal(oldReply);
    expect(snapshot()).to.equal(beforeNext);
    expect(economy.activeGames.size).to.equal(0);
  });

  it('reports missing wheel table embed permissions without changing XP or charging another wager', async () => {
    await credit(alice);
    const round = await economy.execute('game.play', alice, {
      game: 'wheel',
      amount: 10,
      key: 'wheel-table-permissions',
    });
    const before = store.profile(guildId, alice).xp;
    const interaction = shopInteraction({
      customId: `xe:wheel-table:${round.id}`,
    });
    interaction.appPermissions = new PermissionsBitField();
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(interaction.responses.edited.at(-1).content).to.equal(
      XP_KO.errors.GAME_TABLE_EMBED_PERMISSION,
    );
    expect(store.profile(guildId, alice).xp).to.equal(before);
    expect(
      store.database.prepare('SELECT count(*) n FROM xp_game_rounds').get().n,
    ).to.equal(1);
  });

  it('rejects malformed, other-game and other-guild wheel table references and inactive viewers', async () => {
    await credit(alice);
    const slot = await economy.execute('game.play', alice, {
      game: 'slots',
      amount: 10,
      key: 'wheel-table-not-slot',
    });
    for (const customId of [
      'xe:wheel-table:0',
      'xe:wheel-table:abc',
      'xe:wheel-table:9007199254740992',
      `xe:wheel-table:${slot.id}`,
      'xe:wheel-table:99999',
    ]) {
      const interaction = shopInteraction({ customId });
      await handleXpInteraction(
        interaction,
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      expect(interaction.responses.edited.at(-1).content).to.equal(
        XP_KO.errors.INVALID_GAME_ROUND,
      );
    }
    const wheel = await economy.execute('game.play', alice, {
      game: 'wheel',
      amount: 10,
      key: 'wheel-table-invalid',
    });
    for (const input of [
      { id: wheel.id, game: null },
      { id: wheel.id, game: 'dice' },
      { id: wheel.id, game: 'wheel', amount: 1 },
    ])
      await rejects(
        economy.execute('game.odds', bob, input),
        'INVALID_GAME_ROUND',
      );
    store.database
      .prepare('UPDATE xp_game_rounds SET guild_id = ? WHERE id = ?')
      .run('different-guild', wheel.id);
    await rejects(
      economy.execute('game.odds', bob, { id: wheel.id, game: 'wheel' }),
      'INVALID_GAME_ROUND',
    );
    members.delete(bob);
    await rejects(
      economy.execute('game.odds', bob, { id: wheel.id, game: 'wheel' }),
      'INVALID_MEMBER',
    );
    expect(
      store.database.prepare('SELECT count(*) n FROM xp_game_rounds').get().n,
    ).to.equal(2);
  });

  it('rejects malformed, missing, other-guild and non-slot table IDs and inactive viewers without modifying settlements', async () => {
    await credit(alice);
    const wheel = await economy.execute('game.play', alice, {
      game: 'wheel',
      amount: 10,
      key: 'not-a-slot',
    });
    for (const customId of [
      'xe:slot-table:0',
      'xe:slot-table:abc',
      'xe:slot-table:9007199254740992',
      `xe:slot-table:${wheel.id}`,
      'xe:slot-table:99999',
    ]) {
      const interaction = shopInteraction({ customId });
      await handleXpInteraction(
        interaction,
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      expect(interaction.responses.edited.at(-1).content).to.equal(
        XP_KO.errors.INVALID_GAME_ROUND,
      );
    }
    const result = await economy.execute('game.play', alice, {
      game: 'slots',
      amount: 10,
      key: 'foreign-slot',
    });
    store.database
      .prepare('UPDATE xp_game_rounds SET guild_id = ? WHERE id = ?')
      .run('different-guild', result.id);
    await rejects(
      economy.execute('game.odds', bob, { id: result.id }),
      'INVALID_GAME_ROUND',
    );
    members.delete(bob);
    await rejects(
      economy.execute('game.odds', bob, { id: result.id }),
      'INVALID_MEMBER',
    );
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(2);
  });

  it('keeps shop selection, cancellation, purchase, refresh and pagination in one ephemeral message', async () => {
    await credit(alice);
    for (let index = 0; index < 26; index += 1) {
      const id =
        index === 0 ? roleId : String(600000000000000000n + BigInt(index));
      if (index)
        roles.push({
          id,
          name: `상품 역할 ${index}`,
          position: 1,
          managed: false,
          dangerous: false,
          manageable: true,
        });
      await product({ title: `상품 ${index}`, roleId: id, sortOrder: index });
    }
    let current;
    const original = discord.member;
    discord.member = (id) => {
      expect(current.deferred).to.equal(true);
      return original(id);
    };
    const invoke = async (input) => {
      current = shopInteraction(input);
      await handleXpInteraction(
        current,
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      return current;
    };
    const opening = await invoke();
    expect(opening.responses.deferred).to.deep.equal([
      { flags: MessageFlags.Ephemeral },
    ]);
    expect(opening.responses.updated).to.equal(0);
    const message = {
      id: '777777777777777777',
      flags: new MessageFlagsBitField(MessageFlags.Ephemeral),
      ...opening.responses.edited[0],
    };
    const component = (kind, label) =>
      message.components
        .flatMap((item) => item.components)
        .find(
          (item) =>
            item.custom_id?.startsWith(`xe:${kind}:`) &&
            (!label || item.label === label),
        ).custom_id;
    const click = async (kind, { label, values } = {}) => {
      const interaction = await invoke({
        customId: component(kind, label),
        values,
        message,
      });
      expect(interaction.responses.deferred).to.deep.equal([]);
      expect(interaction.responses.updated).to.equal(1);
      expect(interaction.responses.immediate).to.deep.equal([]);
      expect(interaction.responses.edited).to.have.length(1);
      expect(interaction.responses.edited[0]).not.to.have.property('flags');
      expect(interaction.message.id).to.equal(message.id);
      Object.assign(message, interaction.responses.edited[0]);
      const ids = message.components
        .flatMap((row) => row.components)
        .filter((item) => item.custom_id)
        .map((item) => item.custom_id);
      expect(new Set(ids).size).to.equal(ids.length);
      expect(
        message.components
          .flatMap((item) => item.components)
          .find((component) => component.style === ButtonStyle.Link),
      ).to.include({
        label: XP_KO.webShopButton,
        url: `${readXpDashboardUrl()}#/shop`,
      });
    };
    await click('page', { label: XP_KO.shopPageButton(2) });
    expect(message.components[0].components[0].options).to.have.length(1);
    await click('page', { label: XP_KO.shopPageButton(1) });
    expect(message.components[0].components[0].options).to.have.length(25);
    await click('select', { values: ['1'] });
    await click('buy');
    expect(message.content).to.equal(XP_KO.confirmPurchase);
    await click('cancel', { label: XP_KO.cancelButton });
    expect(store.profile(guildId, alice).xp).to.equal(10000);
    expect(roleCalls).to.have.length(0);
    await click('select', { values: ['1'] });
    await click('buy');
    await click('confirm');
    expect(message.content).to.include(XP_KO.shopBought);
    expect(store.profile(guildId, alice).xp).to.equal(9900);
    expect(roleCalls).to.deep.equal([[alice, roleId]]);
    await click('page', { label: XP_KO.refreshButton });
    expect(
      message.components[0].components[0].options.map((item) => item.value),
    ).not.to.include('1');
    await click('select', { values: ['1'] });
    expect(message.components[1].components[0].disabled).to.equal(true);
    expect(message.components[0].components[0].options).to.have.length(25);
    expect(
      message.components
        .flatMap((row) => row.components)
        .some((item) => item.label === XP_KO.shopPageButton(2)),
    ).to.equal(false);
  });

  it('persists real slot reels and immutable wheel names and replays the same wager after settings change', async () => {
    await credit(alice);
    for (const game of ['slots', 'wheel']) {
      const input = { game, amount: 10, key: `snapshot-${game}` };
      const result = await economy.execute('game.play', alice, input);
      const row = store.database
        .prepare('SELECT * FROM xp_game_rounds WHERE id = ?')
        .get(result.id);
      const snapshot = JSON.parse(row.snapshot_json);
      if (game === 'slots') expect(snapshot.reels).to.deep.equal(result.reels);
      else {
        expect(snapshot.wheelFrames).to.deep.equal(result.wheelFrames);
        expect(snapshot.outcomes[0].name).to.equal(
          result.display.items[0].name,
        );
      }
      const settings = store.settings(guildId, 'games');
      const next = settings.value[game];
      if (game === 'slots') {
        next.outcomes[0].weight -= 200;
        next.outcomes[1].weight += 200;
      } else next.outcomes[0].name = '변경된 이름';
      await economy.execute('settings.update', owner, {
        section: 'games',
        version: settings.version,
        patch: { [game]: next },
      });
      const balance = store.profile(guildId, alice).xp;
      expect(await economy.execute('game.play', alice, input)).to.deep.equal(
        result,
      );
      expect(store.profile(guildId, alice).xp).to.equal(balance);
      expect(
        store.database
          .prepare('SELECT COUNT(*) AS n FROM xp_game_rounds WHERE game = ?')
          .get(game).n,
      ).to.equal(1);
    }
    expect(roleCalls).to.deep.equal([]);
  });

  it('settles once and replaces the animated GIF with one embedded PNG through the locked final result edit', async () => {
    await credit(alice);
    const interaction = shopInteraction();
    interaction.commandName = XP_KO.games.slots.command;
    interaction.options = { getInteger: () => 10, getString: () => null };
    const original = interaction.editReply.bind(interaction);
    interaction.editReply = async (reply) => {
      await rejects(
        economy.execute('game.play', alice, {
          game: 'wheel',
          amount: 10,
          key: 'during-slot-edit',
        }),
        'GAME_IN_PROGRESS',
      );
      const spinning = reply.embeds[0].title.includes(XP_KO.gameSpinning);
      expect(store.profile(guildId, alice).xp).to.equal(
        spinning ? 10000 : 10006,
      );
      expect(
        store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
          .n,
      ).to.equal(spinning ? 0 : 1);
      return original(reply);
    };
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(interaction.responses.edited).to.have.length(2);
    expect(interaction.responses.edited[0].embeds[0].title).to.include(
      XP_KO.gameSpinning,
    );
    expect(interaction.responses.edited.at(-1).embeds[0].title).to.include(
      '×1.6',
    );
    expect(
      interaction.responses.edited.every(
        (reply) => reply.allowedMentions.parse.length === 0,
      ),
    ).to.equal(true);
    const [initial, final] = interaction.responses.edited;
    expect(initial.files).to.have.length(1);
    expect(initial.files[0].name).to.match(/\.gif$/);
    expect(initial.files[0]).not.to.have.property('description');
    expect(initial.attachments).to.deep.equal([]);
    expect(final.files).to.have.length(1);
    expect(final.files[0].name).to.match(/-result\.png$/);
    expect(final.files[0]).not.to.have.property('description');
    expect(final.attachments).to.deep.equal([]);
    expect(final.embeds[0].image.url).to.equal(
      `attachment://${final.files[0].name}`,
    );
    expect(final.files[0].attachment.subarray(1, 4).toString()).to.equal('PNG');
    expect(final.files[0].attachment.readUInt32BE(16)).to.equal(224);
    expect(final.files[0].attachment.readUInt32BE(20)).to.equal(80);
    expect(final.embeds[0].description).to.include(
      `**${XP_KO.gameNetLabel}:** `,
    );
    expect(final.embeds[0].description).to.include(
      `**${XP_KO.gameBalanceLabel}:** `,
    );
    expect(final.embeds[0]).not.to.have.property('fields');
    expect(final.components[0].components[0].custom_id).to.match(
      /^xe:slot-table:\d+$/,
    );
    expect(initial.embeds[0]).not.to.have.property('fields');
    expect(economy.activeGames.size).to.equal(0);
  }).timeout(10000);

  it('settles after the 2.25-second three-spin GIF before replacing its SDK embed-only response with the static result', async () => {
    await credit(alice);
    const interaction = shopInteraction();
    interaction.commandName = XP_KO.games.slots.command;
    interaction.options = { getInteger: () => 10, getString: () => null };
    const client = new Client({ intents: [] });
    const original = interaction.editReply.bind(interaction);
    let uploadedAt;
    let imageUrl;
    interaction.editReply = async (reply) => {
      const response = await original(reply);
      if (reply.files[0].name.endsWith('.gif')) {
        uploadedAt = performance.now();
        imageUrl = `${response.embeds[0].image.url}?ex=123&is=456&hm=789`;
        return new Message(client, {
          id: '777777777777777777',
          channel_id: response.channelId,
          author: { id: '888888888888888888', username: 'bot', bot: true },
          timestamp: new Date().toISOString(),
          attachments: [],
          embeds: [
            {
              ...reply.embeds[0],
              image: {
                url: imageUrl,
                width: 224,
                height: 80,
                content_type: 'image/gif',
              },
            },
          ],
          flags: 0,
          type: 0,
        });
      }
      expect(performance.now() - uploadedAt).to.be.within(2200, 2900);
      expect(reply.files).to.have.length(1);
      expect(reply.files[0].name).to.match(/-result\.png$/);
      expect(reply.embeds[0].image.url).to.equal(
        `attachment://${reply.files[0].name}`,
      );
      expect(reply.embeds[0].image.url).not.to.equal(imageUrl);
      expect(reply.attachments).to.deep.equal([]);
      return response;
    };
    const errors = sinon.spy(console, 'error');
    try {
      await handleXpInteraction(
        interaction,
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      expect(errors.called).to.equal(false);
      expect(interaction.responses.edited).to.have.length(2);
      expect(interaction.responses.edited[0].files).to.have.length(1);
      expect(interaction.responses.edited[1].files[0].name).to.match(
        /-result\.png$/,
      );
      expect(interaction.responses.edited[1].embeds[0]).not.to.have.property(
        'footer',
      );
      expect(economy.activeGames.size).to.equal(0);
      expect(
        store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
          .n,
      ).to.equal(1);
      expect(store.profile(guildId, alice).xp).to.equal(10006);
    } finally {
      errors.restore();
      client.destroy();
    }
  }).timeout(10000);

  it('persists non-repeating wheel starts per user at equal timestamps and replays without either RNG', async () => {
    await credit(alice);
    await credit(bob);
    const wheel = defaultGameSettings('wheel');
    await economy.execute('settings.update', owner, {
      section: 'games',
      version: 0,
      patch: { wheel },
    });
    let financialCalls = 0;
    let visualCalls = 0;
    economy.rng = () => {
      financialCalls += 1;
      return 0;
    };
    economy.visualRng = () => {
      visualCalls += 1;
      return 0;
    };
    let previous;
    for (let index = 0; index < 4; index += 1) {
      const input = { game: 'wheel', amount: 10, key: `wheel-path-${index}` };
      const result = await economy.execute('game.play', alice, input);
      expect(result).to.include({ outcome: 'blank', payoutXp: 0 });
      if (previous)
        expect(result.wheelFrames[0]).not.to.equal(previous.wheelFrames[0]);
      const row = store.database
        .prepare('SELECT snapshot_json FROM xp_game_rounds WHERE id = ?')
        .get(result.id);
      expect(JSON.parse(row.snapshot_json).wheelFrames).to.deep.equal(
        result.wheelFrames,
      );
      const calls = [financialCalls, visualCalls];
      const balance = store.profile(guildId, alice).xp;
      expect(await economy.execute('game.play', alice, input)).to.deep.equal(
        result,
      );
      expect([financialCalls, visualCalls]).to.deep.equal(calls);
      expect(store.profile(guildId, alice).xp).to.equal(balance);
      if (index === 0) {
        const other = await economy.execute('game.play', bob, {
          ...input,
          key: 'bob-wheel-path',
        });
        expect(other.wheelFrames[0]).to.equal(result.wheelFrames[0]);
      }
      previous = result;
    }
    expect(financialCalls).to.equal(5);
    expect(visualCalls).to.equal(20);
    expect(store.profile(guildId, alice).xp).to.equal(9960);
    expect(store.profile(guildId, bob).xp).to.equal(9990);
  });

  it('uses an explicitly interrupted static result only when the GIF upload or acknowledgement fails', async () => {
    await credit(alice);
    for (const mode of ['failed-upload', 'missing-embed-image']) {
      const interaction = shopInteraction();
      interaction.commandName = XP_KO.games.slots.command;
      interaction.options = { getInteger: () => 10, getString: () => null };
      const original = interaction.editReply.bind(interaction);
      let attempts = 0;
      interaction.editReply = async (reply) => {
        attempts += 1;
        if (attempts === 1 && mode === 'failed-upload')
          throw new Error('Upload failed.');
        const message = await original(reply);
        if (attempts === 1)
          message.embeds[0].image.url = message.embeds[0].image.url.replace(
            '-spin.gif',
            '-unexpected.gif',
          );
        return message;
      };
      await handleXpInteraction(
        interaction,
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      const final = interaction.responses.edited.at(-1);
      expect(final.files[0].name).to.match(/-result\.png$/);
      expect(final.files[0]).not.to.have.property('description');
      expect(final.attachments).to.deep.equal([]);
      expect(final.embeds[0].footer.text).to.equal(
        XP_KO.gameAnimationInterrupted,
      );
      expect(economy.activeGames.size).to.equal(0);
    }
    expect(store.profile(guildId, alice).xp).to.equal(10012);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(2);
  });

  it('avoids the historical wheel starting item and rejects corrupted persisted paths without a new wager', async () => {
    await credit(alice);
    const wheel = defaultGameSettings('wheel');
    await economy.execute('settings.update', owner, {
      section: 'games',
      version: 0,
      patch: { wheel },
    });
    economy.visualRng = () => 0;
    const old = await economy.execute('game.play', alice, {
      game: 'wheel',
      amount: 10,
      key: 'historical-wheel',
    });
    const row = store.database
      .prepare('SELECT snapshot_json FROM xp_game_rounds WHERE id = ?')
      .get(old.id);
    const snapshot = JSON.parse(row.snapshot_json);
    delete snapshot.wheelFrames;
    store.database
      .prepare('UPDATE xp_game_rounds SET snapshot_json = ? WHERE id = ?')
      .run(JSON.stringify(snapshot), old.id);
    const next = await economy.execute('game.play', alice, {
      game: 'wheel',
      amount: 10,
      key: 'after-historical-wheel',
    });
    expect(next.wheelFrames[0]).not.to.equal(
      snapshot.outcomes[old.id % snapshot.outcomes.length].id,
    );
    const balance = store.profile(guildId, alice).xp;
    store.database
      .prepare('UPDATE xp_game_rounds SET snapshot_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...snapshot, wheelFrames: ['blank'] }), next.id);
    await rejects(
      economy.execute('game.play', alice, {
        game: 'wheel',
        amount: 10,
        key: 'corrupted-wheel',
      }),
      'Invalid settled wheel animation.',
    );
    expect(store.profile(guildId, alice).xp).to.equal(balance);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(2);
  });

  it('rejects slot and wheel image permission failures before charging or inserting a game round', async () => {
    await credit(alice);
    for (const [game, permissions] of ['slots', 'wheel'].flatMap((game) =>
      [
        null,
        new PermissionsBitField(),
        new PermissionsBitField(PermissionFlagsBits.EmbedLinks),
        new PermissionsBitField(PermissionFlagsBits.AttachFiles),
      ].map((permissions) => [game, permissions]),
    )) {
      const interaction = shopInteraction();
      interaction.commandName = XP_KO.games[game].command;
      interaction.appPermissions = permissions;
      interaction.options = { getInteger: () => 10, getString: () => null };
      await rejects(
        economyReply(economy, interaction),
        'GAME_IMAGE_PERMISSION',
      );
    }
    const interaction = shopInteraction();
    interaction.commandName = XP_KO.games.slots.command;
    interaction.appPermissions = null;
    interaction.options = { getInteger: () => 10, getString: () => null };
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(interaction.responses.edited[0].content).to.equal(
      XP_KO.errors.GAME_IMAGE_PERMISSION,
    );
    expect(store.profile(guildId, alice).xp).to.equal(10000);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(0);
  });

  it('persists varied independent losing reels and replays without consuming either RNG again', async () => {
    await credit(alice);
    let financialCalls = 0;
    const tickets = [0, 6000, 9900, 9900, 0, 6000];
    economy.rng = () => {
      financialCalls += 1;
      return tickets.shift();
    };
    economy.visualRng = () => {
      throw new Error('Real reels must not use visual RNG');
    };
    const patterns = [];
    for (const key of ['legacy-loss-one', 'legacy-loss-two']) {
      const input = { game: 'slots', amount: 10, key };
      const value = await economy.execute('game.play', alice, input);
      expect(value).to.include({ outcome: 'lose', payoutXp: 0, netXp: -10 });
      const row = store.database
        .prepare('SELECT snapshot_json FROM xp_game_rounds WHERE id = ?')
        .get(value.id);
      expect(JSON.parse(row.snapshot_json).reels).to.deep.equal(value.reels);
      const balance = store.profile(guildId, alice).xp;
      const remaining = [...tickets];
      expect(await economy.execute('game.play', alice, input)).to.deep.equal(
        value,
      );
      expect(store.profile(guildId, alice).xp).to.equal(balance);
      expect(tickets).to.deep.equal(remaining);
      patterns.push(value.reels);
    }
    expect(patterns[0]).not.to.deep.equal(patterns[1]);
    expect(financialCalls).to.equal(6);
    expect(tickets).to.deep.equal([]);
    expect(store.profile(guildId, alice).xp).to.equal(9980);
  });

  it('clears the slot GIF when the static-image final edit fails, retaining the settled textual result', async () => {
    await credit(alice);
    const interaction = shopInteraction();
    interaction.commandName = XP_KO.games.slots.command;
    interaction.options = { getInteger: () => 10, getString: () => null };
    const original = interaction.editReply.bind(interaction);
    let attempts = 0;
    interaction.editReply = async (reply) => {
      attempts += 1;
      if (attempts === 2)
        throw Object.assign(new Error('Discord attachment failure'), {
          code: 50013,
        });
      return original(reply);
    };
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(attempts).to.equal(3);
    expect(interaction.responses.edited[0].files).to.have.length(1);
    const fallback = interaction.responses.edited[1];
    expect(fallback.embeds).to.deep.equal([]);
    expect(fallback.attachments).to.deep.equal([]);
    expect(fallback.allowedMentions.parse).to.deep.equal([]);
    expect(fallback.content).to.include(XP_KO.gameAnimationInterrupted);
    expect(fallback.content).to.include('🎰 슬롯 | 10xp | ×1.6');
    expect(fallback.content).to.include(
      '**경험치 변동:** 6 xp · **보유 경험치:** 10,006 xp',
    );
    expect(fallback.content).not.to.include('참여 경험치');
    expect(fallback.content).not.to.include('획득 경험치');
    expect(store.profile(guildId, alice).xp).to.equal(10006);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(1);
  }).timeout(10000);

  it('repairs an aborted animation that reaches Discord after the final result without replaying settlement', async () => {
    await credit(alice);
    const interaction = shopInteraction();
    interaction.commandName = XP_KO.games.wheel.command;
    interaction.options = { getInteger: () => 10, getString: () => null };
    let visible;
    let edits = 0;
    const snapshot = (reply) => ({
      content: reply.content ?? '',
      embeds: reply.embeds ?? [],
      components: reply.components ?? [],
    });
    interaction.editReply = async (reply) => {
      edits += 1;
      if (edits === 1) {
        setTimeout(() => {
          visible = snapshot(reply);
        }, 500);
        throw new DOMException('Request timed out', 'AbortError');
      }
      visible = snapshot(reply);
      return structuredClone(visible);
    };
    interaction.fetchReply = async () => structuredClone(visible);
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(visible.embeds[0].title).to.equal('🎡 돌림판 | 10xp');
    expect(visible.embeds[0].description).to.include('\n# 💀 꽝 💀\n');
    expect(visible.embeds[0].description).to.include('9,990 xp');
    expect(store.profile(guildId, alice).xp).to.equal(9990);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(1);
    expect(economy.activeGames.size).to.equal(0);
  }).timeout(10000);

  it('retries only the original attendance result after a Discord timeout instead of replacing it with an error', async () => {
    const interaction = shopInteraction();
    interaction.commandName = XP_KO.attendanceCommand;
    const original = interaction.editReply.bind(interaction);
    let edits = 0;
    let message;
    interaction.editReply = async (reply) => {
      if (++edits === 1)
        throw new DOMException('Request timed out', 'AbortError');
      message = await original(reply);
      return message;
    };
    interaction.fetchReply = async () => message;
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true, checkpoint() {} },
      () => false,
      economy,
    );
    expect(edits).to.equal(2);
    expect(interaction.responses.edited.at(-1).content).to.equal(
      XP_KO.attendanceAward(500),
    );
    expect(store.attendanceProfile(guildId, alice, Date.now()).total).to.equal(
      1,
    );
    expect(store.profile(guildId, alice).xp).to.equal(500);
  }).timeout(10000);

  it('surfaces interrupted wheel animation without rerolling, reversing or duplicating the settled wager', async () => {
    await credit(alice);
    const interaction = shopInteraction();
    interaction.commandName = XP_KO.games.wheel.command;
    interaction.options = { getInteger: () => 10, getString: () => null };
    let attempts = 0;
    const original = interaction.editReply.bind(interaction);
    interaction.editReply = async (reply) => {
      attempts += 1;
      if (attempts === 1)
        throw Object.assign(new Error('Discord unavailable'), { code: 50013 });
      return original(reply);
    };
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(attempts).to.equal(2);
    expect(interaction.responses.edited[0].embeds[0].title).to.equal(
      '🎡 돌림판 | 10xp',
    );
    expect(interaction.responses.edited[0].embeds[0].description).to.include(
      '\n# 💀 꽝 💀\n',
    );
    expect(interaction.responses.edited[0].embeds[0].footer.text).to.equal(
      XP_KO.gameAnimationInterrupted,
    );
    expect(store.profile(guildId, alice).xp).to.equal(9990);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(1);
  });

  it('falls back to the actual named result after frame and final embed failures without replaying the wager', async () => {
    await credit(alice);
    const config = store.settings(guildId, 'games').value.wheel;
    config.outcomes[0].name = '직접 설정한 꽝';
    await economy.execute('settings.update', owner, {
      section: 'games',
      version: 0,
      patch: { wheel: config },
    });
    const interaction = shopInteraction();
    interaction.commandName = XP_KO.games.wheel.command;
    interaction.options = { getInteger: () => 10, getString: () => null };
    let attempts = 0;
    const original = interaction.editReply.bind(interaction);
    interaction.editReply = async (reply) => {
      attempts += 1;
      if (attempts <= 2)
        throw Object.assign(new Error('Discord embed failure'), {
          code: 50013,
        });
      return original(reply);
    };
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(attempts).to.equal(3);
    expect(interaction.responses.edited[0].content).to.include(
      '🎡 돌림판 | 10xp | 결과: 직접 설정한 꽝',
    );
    expect(interaction.responses.edited[0].content).to.include(
      '직접 설정한 꽝',
    );
    expect(interaction.responses.edited[0].content).to.include(
      XP_KO.gameAnimationInterrupted,
    );
    expect(interaction.responses.edited[0].content).not.to.include(
      XP_KO.commandFailure,
    );
    expect(store.profile(guildId, alice).xp).to.equal(9990);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_game_rounds').get()
        .n,
    ).to.equal(1);
  });

  it('opens empty shops privately and never updates a shop owned by someone else', async () => {
    const opening = shopInteraction();
    await handleXpInteraction(
      opening,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(opening.responses.deferred).to.deep.equal([
      { flags: MessageFlags.Ephemeral },
    ]);
    expect(opening.responses.edited[0].embeds[0].description).to.equal(
      `${XP_KO.shopNoAvailable}\n\n**보유 경험치:** 0 xp`,
    );
    for (const flags of [0, MessageFlags.Ephemeral]) {
      const interaction = shopInteraction({
        customId: `xe:page:${alice}:${Math.floor(Date.now() / 1000) + 600}:-`,
        userId: bob,
        message: {
          id: '777777777777777777',
          flags: new MessageFlagsBitField(flags),
        },
      });
      await handleXpInteraction(
        interaction,
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      expect(interaction.responses.updated).to.equal(0);
      expect(interaction.responses.deferred).to.deep.equal([
        { flags: MessageFlags.Ephemeral },
      ]);
      expect(interaction.responses.edited[0].content).to.equal(
        XP_KO.componentOtherUser,
      );
    }
  });

  it('opens a private continuation from a legacy public shop instead of editing the public message', async () => {
    await product();
    const interaction = shopInteraction({
      customId: `xe:select:${alice}:${Math.floor(Date.now() / 1000) + 600}:-`,
      values: ['1'],
      message: { id: '777777777777777777', flags: new MessageFlagsBitField() },
    });
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(interaction.responses.updated).to.equal(0);
    expect(interaction.responses.deferred).to.deep.equal([
      { flags: MessageFlags.Ephemeral },
    ]);
    expect(interaction.responses.edited[0].embeds[0].title).to.equal(
      '역할 상품',
    );
  });

  it('expires private shop menus in place and keeps tracking-unavailable responses private', async () => {
    const message = {
      id: '777777777777777777',
      flags: new MessageFlagsBitField(MessageFlags.Ephemeral),
    };
    const expired = shopInteraction({
      customId: `xe:page:${alice}:1:-`,
      message,
    });
    await handleXpInteraction(
      expired,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(expired.responses.updated).to.equal(1);
    expect(expired.responses.deferred).to.deep.equal([]);
    expect(expired.responses.edited[0]).to.include({
      content: XP_KO.componentExpired,
    });
    expect(expired.responses.edited[0].components).to.deep.equal([]);
    expect(expired.responses.edited[0].embeds).to.deep.equal([]);
    for (const customId of [undefined, `xe:page:${alice}:1:-`]) {
      const interaction = shopInteraction({ customId, message });
      await handleXpInteraction(
        interaction,
        store,
        { guildId, active: false },
        () => false,
        economy,
      );
      expect(interaction.responses.edited).to.deep.equal([
        XP_KO.trackingUnavailable,
      ]);
      expect(interaction.responses.deferred).to.deep.equal(
        customId ? [] : [{ flags: MessageFlags.Ephemeral }],
      );
      expect(interaction.responses.updated).to.equal(customId ? 1 : 0);
    }
  });

  it('shows shop errors in the same private message without removing its controls', async () => {
    await product();
    const message = {
      id: '777777777777777777',
      flags: new MessageFlagsBitField(MessageFlags.Ephemeral),
      ...(await shopReply(economy, alice, { productId: '1' })),
    };
    const interaction = shopInteraction({
      customId: `xe:buy:${alice}:${Math.floor(Date.now() / 1000) + 600}:1.999`,
      message,
    });
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(interaction.responses.updated).to.equal(1);
    expect(interaction.responses.deferred).to.deep.equal([]);
    expect(interaction.responses.edited).to.deep.equal([
      { content: XP_KO.errors.PRODUCT_CONFLICT },
    ]);
    expect(message.components).to.have.length(3);
    expect(message.embeds).to.have.length(1);
  });

  it('keeps shop errors private when initial or component acknowledgement fails', async () => {
    for (const customId of [undefined, `xe:page:${alice}:1:-`]) {
      const interaction = shopInteraction({
        customId,
        message: {
          id: '777777777777777777',
          flags: new MessageFlagsBitField(MessageFlags.Ephemeral),
        },
      });
      const fail = async () => {
        throw new Error('Acknowledgement failed.');
      };
      interaction.deferReply = fail;
      interaction.deferUpdate = fail;
      await handleXpInteraction(
        interaction,
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      expect(interaction.responses.edited).to.deep.equal([]);
      expect(interaction.responses.immediate).to.deep.equal([
        { content: XP_KO.commandFailure, flags: MessageFlags.Ephemeral },
      ]);
    }
  });

  it('accepts omitted bot adjustment reasons while preserving supplied reasons and durable audit records', async () => {
    const command = (commandName, reason, key, userId = owner) => ({
      commandName,
      id: key,
      user: { id: userId },
      options: {
        getUser: () => ({ id: alice }),
        getInteger: () => 100,
        getString: () => reason,
      },
    });
    for (const [commandName, operation] of [
      [XP_KO.addCommand, 'add'],
      [XP_KO.removeCommand, 'remove'],
    ]) {
      for (const reason of [null, '시험 사유']) {
        const key = randomUUID();
        const interaction = command(commandName, reason, key);
        await economyReply(economy, interaction);
        await economyReply(economy, interaction);
        const audit = store.database
          .prepare(
            "SELECT details_json FROM xp_audit WHERE guild_id = ? AND action = 'xp.adjust' ORDER BY id DESC LIMIT 1",
          )
          .get(guildId);
        expect(JSON.parse(audit.details_json)).to.include({
          operation,
          reason: reason ?? XP_KO.adjustReasonOmitted,
          userId: alice,
          amount: 100,
        });
        const receipt = store.database
          .prepare(
            "SELECT response_json FROM xp_requests WHERE guild_id = ? AND user_id = ? AND action = 'xp.adjust' AND request_key = ?",
          )
          .get(guildId, owner, key);
        expect(JSON.parse(receipt.response_json).reason).to.equal(
          reason ?? XP_KO.adjustReasonOmitted,
        );
      }
    }
    expect(store.profile(guildId, alice).xp).to.equal(0);
    expect(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_audit WHERE action = 'xp.adjust'",
        )
        .get().n,
    ).to.equal(4);
    for (const commandName of [XP_KO.addCommand, XP_KO.removeCommand]) {
      await rejects(
        economyReply(economy, command(commandName, null, randomUUID(), bob)),
        'FORBIDDEN',
      );
      await rejects(
        economyReply(economy, command(commandName, '   ', randomUUID())),
        'INVALID_TRANSACTION',
      );
    }
    expect(store.profile(guildId, alice).xp).to.equal(0);
  });

  it('passes recipient-only mentions through public deferred gift replies', async () => {
    await credit(alice);
    let response,
      deferred = false;
    await handleXpInteraction(
      {
        guildId,
        id: '888888888888888888',
        commandName: XP_KO.giftCommand,
        user: { id: alice },
        isChatInputCommand: () => true,
        options: {
          getUser: () => ({ id: bob }),
          getInteger: (name) => (name === XP_KO.amountOption ? 5000 : null),
        },
        async deferReply(options) {
          deferred = true;
          expect(options).to.equal(undefined);
        },
        async editReply(value) {
          expect(deferred).to.equal(true);
          response = value;
        },
      },
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(response.content).to.equal(
      `### <@${bob}>님에게 4,250xp를 선물했습니다. (보낸 5,000xp · 수수료(15%) 차감 750xp)`,
    );
    expect(response.allowedMentions).to.deep.equal({
      parse: [],
      repliedUser: false,
      users: [bob],
    });
    expect(response.flags).to.equal(undefined);
  });

  for (const [commandName, operation, label] of [
    [XP_KO.addCommand, 'add', '추가'],
    [XP_KO.removeCommand, 'remove', '제거'],
  ]) {
    it(`passes target-only mentions through public deferred ${operation} adjustment replies`, async () => {
      if (operation === 'remove') await credit(bob);
      let response,
        deferred = false;
      await handleXpInteraction(
        {
          guildId,
          id: '888888888888888888',
          commandName,
          user: { id: owner },
          isChatInputCommand: () => true,
          options: {
            getUser: () => ({ id: bob }),
            getInteger: () => 100,
            getString: () => null,
          },
          async deferReply(options) {
            deferred = true;
            expect(options).to.equal(undefined);
          },
          async editReply(value) {
            expect(deferred).to.equal(true);
            response = value;
          },
        },
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      expect(response.content).to.equal(
        `### <@${bob}>님의 경험치를 ${label}했습니다. 100 xp · 사유: ${XP_KO.adjustReasonOmitted}`,
      );
      expect(response.allowedMentions).to.deep.equal({
        parse: [],
        repliedUser: false,
        users: [bob],
      });
      expect(response.flags).to.equal(undefined);
    });
  }

  it('defers commands before trusted membership and permission fetches', async () => {
    let deferred = false,
      response;
    const original = discord.member;
    discord.member = (id) => {
      expect(deferred).to.equal(true);
      return original(id);
    };
    await handleXpInteraction(
      {
        guildId,
        id: '888888888888888888',
        commandName: XP_KO.ordersCommand,
        user: { id: alice },
        isChatInputCommand: () => true,
        async deferReply() {
          deferred = true;
        },
        async editReply(value) {
          response = value;
        },
      },
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(response.content).to.equal(XP_KO.ordersEmpty);
    expect(response.flags).to.equal(undefined);
  });
});

describe('Renamed experience command options', () => {
  it('keeps every financial request identical for current and cached legacy options', async () => {
    const key = 'same-request';
    const reason = '가격 XP 사유';
    const cases = [
      [XP_KO.giftCommand, 'gift.send', { userId: bob, amount: 101, key }],
      ...['add', 'remove'].map((operation) => [
        operation === 'add' ? XP_KO.addCommand : XP_KO.removeCommand,
        'xp.adjust',
        { userId: bob, amount: 101, key, operation, reason },
      ]),
      ...Object.entries(XP_KO.games).map(([game, metadata]) => [
        metadata.command,
        ['oddEven', 'dice'].includes(game) ? 'pvp.create' : 'game.play',
        {
          game,
          amount: 101,
          ...(!['oddEven', 'dice'].includes(game) ? { choice: undefined } : {}),
          key,
          channelId: 'channel',
        },
      ]),
    ];
    for (const [commandName, action, input] of cases) {
      const calls = [];
      const economy = {
        guildId,
        store: { withMemberNames: (id, result) => result },
        pvp: {
          publish: async () => {},
          get: () => ({ id: 1, state: 'waiting' }),
          view: (match) => match,
        },
        async execute(actualAction, userId, actualInput, present) {
          calls.push({ action: actualAction, userId, input: actualInput });
          const result = {
            id: 1,
            displayName: '회원',
            ...actualInput,
            amountXp: actualInput.amount,
            receivedXp: 86,
            feeXp: 15,
            feePercent: 15,
            outcome: 'lose',
            multiplierMilli: 0,
            display: {
              items: [
                {
                  id: 'lose',
                  name: '꽝',
                  emoji: '💀',
                  multiplierMilli: 0,
                  weight: 1,
                },
              ],
            },
            payoutXp: 0,
            netXp: -101,
            rtp: 94,
            profile: { xp: 899 },
            candidateCount: 3,
            totalXp: 202,
            previewId: 'preview',
            expiresAt: Date.now() + 600000,
          };
          if (present)
            await present(result, new AbortController().signal, () => result);
          return result;
        },
      };
      for (const amountName of ['경험치', '금액']) {
        const result = await economyReply(economy, {
          commandName,
          id: key,
          user: { id: alice },
          channelId: 'channel',
          appPermissions: new PermissionsBitField([
            PermissionFlagsBits.EmbedLinks,
            PermissionFlagsBits.AttachFiles,
          ]),
          options: {
            getUser: () => ({ id: bob }),
            getRole: () => null,
            getInteger: (name) =>
              name === amountName
                ? 101
                : name === XP_KO.winnersOption
                  ? 2
                  : null,
            getString: (name) =>
              name === XP_KO.reasonOption ? reason : (input.choice ?? null),
          },
        });
        if (action === 'pvp.create')
          expect(result.content).to.equal(XP_KO.pvpWaitingAck);
        else
          expect(JSON.stringify(result)).to.include(
            action === 'gift.send' ? '101xp' : '101 xp',
          );
      }
      expect(calls).to.deep.equal([
        { action, userId: alice, input },
        { action, userId: alice, input },
      ]);
    }
  });
});

describe('Exact integer-milli game mathematics and persistence', () => {
  it('has exact gross 94% RTP at default slot stakes divisible by fifty and integral non-slot payout stakes', () => {
    for (const game of ['slots', 'wheel']) {
      const config = defaultGameSettings(game);
      const choices = ['oddEven', 'dice'].includes(game)
        ? config.outcomes.map((item) => item.id)
        : [undefined];
      for (const choice of choices) {
        expect(gameRtp(game, config, choice)).to.equal(94);
        for (const amount of game === 'slots' ? [50, 100, 1000] : [1000]) {
          let payoutWeighted = 0n,
            total = 0n;
          const sequences =
            config.mode === 'reels'
              ? config.outcomes.flatMap((first) =>
                  config.outcomes.flatMap((second) =>
                    config.outcomes.map((third) => [first, second, third]),
                  ),
                )
              : config.outcomes.map((item) => [item]);
          for (const sequence of sequences) {
            let draw = 0;
            const tickets = sequence.map((item) =>
              config.outcomes
                .slice(0, config.outcomes.indexOf(item))
                .reduce((sum, previous) => sum + previous.weight, 0),
            );
            const result = drawGame(
              game,
              config,
              amount,
              choice,
              () => tickets[draw++],
            );
            expect(Number.isSafeInteger(result.payoutMilli)).to.equal(true);
            expect(result.payoutMilli % 1000).to.equal(0);
            const weight = sequence.reduce(
              (product, item) => product * BigInt(item.weight),
              1n,
            );
            payoutWeighted += weight * BigInt(result.payoutMilli);
            total += weight;
          }
          expect(payoutWeighted * 100n).to.equal(
            BigInt(amount * 1000) * total * 94n,
          );
        }
      }
    }
  });

  it('derives basic tables and rejects unrepresentable milli rounding or invalid advanced tables', () => {
    expect(basicOutcomes('oddEven', 95)[0].multiplierMilli).to.equal(1900);
    expect(() => basicOutcomes('slots', 94.01)).to.throw('UNREPRESENTABLE_RTP');
    const store = new XpStore(':memory:');
    try {
      const actor = { userId: owner, roleIds: [] };
      for (const patch of [
        { slots: { outcomes: [], mode: 'advanced' } },
        { dice: { maxBetXp: 0 } },
        { wheel: { allowedChannelIds: ['invalid'] } },
        { slots: { mode: 'basic', targetRtp: 94.01 } },
      ])
        expect(() =>
          store.updateSettings(guildId, 'games', patch, 0, actor, 1),
        ).to.throw();
      const result = store.updateSettings(
        guildId,
        'games',
        {
          wheel: {
            mode: 'advanced',
            outcomes: [
              { id: 'lose', weight: 1, multiplierMilli: 0 },
              { id: 'win', weight: 1, multiplierMilli: 1800 },
            ],
          },
        },
        0,
        actor,
        1,
      );
      expect(result.value.wheel.targetRtp).to.equal(90);
      expect(defaultXpSettings('games').slots.targetRtp).to.equal(94);
      expect(() =>
        store.updateSettings(
          guildId,
          'gift',
          { feePercent: 0.001 },
          0,
          actor,
          1,
        ),
      ).to.throw('INVALID_SETTINGS');
    } finally {
      store.close();
    }
  });

  it('reopens versioned products, order recovery, fingerprints and nickname originals without losing state', async () => {
    const directory = `.xp-economy-${randomUUID()}`;
    mkdirSync(directory);
    let store;
    let economy;
    const current = new Map([owner, alice].map((id) => [id, human(id)]));
    const discord = {
      async member(id) {
        return structuredClone(current.get(id) ?? null);
      },
      async roles() {
        return [
          {
            id: roleId,
            name: '역할',
            dangerous: false,
            managed: false,
            manageable: true,
          },
        ];
      },
      async addRole(id, role) {
        current.get(id).roleIds.push(role);
      },
      async setNickname(id, nickname) {
        current.get(id).nickname = nickname;
      },
    };
    try {
      store = new XpStore(`${directory}/xp.sqlite`);
      for (const id of current.keys()) store.activate(guildId, id, 100, 1);
      economy = new XpEconomy(store, { guildId, discord, clock: () => 100 });
      await economy.execute('xp.adjust', owner, {
        userId: alice,
        amount: 100,
        operation: 'add',
        reason: '지급',
        key: 'persistent',
      });
      const { product } = await economy.execute('products.save', owner, {
        version: 0,
        product: {
          title: '영구역할',
          description: '',
          roleId,
          priceXp: 10,
          enabled: true,
          sortOrder: 0,
          categoryId: 'default',
        },
      });
      await economy.execute('purchase', alice, {
        productId: product.id,
        version: 1,
        key: 'purchase',
      });
      await economy.close();
      store.close();
      store = new XpStore(`${directory}/xp.sqlite`);
      economy = new XpEconomy(store, { guildId, discord, clock: () => 101 });
      expect((await economy.execute('shop.list', alice)).items[0]).to.include({
        purchased: true,
        roleLocked: true,
      });
      expect(
        (
          await economy.execute('xp.adjust', owner, {
            userId: alice,
            amount: 100,
            operation: 'add',
            reason: '지급',
            key: 'persistent',
          })
        ).profile.xp,
      ).to.equal(100);
      expect(store.profile(guildId, alice).xp).to.equal(90);
      expect(
        store.database.prepare('PRAGMA integrity_check').get().integrity_check,
      ).to.equal('ok');
    } finally {
      await economy?.close();
      store?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
