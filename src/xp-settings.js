import process from 'node:process';
import { XpError } from './xp-errors.js';
import { DEFAULT_LEVEL_FORMULA, validLevelFormula, XP_SETTINGS } from './xp.js';
import { XP_KO } from './xp-locale-ko.js';
import {
  DEFAULT_BLOCKED_ROLE_PERMISSIONS,
  ROLE_PERMISSION_CATALOG,
} from './xp-role-policy.js';
import {
  defaultGameSettings,
  validateGameSettings,
  XP_GAMES,
} from './xp-games.js';
import { validateForumRewardSettings } from './xp-forum-rewards.js';
import { validQuizSettings } from './xp-quiz.js';
import { validPersonalRoleSettings } from './xp-personal-roles.js';
import { validSanctionSettings, SANCTION_COMMANDS } from './xp-sanctions.js';

export function readXpOwnerId(environment = process.env) {
  const ownerId = environment.XP_OWNER_ID;
  if (typeof ownerId !== 'string' || !/^\d{17,20}$/.test(ownerId))
    throw new Error('Set a valid XP_OWNER_ID in private server configuration.');
  return ownerId;
}

export const XP_OWNER_ID = readXpOwnerId();
export const XP_OWNER_PERMISSIONS = Object.freeze([
  'access.manage',
  'rolepolicy.manage',
]);
export const XP_PERMISSIONS = Object.freeze([
  'activity.manage',
  'attendance.manage',
  'lifecycle.manage',
  'access.manage',
  'gift.manage',
  'nickname.manage',
  'levelroles.manage',
  'forumrewards.manage',
  'quiz.manage',
  'personalroles.manage',
  'sanctions.manage',
  'embeds.manage',
  'games.manage',
  'casinoban.manage',
  'raffle.manage',
  'shop.manage',
  'rolepolicy.manage',
  'xp.adjust',
  'raffle.execute',
  'orders.manage',
  'admin.view',
  'audit.view',
  'logs.manage',
]);

const defaults = {
  bot: { paused: false, changedAt: 0 },
  activity: {
    messageXp: XP_SETTINGS.messageXp,
    messageCooldownMs: XP_SETTINGS.messageCooldownMs,
    voiceXp: XP_SETTINGS.voiceXp,
    voiceMuteReductionPercent: (1 - XP_SETTINGS.mutedMultiplier) * 100,
    levelFormula: DEFAULT_LEVEL_FORMULA,
    excludedRoleIds: [],
    levelTips: {
      casinoMinPlays: 10,
      voiceMaxMinutes: 60,
      chatMaxMessages: 50,
      ...XP_KO.levelTipMessages,
    },
  },
  logs: {
    purchase: null,
    raffle: null,
    gift: null,
    xp: null,
    forum: null,
    quiz: null,
    personalRolePurchase: null,
    personalRoleManage: null,
  },
  rolepolicy: { blockedPermissions: [...DEFAULT_BLOCKED_ROLE_PERMISSIONS] },
  attendance: { rewardXp: XP_SETTINGS.attendanceXp },
  lifecycle: { resetOnLeave: true },
  access: { adminRoles: {} },
  gift: { enabled: true, feePercent: 15 },
  casinoban: { adminRoleIds: [] },
  nickname: { enabled: false, template: '[lv.{레벨}]', excludedRoleIds: [] },
  levelroles: { enabled: false, rules: [] },
  personalroles: {
    owners: [],
    channelIds: [],
    promotionCostXp: 25000,
    shop: {
      creationCostXp: 100000,
      quotaCostXp: 100000,
      channelCostXp: 500000,
      quotaMaxRecipients: 15,
      channelMinRecipients: 5,
      promotionEnabled: true,
      quotaEnabled: true,
      channelEnabled: true,
      creationEnabled: true,
    },
  },
  sanctions: {
    banThreshold: 0,
    verbalCheckRoles: [],
    commandRoles: Object.fromEntries(SANCTION_COMMANDS.map((key) => [key, []])),
  },
  forumrewards: { enabled: false, adminRoleIds: [], forums: [] },
  quiz: {
    enabled: false,
    showEndingForCompleted: false,
    questions: [],
    ending: { content: XP_KO.quiz.endingDefault },
    hintLimit: 3,
    hintDurationSeconds: 10,
    rewardXp: 0,
    rewardRoleIds: [],
  },
  raffle: {
    maxAmountXp: 10000,
    maxDurationMinutes: 1440,
    adminRoleIds: [],
    feeEnabled: true,
    feePercent: 15,
  },
  shop: {
    enabled: true,
    intro: XP_KO.shopHelp,
    categories: [{ id: 'default', name: XP_KO.defaultShopCategory }],
  },
  games: Object.fromEntries(
    XP_GAMES.map((game) => [game, defaultGameSettings(game)]),
  ),
};

function isObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

export function defaultXpSettings(section) {
  if (typeof section !== 'string' || !Object.hasOwn(defaults, section))
    throw new XpError('INVALID_SETTINGS');
  return structuredClone(defaults[section]);
}

export function validateXpSettings(section, patch, current) {
  const baseline = defaultXpSettings(section);
  if (
    !isObject(patch) ||
    Object.keys(patch).length === 0 ||
    Object.keys(patch).some((key) => !Object.hasOwn(baseline, key))
  ) {
    throw new XpError('INVALID_SETTINGS');
  }
  const value = { ...current, ...patch };
  if (section === 'personalroles' && isObject(value.shop)) {
    value.shop = { ...value.shop };
    for (const key of [
      'quotaMaxRecipients',
      'channelMinRecipients',
      'creationCostXp',
      'creationEnabled',
    ])
      if (!Object.hasOwn(value.shop, key))
        value.shop[key] = current.shop?.[key] ?? baseline.shop[key];
  }
  if (section === 'personalroles' && Array.isArray(value.owners))
    value.owners = value.owners.map((owner) => {
      const previous = current.owners?.find(
        (row) => row.userId === owner?.userId,
      );
      return {
        dedicatedChannelId: previous?.dedicatedChannelId ?? null,
        welcomeMessage: previous?.welcomeMessage ?? '',
        ...owner,
      };
    });
  if (section === 'personalroles' && !validPersonalRoleSettings(value))
    throw new XpError('INVALID_SETTINGS');
  if (section === 'sanctions' && !validSanctionSettings(value))
    throw new XpError('INVALID_SETTINGS');
  if (section === 'quiz' && !validQuizSettings(value))
    throw new XpError('INVALID_SETTINGS');
  if (
    section === 'levelroles' &&
    (typeof value.enabled !== 'boolean' ||
      !Array.isArray(value.rules) ||
      value.rules.length > 100 ||
      new Set(value.rules.map((rule) => rule?.roleId)).size !==
        value.rules.length ||
      value.rules.some(
        (rule) =>
          !isObject(rule) ||
          Object.keys(rule).sort().join(',') !==
            'fromLevel,removeLevel,roleId' ||
          typeof rule.roleId !== 'string' ||
          !/^\d{17,20}$/.test(rule.roleId) ||
          !Number.isSafeInteger(rule.fromLevel) ||
          rule.fromLevel < 0 ||
          (rule.removeLevel !== null &&
            (!Number.isSafeInteger(rule.removeLevel) ||
              rule.removeLevel <= rule.fromLevel)),
      ))
  )
    throw new XpError('INVALID_SETTINGS');
  if (
    section === 'forumrewards' &&
    !validateForumRewardSettings(value, isObject)
  )
    throw new XpError('INVALID_SETTINGS');
  if (
    section === 'bot' &&
    (typeof value.paused !== 'boolean' ||
      !Number.isSafeInteger(value.changedAt) ||
      value.changedAt < 0)
  )
    throw new XpError('INVALID_SETTINGS');
  if (section === 'activity') {
    if (!Object.hasOwn(value, 'excludedRoleIds')) value.excludedRoleIds = [];
    if (!Object.hasOwn(value, 'voiceMuteReductionPercent'))
      value.voiceMuteReductionPercent = baseline.voiceMuteReductionPercent;
    if (!Object.hasOwn(value, 'levelTips'))
      value.levelTips = baseline.levelTips;
    if (
      !isObject(value.levelTips) ||
      Object.keys(value.levelTips).some(
        (key) => !Object.hasOwn(baseline.levelTips, key),
      )
    )
      throw new XpError('INVALID_SETTINGS');
    value.levelTips = {
      ...baseline.levelTips,
      ...current.levelTips,
      ...value.levelTips,
    };
    const tips = value.levelTips;
    if (
      !Number.isSafeInteger(tips.casinoMinPlays) ||
      tips.casinoMinPlays < 1 ||
      tips.casinoMinPlays > 10000 ||
      !Number.isSafeInteger(tips.voiceMaxMinutes) ||
      tips.voiceMaxMinutes < 0 ||
      tips.voiceMaxMinutes > 1440 ||
      !Number.isSafeInteger(tips.chatMaxMessages) ||
      tips.chatMaxMessages < 0 ||
      tips.chatMaxMessages > 1000000 ||
      ['casinoText', 'voiceText', 'chatText', 'steadyText'].some(
        (key) =>
          typeof tips[key] !== 'string' ||
          !tips[key].trim() ||
          tips[key].length > 300 ||
          [...tips[key].matchAll(/\{[^{}]*\}/g)].some(
            (match) => key !== 'voiceText' || match[0] !== '{감소율}',
          ),
      )
    )
      throw new XpError('INVALID_SETTINGS');
    if (
      !Number.isSafeInteger(value.messageXp) ||
      value.messageXp < 0 ||
      value.messageXp > 1000000 ||
      !Number.isSafeInteger(value.voiceXp) ||
      value.voiceXp < 0 ||
      value.voiceXp > 1000000 ||
      !Number.isSafeInteger(value.voiceMuteReductionPercent) ||
      value.voiceMuteReductionPercent < 0 ||
      value.voiceMuteReductionPercent > 100 ||
      !Number.isSafeInteger(value.messageCooldownMs) ||
      value.messageCooldownMs < 0 ||
      value.messageCooldownMs > 86400000 ||
      !isObject(value.levelFormula) ||
      Object.keys(value.levelFormula).some(
        (key) => !Object.hasOwn(DEFAULT_LEVEL_FORMULA, key),
      ) ||
      !Array.isArray(value.excludedRoleIds) ||
      value.excludedRoleIds.length > 100 ||
      new Set(value.excludedRoleIds).size !== value.excludedRoleIds.length ||
      value.excludedRoleIds.some(
        (id) => typeof id !== 'string' || !/^\d{17,20}$/.test(id),
      )
    )
      throw new XpError('INVALID_SETTINGS');
    value.levelFormula = { ...current.levelFormula, ...value.levelFormula };
    if (!validLevelFormula(value.levelFormula))
      throw new XpError('INVALID_SETTINGS');
  }
  if (
    section === 'logs' &&
    Object.values(value).some(
      (id) =>
        id !== null && (typeof id !== 'string' || !/^\d{17,20}$/.test(id)),
    )
  )
    throw new XpError('INVALID_SETTINGS');
  if (
    section === 'rolepolicy' &&
    (!Array.isArray(value.blockedPermissions) ||
      value.blockedPermissions.length > ROLE_PERMISSION_CATALOG.length ||
      new Set(value.blockedPermissions).size !==
        value.blockedPermissions.length ||
      value.blockedPermissions.some(
        (id) =>
          !ROLE_PERMISSION_CATALOG.some((permission) => permission.id === id),
      ))
  )
    throw new XpError('INVALID_SETTINGS');
  if (
    section === 'attendance' &&
    (!Number.isSafeInteger(value.rewardXp) ||
      value.rewardXp < 0 ||
      !Number.isSafeInteger(value.rewardXp * 1000))
  ) {
    throw new XpError('INVALID_SETTINGS');
  }
  if (section === 'lifecycle' && typeof value.resetOnLeave !== 'boolean') {
    throw new XpError('INVALID_SETTINGS');
  }
  if (
    section === 'gift' &&
    (typeof value.enabled !== 'boolean' ||
      !Number.isFinite(value.feePercent) ||
      value.feePercent < 0 ||
      value.feePercent > 100 ||
      Math.abs(value.feePercent * 100 - Math.round(value.feePercent * 100)) >
        1e-8)
  )
    throw new XpError('INVALID_SETTINGS');
  if (section === 'shop') {
    if (
      typeof value.enabled !== 'boolean' ||
      typeof value.intro !== 'string' ||
      value.intro.length > 4096 ||
      !Array.isArray(value.categories) ||
      value.categories.length < 1 ||
      value.categories.length > 100 ||
      value.categories.some(
        (category) =>
          !isObject(category) ||
          Object.keys(category).some((key) => !['id', 'name'].includes(key)) ||
          typeof category.id !== 'string' ||
          !/^[A-Za-z0-9_-]{1,80}$/.test(category.id) ||
          typeof category.name !== 'string' ||
          !category.name.trim() ||
          category.name.length > 100,
      ) ||
      new Set(value.categories.map((category) => category.id)).size !==
        value.categories.length ||
      new Set(value.categories.map((category) => category.name.trim())).size !==
        value.categories.length
    )
      throw new XpError('INVALID_SETTINGS');
    value.categories = value.categories.map((category) => ({
      id: category.id,
      name: category.name.trim(),
    }));
  }
  if (
    section === 'nickname' &&
    (typeof value.enabled !== 'boolean' ||
      typeof value.template !== 'string' ||
      value.template.split('{레벨}').length !== 2 ||
      Array.from(value.template.replace('{레벨}', '99999999')).length > 24 ||
      /[\r\n]/.test(value.template) ||
      !Array.isArray(value.excludedRoleIds) ||
      value.excludedRoleIds.length > 100 ||
      new Set(value.excludedRoleIds).size !== value.excludedRoleIds.length ||
      value.excludedRoleIds.some((id) => !/^\d{17,20}$/.test(id)))
  )
    throw new XpError('INVALID_SETTINGS');
  if (section === 'raffle') {
    for (const [field, max] of [
      ['maxAmountXp', 1000000],
      ['maxDurationMinutes', 10080],
    ]) {
      if (
        !Number.isSafeInteger(value[field]) ||
        value[field] < 1 ||
        value[field] > max
      )
        throw new XpError('INVALID_SETTINGS');
    }
    if (
      typeof value.feeEnabled !== 'boolean' ||
      !Number.isFinite(value.feePercent) ||
      value.feePercent < 0 ||
      value.feePercent > 100 ||
      Math.abs(value.feePercent * 100 - Math.round(value.feePercent * 100)) >
        1e-8
    )
      throw new XpError('INVALID_SETTINGS');
  }
  if (
    ['raffle', 'casinoban'].includes(section) &&
    (!Array.isArray(value.adminRoleIds) ||
      value.adminRoleIds.length > 100 ||
      new Set(value.adminRoleIds).size !== value.adminRoleIds.length ||
      value.adminRoleIds.some(
        (id) => typeof id !== 'string' || !/^\d{17,20}$/.test(id),
      ))
  )
    throw new XpError('INVALID_SETTINGS');
  if (section === 'games') {
    for (const game of XP_GAMES) {
      if (!isObject(value[game])) throw new XpError('INVALID_SETTINGS');
      value[game] = validateGameSettings(
        game,
        { ...current[game], ...value[game] },
        current[game],
      );
    }
  }
  if (section === 'access') {
    if (
      !isObject(value.adminRoles) ||
      Object.keys(value.adminRoles).length > 100 ||
      Object.entries(value.adminRoles).some(
        ([roleId, permissions]) =>
          !/^\d{17,20}$/.test(roleId) ||
          !Array.isArray(permissions) ||
          permissions.length > XP_PERMISSIONS.length ||
          new Set(permissions).size !== permissions.length ||
          permissions.some(
            (permission) =>
              !XP_PERMISSIONS.includes(permission) ||
              XP_OWNER_PERMISSIONS.includes(permission),
          ),
      )
    ) {
      throw new XpError('INVALID_SETTINGS');
    }
  }
  return structuredClone(value);
}

export function canManageXpSettings(userId, roleIds, access, section) {
  defaultXpSettings(section);
  return canManage(userId, roleIds, access, `${section}.manage`);
}

export function canManage(userId, roleIds, access, permission) {
  if (!XP_PERMISSIONS.includes(permission)) return false;
  if (userId === XP_OWNER_ID) return true;
  if (XP_OWNER_PERMISSIONS.includes(permission)) return false;
  if (
    !Array.isArray(roleIds) ||
    roleIds.some(
      (roleId) => typeof roleId !== 'string' || !/^\d{17,20}$/.test(roleId),
    )
  )
    throw new XpError('INVALID_SETTINGS');
  return roleIds.some((roleId) =>
    access?.adminRoles?.[roleId]?.includes(permission),
  );
}
