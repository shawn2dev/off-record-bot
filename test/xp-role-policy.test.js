import { expect } from 'chai';
import { describe, it } from 'mocha';
import { PermissionFlagsBits } from 'discord.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XpStore } from '../src/xp-store.js';
import {
  XP_OWNER_ID,
  canManage,
  defaultXpSettings,
  validateXpSettings,
} from '../src/xp-settings.js';
import {
  ROLE_PERMISSION_CATALOG,
  DEFAULT_BLOCKED_ROLE_PERMISSIONS,
  blockedRolePermissions,
  assertSafeShopRole,
} from '../src/xp-role-policy.js';

describe('Owner-only shop role permission policy', () => {
  it('persists the guild policy across store restarts without a new schema', () => {
    const directory = mkdtempSync(join(tmpdir(), 'off-record-role-policy-'));
    const filename = join(directory, 'xp.sqlite');
    const guild = '111111111111111111';
    let store = new XpStore(filename);
    try {
      const saved = store.updateSettings(
        guild,
        'rolepolicy',
        { blockedPermissions: ['MentionEveryone', 'ViewChannel'] },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        1,
      );
      store.close();
      store = new XpStore(filename);
      expect(store.settings(guild, 'rolepolicy')).to.deep.equal(saved);
      expect(
        store.database.prepare('PRAGMA user_version').get().user_version,
      ).to.equal(16);
    } finally {
      store.close();
      rmSync(directory, { recursive: true });
    }
  });

  it('covers every installed Discord permission bit once with Korean labels and unchanged defaults', () => {
    const catalogBits = ROLE_PERMISSION_CATALOG.map(
      ({ id }) => PermissionFlagsBits[id],
    );
    expect(new Set(catalogBits)).to.deep.equal(
      new Set(Object.values(PermissionFlagsBits)),
    );
    expect(new Set(catalogBits).size).to.equal(catalogBits.length);
    expect(
      ROLE_PERMISSION_CATALOG.every(({ label }) => /[가-힣]/.test(label)),
    ).to.equal(true);
    expect(
      ROLE_PERMISSION_CATALOG.filter(
        ({ defaultBlocked }) => defaultBlocked,
      ).map(({ id }) => id),
    ).to.have.members(DEFAULT_BLOCKED_ROLE_PERMISSIONS);
    expect(defaultXpSettings('rolepolicy').blockedPermissions).to.deep.equal(
      DEFAULT_BLOCKED_ROLE_PERMISSIONS,
    );
  });

  it('validates the full catalog, empty policies and rejects unknown, duplicate and malformed settings', () => {
    const current = defaultXpSettings('rolepolicy');
    expect(
      validateXpSettings('rolepolicy', { blockedPermissions: [] }, current),
    ).to.deep.equal({ blockedPermissions: [] });
    const all = ROLE_PERMISSION_CATALOG.map(({ id }) => id);
    expect(
      validateXpSettings('rolepolicy', { blockedPermissions: all }, current)
        .blockedPermissions,
    ).to.deep.equal(all);
    for (const patch of [
      { blockedPermissions: 'MentionEveryone' },
      { blockedPermissions: ['MentionEveryone', 'MentionEveryone'] },
      { blockedPermissions: ['UnknownPermission'] },
      { blockedPermissions: ['ManageEmojisAndStickers'] },
      { blockedPermissions: [null] },
      { blockedPermissions: [], enabled: true },
    ]) {
      expect(() => validateXpSettings('rolepolicy', patch, current)).to.throw(
        'INVALID_SETTINGS',
      );
    }
    expect(defaultXpSettings('rolepolicy')).to.deep.equal(current);
  });

  it('never delegates policy management even when an access record is forged and keeps guild policies isolated and audited', () => {
    const guild = '111111111111111111';
    const other = '222222222222222222';
    const admin = '333333333333333333';
    const access = {
      adminRoles: { [admin]: ['rolepolicy.manage', 'shop.manage'] },
    };
    expect(canManage(other, [admin], access, 'rolepolicy.manage')).to.equal(
      false,
    );
    expect(canManage(XP_OWNER_ID, [], access, 'rolepolicy.manage')).to.equal(
      true,
    );
    expect(() =>
      validateXpSettings('access', access, defaultXpSettings('access')),
    ).to.throw('INVALID_SETTINGS');
    const store = new XpStore(':memory:');
    try {
      expect(() =>
        store.updateSettings(
          guild,
          'rolepolicy',
          { blockedPermissions: [] },
          0,
          { userId: other, roleIds: [admin] },
          1,
        ),
      ).to.throw('FORBIDDEN');
      const saved = store.updateSettings(
        guild,
        'rolepolicy',
        { blockedPermissions: [] },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        1,
      );
      expect(store.settings(guild, 'rolepolicy')).to.deep.equal(saved);
      expect(
        store.settings('other-guild', 'rolepolicy').value.blockedPermissions,
      ).to.deep.equal(DEFAULT_BLOCKED_ROLE_PERMISSIONS);
      expect(() =>
        store.updateSettings(
          guild,
          'rolepolicy',
          { blockedPermissions: ['MentionEveryone'] },
          0,
          { userId: XP_OWNER_ID, roleIds: [] },
          2,
        ),
      ).to.throw('SETTINGS_CONFLICT');
      expect(
        store.database
          .prepare('SELECT actor_id,action FROM xp_audit WHERE guild_id = ?')
          .get(guild),
      ).to.include({
        actor_id: XP_OWNER_ID,
        action: 'settings',
      });
    } finally {
      store.close();
    }
  });

  it('uses effective administrator permissions and rejects malformed bitfields instead of silently allowing roles', () => {
    expect(
      blockedRolePermissions(String(PermissionFlagsBits.Administrator), [
        'MentionEveryone',
      ]),
    ).to.deep.equal(['MentionEveryone']);
    expect(
      blockedRolePermissions(String(PermissionFlagsBits.Administrator), []),
    ).to.deep.equal([]);
    expect(
      blockedRolePermissions(String(PermissionFlagsBits.MentionEveryone), [
        'ManageRoles',
      ]),
    ).to.deep.equal([]);
    for (const bits of [undefined, 0, '-1', 'invalid', '1'.repeat(31)]) {
      expect(() =>
        blockedRolePermissions(bits, DEFAULT_BLOCKED_ROLE_PERMISSIONS),
      ).to.throw('INVALID_ROLE_PERMISSIONS');
    }
  });

  it('keeps managed, hierarchy and configured administrator role exclusions even with no blocked permissions', () => {
    const store = new XpStore(':memory:');
    const guild = '111111111111111111';
    const role = {
      id: '222222222222222222',
      manageable: true,
      managed: false,
      permissionBits: String(PermissionFlagsBits.Administrator),
    };
    try {
      store.updateSettings(
        guild,
        'rolepolicy',
        { blockedPermissions: [] },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        1,
      );
      expect(assertSafeShopRole(role, guild, store)).to.equal(role);
      for (const unsafe of [
        null,
        { ...role, id: guild },
        { ...role, managed: true },
        { ...role, manageable: false },
      ]) {
        expect(() => assertSafeShopRole(unsafe, guild, store)).to.throw(
          'UNSAFE_ROLE',
        );
      }
      store.updateSettings(
        guild,
        'access',
        { adminRoles: { [role.id]: ['shop.manage'] } },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        2,
      );
      expect(() => assertSafeShopRole(role, guild, store)).to.throw(
        'UNSAFE_ROLE',
      );
      const raffleRole = { ...role, id: '333333333333333333' };
      store.updateSettings(
        guild,
        'raffle',
        { adminRoleIds: [raffleRole.id] },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        3,
      );
      expect(() => assertSafeShopRole(raffleRole, guild, store)).to.throw(
        'UNSAFE_ROLE',
      );
      const casinoRole = { ...role, id: '444444444444444444' };
      store.updateSettings(
        guild,
        'casinoban',
        { adminRoleIds: [casinoRole.id] },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        4,
      );
      expect(() => assertSafeShopRole(casinoRole, guild, store)).to.throw(
        'UNSAFE_ROLE',
      );
    } finally {
      store.close();
    }
  });
});
