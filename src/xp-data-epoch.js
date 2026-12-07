import { XpError } from './xp-errors.js';

export function xpDataEpoch(database, guildId) {
  const row = database
    .prepare(
      `SELECT action, details_json FROM xp_audit
       WHERE guild_id = ? AND action IN ('migration.reset', 'migration.resume')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(guildId);
  if (!row) return null;
  const details = JSON.parse(row.details_json);
  if (
    !details ||
    typeof details.epoch !== 'string' ||
    !/^[a-f0-9]{64}$/.test(details.epoch) ||
    !Number.isSafeInteger(details.cutoverAt) ||
    details.cutoverAt < 0
  )
    throw new Error('Invalid migration cutover metadata.');
  return {
    epoch: details.epoch,
    cutoverAt: details.cutoverAt,
    pending: row.action === 'migration.reset',
  };
}

export function assertXpMigrationReady(database, guildId) {
  if (xpDataEpoch(database, guildId)?.pending)
    throw new XpError('MIGRATION_PENDING');
}

export function assertXpDiscordEpoch(database, guildId, interaction) {
  const migration = xpDataEpoch(database, guildId);
  if (!migration) return;
  assertXpMigrationReady(database, guildId);
  for (const id of [interaction.id, interaction.message?.id].filter(Boolean)) {
    if (
      !/^\d{17,20}$/.test(id) ||
      (BigInt(id) >> 22n) + 1420070400000n <= BigInt(migration.cutoverAt)
    )
      throw new XpError('STALE_REQUEST');
  }
}

export function assertXpRequestEpoch(database, guildId, key) {
  const migration = xpDataEpoch(database, guildId);
  if (!migration) return;
  if (migration.pending) throw new XpError('MIGRATION_PENDING');
  if (key.startsWith(`m:${migration.epoch}:`)) return;
  const discordId =
    /^\d{17,20}$/.exec(key)?.[0] ??
    /^shop:(\d{17,20}):\d{1,16}:\d{1,16}(?::[a-f0-9]{16})?$/.exec(key)?.[1];
  if (
    discordId &&
    (BigInt(discordId) >> 22n) + 1420070400000n > BigInt(migration.cutoverAt)
  )
    return;
  throw new XpError('STALE_REQUEST');
}
