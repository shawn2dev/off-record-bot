import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { verifyXpLedger, invalidateXpAuth } from './xp-api-maintenance.js';

export async function hostingDatabaseTask(input) {
  const database = new DatabaseSync(input.file, {
    readOnly: input.action === 'snapshot',
    allowExtension: false,
  });
  try {
    database.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000;');
    if (input.action === 'snapshot') {
      database.prepare('VACUUM INTO ?').run(input.destination);
      return {};
    }
    const schema = database
      .prepare(
        'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name',
      )
      .all();
    const normalize = (rows) =>
      JSON.stringify(
        rows.map((row) => ({
          ...row,
          sql: row.sql?.trim(),
        })),
      );
    const authVersion = database
      .prepare('SELECT MAX(version) AS version FROM xp_auth_schema')
      .get().version;
    const expectedSchema =
      authVersion === 1
        ? input.schema.filter((row) => row.tbl_name !== 'xp_auth_refresh')
        : input.schema;
    if (
      database.prepare('PRAGMA user_version').get().user_version !==
        input.version ||
      normalize(schema) !== normalize(expectedSchema) ||
      ![1, 2].includes(authVersion)
    )
      throw new Error('HOST_DB_INCOMPATIBLE');
    if (
      database.prepare('PRAGMA integrity_check').get().integrity_check !==
        'ok' ||
      database.prepare('PRAGMA foreign_key_check').get()
    )
      throw new Error('HOST_DB_INVALID');
    const quote = (name) => `"${name.replaceAll('"', '""')}"`;
    for (const table of schema.filter((entry) => entry.type === 'table')) {
      const columns = database
        .prepare('SELECT name FROM pragma_table_info(?)')
        .all(table.name);
      for (const { name } of columns.filter((column) =>
        column.name.endsWith('_json'),
      )) {
        const column = quote(name);
        if (
          database
            .prepare(
              `SELECT 1 FROM ${quote(table.name)} WHERE ${column} IS NOT NULL AND NOT json_valid(${column}) LIMIT 1`,
            )
            .get()
        )
          throw new Error('HOST_DB_INVALID');
      }
    }
    const { defaultXpSettings, validateXpSettings, XP_OWNER_ID } =
      await import('./xp-settings.js');
    const { unifiedSlotSettings } = await import('./xp-games.js');
    if (
      database
        .prepare(
          'SELECT 1 FROM xp_settings WHERE length(value_json) > 1048576 LIMIT 1',
        )
        .get()
    )
      throw new Error('HOST_DB_INVALID');
    for (const row of database
      .prepare('SELECT section, value_json FROM xp_settings')
      .iterate()) {
      const value = JSON.parse(row.value_json);
      if (row.section === 'games') {
        value.slots = unifiedSlotSettings(value.slots);
        for (const config of Object.values(value))
          delete config.cooldownSeconds;
      }
      validateXpSettings(row.section, value, defaultXpSettings(row.section));
    }
    const runtime = database
      .prepare('SELECT guild_id FROM xp_runtime WHERE id = 1')
      .get();
    if (
      (runtime && runtime.guild_id !== input.guildId) ||
      (!runtime &&
        !database
          .prepare('SELECT 1 FROM xp_members WHERE guild_id = ? LIMIT 1')
          .get(input.guildId))
    )
      throw new Error('HOST_DB_GUILD');
    const ledger = verifyXpLedger(database);
    if (!ledger.valid) throw new Error('HOST_DB_INVALID');
    database.exec('PRAGMA journal_mode = DELETE;');
    if (!runtime) {
      database
        .prepare(
          'INSERT INTO xp_runtime (id, guild_id, version, updated_at, updated_by) VALUES (1, ?, 0, ?, ?)',
        )
        .run(input.guildId, Date.now(), XP_OWNER_ID);
    }
    invalidateXpAuth(database);
    database.exec('DELETE FROM xp_voice;');
    return {
      schemaVersion: input.version,
      members: ledger.membersChecked,
      transactions: ledger.transactionsChecked,
    };
  } finally {
    database.close();
  }
}

if (parentPort) {
  try {
    parentPort.postMessage({ result: await hostingDatabaseTask(workerData) });
  } catch (error) {
    const code = /^HOST_DB_/.test(error.message)
      ? error.message
      : 'HOST_DB_INVALID';
    parentPort.postMessage({ error: code });
  }
}
