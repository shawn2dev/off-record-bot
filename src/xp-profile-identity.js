import { XpError } from './xp-errors.js';
import { XP_KO } from './xp-locale-ko.js';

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
