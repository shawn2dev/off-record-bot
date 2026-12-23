import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { XpError } from './xp-errors.js';
import { XP_KO } from './xp-locale-ko.js';
import { CASINO_BAN_ROLE_ID } from './xp-games.js';

export const DEFAULT_BLOCKED_ROLE_PERMISSIONS = Object.freeze([
  'Administrator',
  'ManageGuild',
  'ManageRoles',
  'ManageChannels',
  'ManageWebhooks',
  'KickMembers',
  'BanMembers',
  'ModerateMembers',
  'MentionEveryone',
  'ManageMessages',
  'ManageNicknames',
  'ViewAuditLog',
  'ManageGuildExpressions',
  'ManageThreads',
  'ManageEvents',
]);

export const ROLE_PERMISSION_CATALOG = Object.freeze(
  Object.entries(XP_KO.rolePermissions).map(([id, label]) => {
    if (typeof PermissionFlagsBits[id] !== 'bigint')
      throw new Error(`Unsupported role permission: ${id}`);
    return Object.freeze({
      id,
      label,
      defaultBlocked: DEFAULT_BLOCKED_ROLE_PERMISSIONS.includes(id),
    });
  }),
);

export function blockedRolePermissions(permissionBits, blocked) {
  if (typeof permissionBits !== 'string' || !/^\d{1,30}$/.test(permissionBits))
    throw new XpError('INVALID_ROLE_PERMISSIONS');
  const permissions = new PermissionsBitField(BigInt(permissionBits));
  return blocked.filter((id) => permissions.has(PermissionFlagsBits[id]));
}

export function isUnsafeShopRole(
  role,
  guildId,
  store,
  { allowPersonalRole = false } = {},
) {
  const blocked = store.settings(guildId, 'rolepolicy').value
    .blockedPermissions;
  const dangerous =
    role?.permissionBits === undefined
      ? role?.dangerous
      : blockedRolePermissions(role.permissionBits, blocked).length > 0;
  const personal =
    !allowPersonalRole &&
    store
      .settings(guildId, 'personalroles')
      .value.owners.some((owner) =>
        [owner.personalRoleId, owner.sharedRoleId].includes(role?.id),
      );
  return Boolean(
    !role ||
    personal ||
    role.id === CASINO_BAN_ROLE_ID ||
    role.id === guildId ||
    role.managed ||
    dangerous ||
    !role.manageable ||
    Object.hasOwn(
      store.settings(guildId, 'access').value.adminRoles,
      role.id,
    ) ||
    store.settings(guildId, 'raffle').value.adminRoleIds.includes(role.id) ||
    store.settings(guildId, 'casinoban').value.adminRoleIds.includes(role.id),
  );
}

export function assertSafeShopRole(role, guildId, store, options) {
  if (isUnsafeShopRole(role, guildId, store, options))
    throw new XpError('UNSAFE_ROLE');
  return role;
}
