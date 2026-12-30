import { defaultXpSettings } from './xp-settings.js';
import { validateGameSettings, XP_PVP_GAMES } from './xp-games.js';
import { roundXpMilli } from './xp.js';

const SCHEMA_VERSION = 37;

function attendanceSummarySql(filter = '') {
  return `
    INSERT OR REPLACE INTO xp_attendance_summary
      (guild_id, user_id, total, last_day, last_streak)
    SELECT guild_id, user_id, COUNT(*), MAX(day),
      SUM(CASE WHEN julianday(last_day) - julianday(day) = position - 1
        THEN 1 ELSE 0 END)
    FROM (
      SELECT guild_id, user_id, day,
        MAX(day) OVER (PARTITION BY guild_id, user_id) AS last_day,
        ROW_NUMBER() OVER (PARTITION BY guild_id, user_id ORDER BY day DESC) AS position
      FROM xp_attendance ${filter}
    ) GROUP BY guild_id, user_id;
  `;
}

function archivedAttendanceSummarySql(filter = '') {
  return `
    INSERT OR REPLACE INTO xp_attendance_summary
      (guild_id,user_id,total,last_day,last_streak)
    WITH raw AS (
      SELECT guild_id,user_id,COUNT(*) AS total,MAX(day) AS last_day,
        SUM(CASE WHEN julianday(last_day)-julianday(day)=position-1 THEN 1 ELSE 0 END) AS last_streak
      FROM (
        SELECT guild_id,user_id,day,
          MAX(day) OVER (PARTITION BY guild_id,user_id) AS last_day,
          ROW_NUMBER() OVER (PARTITION BY guild_id,user_id ORDER BY day DESC) AS position
        FROM xp_attendance ${filter}
      ) GROUP BY guild_id,user_id
    ), archived AS (SELECT * FROM xp_attendance_archive ${filter}),
    members AS (
      SELECT guild_id,user_id FROM raw UNION SELECT guild_id,user_id FROM archived
    )
    SELECT m.guild_id,m.user_id,COALESCE(r.total,0)+COALESCE(a.total,0),
      COALESCE(r.last_day,a.last_day),
      CASE WHEN r.last_day IS NULL THEN a.last_streak
        WHEN julianday(r.last_day)-julianday(a.last_day)=r.last_streak
          THEN r.last_streak+a.last_streak ELSE r.last_streak END
    FROM members m LEFT JOIN raw r USING(guild_id,user_id)
    LEFT JOIN archived a USING(guild_id,user_id);
  `;
}

function refreshAttendanceSql(reference, archived = false) {
  const filter = `WHERE guild_id = ${reference}.guild_id AND user_id = ${reference}.user_id`;
  return `DELETE FROM xp_attendance_summary ${filter}; ${archived ? archivedAttendanceSummarySql(filter) : attendanceSummarySql(filter)}`;
}

export function assertXpSchema(database) {
  const version = database.prepare('PRAGMA user_version').get().user_version;
  if (version > SCHEMA_VERSION) {
    throw new Error('The XP database schema is newer than this application.');
  }
}

export function migrateXpDatabase(database, onBalanceRounded) {
  assertXpSchema(database);
  const version = database.prepare('PRAGMA user_version').get().user_version;
  if (version === SCHEMA_VERSION) return;
  database.exec('BEGIN IMMEDIATE');
  try {
    assertXpSchema(database);
    if (
      database.prepare('PRAGMA user_version').get().user_version ===
      SCHEMA_VERSION
    ) {
      database.exec('COMMIT');
      return;
    }
    if (version < 1) {
      database.exec(`
      ALTER TABLE xp_members ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE xp_members ADD COLUMN reset_version INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE xp_members ADD COLUMN joined_at INTEGER;
      CREATE TABLE xp_settings (
        guild_id TEXT NOT NULL, section TEXT NOT NULL,
        version INTEGER NOT NULL, value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL,
        PRIMARY KEY (guild_id, section)
      );
      CREATE TABLE xp_audit (
        id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL,
        actor_id TEXT NOT NULL, action TEXT NOT NULL,
        details_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX xp_audit_guild ON xp_audit (guild_id, id DESC);
      CREATE TABLE xp_ledger (
        id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
        operation_key TEXT NOT NULL, kind TEXT NOT NULL,
        delta_milli INTEGER NOT NULL,
        balance_after INTEGER NOT NULL CHECK (balance_after BETWEEN 0 AND 9007199254740991),
        reset_version INTEGER NOT NULL, request_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (guild_id, user_id, operation_key)
      );
      CREATE INDEX xp_ledger_member ON xp_ledger (guild_id, user_id, id DESC);
      CREATE TABLE xp_jobs (
        id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind = 'nickname'),
        generation INTEGER NOT NULL, reset_version INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'processing', 'completed', 'review', 'cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL,
        claimed_until INTEGER, claim_token TEXT, error_code TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX xp_jobs_due ON xp_jobs (state, available_at, id);
    `);
      const invalid = database
        .prepare(
          `SELECT 1 FROM xp_members WHERE typeof(xp_milli) != 'integer'
          OR xp_milli < 0 OR xp_milli > 9007199254740991 LIMIT 1`,
        )
        .get();
      if (invalid)
        throw new Error('An existing XP balance exceeds the safe range.');
      database
        .prepare(
          `
        INSERT INTO xp_ledger (
          guild_id, user_id, operation_key, kind, delta_milli,
          balance_after, reset_version, request_json, created_at
        )
        SELECT guild_id, user_id, 'opening:v1', 'opening', xp_milli,
          xp_milli, 0, '{}', ? FROM xp_members
      `,
        )
        .run(Date.now());
    }
    if (version < 2) {
      database.exec(`
        CREATE TABLE xp_requests (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL, action TEXT NOT NULL,
          request_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
          response_json TEXT NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, user_id, action, request_key)
        );
        CREATE TABLE xp_products (
          id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, version INTEGER NOT NULL,
          title TEXT NOT NULL, description TEXT NOT NULL, role_id TEXT NOT NULL,
          price_xp INTEGER NOT NULL CHECK (price_xp > 0),
          enabled INTEGER NOT NULL, sort_order INTEGER NOT NULL,
          role_locked INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
        );
        CREATE INDEX xp_products_list ON xp_products (guild_id, sort_order, id);
        CREATE UNIQUE INDEX xp_products_active_role ON xp_products (guild_id, role_id) WHERE enabled = 1;
        CREATE TRIGGER xp_products_immutable_role BEFORE UPDATE OF role_id ON xp_products
          WHEN OLD.role_locked = 1 AND OLD.role_id != NEW.role_id
          BEGIN SELECT RAISE(ABORT, 'ROLE_LOCKED'); END;
        CREATE TRIGGER xp_products_immutable_lock BEFORE UPDATE OF role_locked ON xp_products
          WHEN OLD.role_locked = 1 AND NEW.role_locked != 1
          BEGIN SELECT RAISE(ABORT, 'ROLE_LOCKED'); END;
        CREATE TABLE xp_orders (
          id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          product_id INTEGER NOT NULL, product_version INTEGER NOT NULL,
          snapshot_json TEXT NOT NULL, role_id TEXT NOT NULL, amount_milli INTEGER NOT NULL,
          generation INTEGER NOT NULL, reset_version INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending','processing','completed','review','refunded','refund_forfeited')),
          attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL,
          claimed_until INTEGER, claim_token TEXT, error_code TEXT,
          refund_milli INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE INDEX xp_orders_due ON xp_orders (guild_id, state, available_at, id);
        CREATE INDEX xp_orders_member ON xp_orders (guild_id, user_id, id DESC);
        CREATE TRIGGER xp_orders_immutable_role BEFORE UPDATE OF role_id ON xp_orders
          WHEN OLD.role_id != NEW.role_id
          BEGIN SELECT RAISE(ABORT, 'ROLE_LOCKED'); END;
        CREATE UNIQUE INDEX xp_orders_unique_pending ON xp_orders (guild_id, user_id, role_id)
          WHERE state IN ('pending','processing','review');
        CREATE TABLE xp_entitlements (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL, role_id TEXT NOT NULL,
          product_id INTEGER NOT NULL, order_id INTEGER NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, user_id, role_id)
        );
        CREATE TABLE xp_game_rounds (
          id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          game TEXT NOT NULL, amount_xp INTEGER NOT NULL, payout_milli INTEGER NOT NULL,
          outcome TEXT NOT NULL, choice TEXT, settings_version INTEGER NOT NULL,
          snapshot_json TEXT NOT NULL, generation INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX xp_games_cooldown ON xp_game_rounds (guild_id, user_id, game, created_at DESC);
        CREATE TABLE xp_raffles (
          id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, actor_id TEXT NOT NULL,
          role_id TEXT, winners INTEGER NOT NULL, amount_xp INTEGER NOT NULL,
          candidates_json TEXT NOT NULL, winners_json TEXT, results_json TEXT,
          settings_version INTEGER NOT NULL, state TEXT NOT NULL,
          expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE INDEX xp_raffles_actor ON xp_raffles (guild_id, actor_id, created_at DESC);
        CREATE TABLE xp_nicknames (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          original_nickname TEXT, base_name TEXT NOT NULL, applied_name TEXT,
          applied_prefix TEXT, desired_name TEXT, generation INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending', error_code TEXT, updated_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, user_id)
        );
        CREATE TABLE xp_nickname_sweeps (
          guild_id TEXT PRIMARY KEY, after_user_id TEXT NOT NULL DEFAULT '',
          active INTEGER NOT NULL DEFAULT 1
        );
        INSERT INTO xp_nickname_sweeps (guild_id)
          SELECT DISTINCT guild_id FROM xp_members WHERE active = 1;
        CREATE TABLE xp_message_receipts (
          message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL
        );
        INSERT OR IGNORE INTO xp_message_receipts (message_id, guild_id, user_id)
          SELECT substr(operation_key, 9), guild_id, user_id FROM xp_ledger WHERE kind = 'message';
      `);
      if (
        database
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'xp_messages'",
          )
          .get()
      ) {
        database.exec(`INSERT OR IGNORE INTO xp_message_receipts (message_id, guild_id, user_id)
          SELECT message_id, '', '' FROM xp_messages`);
      }
    }
    if (version < 3) {
      database.exec(`
        CREATE TABLE xp_attendance_summary (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          total INTEGER NOT NULL CHECK (total > 0),
          last_day TEXT NOT NULL,
          last_streak INTEGER NOT NULL CHECK (last_streak > 0),
          PRIMARY KEY (guild_id, user_id)
        );
        CREATE INDEX xp_attendance_summary_day ON xp_attendance_summary (guild_id, last_day);
        ${attendanceSummarySql()}
        CREATE TRIGGER xp_attendance_insert_summary AFTER INSERT ON xp_attendance
          BEGIN ${refreshAttendanceSql('NEW')} END;
        CREATE TRIGGER xp_attendance_delete_summary AFTER DELETE ON xp_attendance
          BEGIN ${refreshAttendanceSql('OLD')} END;
        CREATE TRIGGER xp_attendance_update_summary AFTER UPDATE ON xp_attendance
          BEGIN ${refreshAttendanceSql('OLD')} ${refreshAttendanceSql('NEW')} END;
      `);
    }
    if (version < 4) {
      database.exec(`
        CREATE TABLE xp_member_names (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          display_name TEXT NOT NULL CHECK (length(display_name) > 0),
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, user_id)
        );
        INSERT INTO xp_member_names (guild_id, user_id, display_name, updated_at)
          SELECT guild_id, user_id,
            COALESCE(applied_name, original_nickname, base_name), updated_at
          FROM xp_nicknames
          WHERE length(COALESCE(applied_name, original_nickname, base_name)) > 0;
      `);
    }
    if (version < 5) {
      database.exec(`
        CREATE TABLE xp_timed_raffles (
          id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, actor_id TEXT NOT NULL,
          channel_id TEXT NOT NULL, message_id TEXT, state TEXT NOT NULL,
          amount_xp INTEGER NOT NULL, fee_xp INTEGER NOT NULL,
          payout_xp INTEGER NOT NULL, deduct_xp INTEGER NOT NULL,
          generation INTEGER NOT NULL, reset_version INTEGER NOT NULL,
          role_id TEXT, min_level INTEGER, max_level INTEGER,
          use_button INTEGER NOT NULL, ends_at INTEGER NOT NULL,
          result_json TEXT, notify_pending INTEGER NOT NULL DEFAULT 1,
          next_attempt_at INTEGER NOT NULL DEFAULT 0,
          error_code TEXT, created_at INTEGER NOT NULL
        );
        CREATE INDEX xp_timed_raffles_due ON xp_timed_raffles (guild_id, state, ends_at);
        CREATE INDEX xp_timed_raffles_notify ON xp_timed_raffles (guild_id, notify_pending, next_attempt_at);
        CREATE TABLE xp_raffle_entries (
          raffle_id TEXT NOT NULL REFERENCES xp_timed_raffles(id),
          user_id TEXT NOT NULL, generation INTEGER NOT NULL,
          reset_version INTEGER NOT NULL, joined_at INTEGER NOT NULL,
          PRIMARY KEY (raffle_id, user_id)
        );
      `);
      const update = database.prepare(
        'UPDATE xp_settings SET value_json = ?, version = version + 1 WHERE guild_id = ? AND section = ?',
      );
      for (const row of database
        .prepare(
          "SELECT guild_id, value_json FROM xp_settings WHERE section = 'raffle'",
        )
        .all()) {
        const previous = JSON.parse(row.value_json);
        update.run(
          JSON.stringify({
            maxAmountXp: previous.maxAmountXp,
            maxDurationMinutes: 1440,
            adminRoleIds: [],
            feeEnabled: true,
            feePercent: 15,
          }),
          row.guild_id,
          'raffle',
        );
      }
    }
    if (version < 6) {
      database.exec(`
        CREATE TABLE xp_runtime (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          guild_id TEXT NOT NULL, version INTEGER NOT NULL,
          updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL
        );
        CREATE TABLE xp_guild_cleanup (
          guild_id TEXT PRIMARY KEY, next_attempt_at INTEGER NOT NULL DEFAULT 0,
          error_code TEXT
        );
      `);
    }
    if (version < 7) {
      database.exec(`
        ALTER TABLE xp_products ADD COLUMN category_id TEXT NOT NULL DEFAULT 'default'
          CHECK (length(category_id) BETWEEN 1 AND 80);
        CREATE INDEX xp_products_category ON xp_products (guild_id, category_id, sort_order, id);
      `);
      const update = database.prepare(
        "UPDATE xp_settings SET value_json = ?, version = version + 1 WHERE guild_id = ? AND section = 'shop'",
      );
      for (const row of database
        .prepare(
          "SELECT guild_id, value_json FROM xp_settings WHERE section = 'shop'",
        )
        .all()) {
        update.run(
          JSON.stringify({
            ...defaultXpSettings('shop'),
            ...JSON.parse(row.value_json),
          }),
          row.guild_id,
        );
      }
    }
    if (version < 8) {
      database
        .prepare(
          `
        WITH positions AS MATERIALIZED (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY guild_id, category_id ORDER BY sort_order, id
          ) - 1 AS sort_order
          FROM xp_products
        )
        UPDATE xp_products
        SET sort_order = (SELECT sort_order FROM positions WHERE positions.id = xp_products.id),
            version = version + 1, updated_at = ?
        WHERE sort_order != (SELECT sort_order FROM positions WHERE positions.id = xp_products.id)
      `,
        )
        .run(Date.now());
    }
    if (version < 9) {
      database.exec(`
        CREATE TABLE xp_log_deliveries (
          id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, kind TEXT NOT NULL,
          event_key TEXT NOT NULL, channel_id TEXT NOT NULL, payload_json TEXT NOT NULL,
          created_at INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0, error_code TEXT,
          message_id TEXT, delivered_at INTEGER,
          UNIQUE (guild_id, event_key)
        );
        CREATE INDEX xp_log_pending ON xp_log_deliveries (guild_id, delivered_at, next_attempt_at, id);
      `);
    }
    if (version < 10) {
      database.exec(`
        CREATE TABLE xp_pvp_matches (
          id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
          game TEXT NOT NULL CHECK (game IN ('oddEven', 'dice')),
          creator_id TEXT NOT NULL, creator_generation INTEGER NOT NULL,
          creator_reset_version INTEGER NOT NULL, creator_choice TEXT,
          opponent_id TEXT, opponent_generation INTEGER, opponent_reset_version INTEGER,
          amount_xp INTEGER NOT NULL CHECK (amount_xp BETWEEN 1 AND 4503599627370),
          settings_version INTEGER NOT NULL, snapshot_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('selection', 'waiting', 'draw', 'completed', 'cancelled')),
          deadline INTEGER NOT NULL, round_index INTEGER NOT NULL DEFAULT 1,
          revision INTEGER NOT NULL DEFAULT 1,
          creator_double INTEGER NOT NULL DEFAULT 0, opponent_double INTEGER NOT NULL DEFAULT 0,
          creator_roll INTEGER, opponent_roll INTEGER, rolls_json TEXT NOT NULL DEFAULT '[]',
          result_json TEXT, message_id TEXT, notify_pending INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL DEFAULT 0, error_code TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          CHECK (opponent_id IS NULL OR opponent_id != creator_id)
        );
        CREATE INDEX xp_pvp_due ON xp_pvp_matches (guild_id, state, deadline);
        CREATE INDEX xp_pvp_notify ON xp_pvp_matches (guild_id, notify_pending, next_attempt_at);
        CREATE INDEX xp_pvp_creator ON xp_pvp_matches (guild_id, creator_id, state);
        CREATE INDEX xp_pvp_opponent ON xp_pvp_matches (guild_id, opponent_id, state);
      `);
      const update = database.prepare(
        "UPDATE xp_settings SET value_json = ?, version = version + 1 WHERE guild_id = ? AND section = 'games'",
      );
      for (const row of database
        .prepare(
          "SELECT guild_id, value_json FROM xp_settings WHERE section = 'games'",
        )
        .all()) {
        const value = JSON.parse(row.value_json);
        for (const game of XP_PVP_GAMES) {
          const old = value[game] ?? {};
          const next = defaultXpSettings('games')[game];
          for (const key of [
            'enabled',
            'minBetXp',
            'maxBetXp',
            'allowedRoleIds',
            'allowedChannelIds',
          ])
            if (Object.hasOwn(old, key)) next[key] = old[key];
          value[game] = validateGameSettings(game, next);
        }
        update.run(JSON.stringify(value), row.guild_id);
      }
    }
    if (version < 11) {
      database.exec(`
        ALTER TABLE xp_pvp_matches ADD COLUMN animation_pending INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE xp_pvp_matches ADD COLUMN animation_until INTEGER NOT NULL DEFAULT 0;
      `);
    }
    if (version < 12) {
      const jobColumns = database
        .prepare('PRAGMA table_info(xp_jobs)')
        .all()
        .map((column) => column.name);
      const fields =
        'id,guild_id,user_id,kind,generation,reset_version,state,attempts,available_at,claimed_until,claim_token,error_code,created_at';
      if (
        jobColumns.some(
          (name) =>
            !fields.split(',').includes(name) && name !== 'role_ids_json',
        )
      )
        throw new Error('The XP job schema contains unsupported columns.');
      database.exec(`
        CREATE TABLE xp_jobs_next (
          id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('nickname', 'levelrole')),
          generation INTEGER NOT NULL, reset_version INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'processing', 'completed', 'review', 'cancelled')),
          attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL,
          claimed_until INTEGER, claim_token TEXT, error_code TEXT,
          created_at INTEGER NOT NULL, role_ids_json TEXT NOT NULL DEFAULT '[]'
        );
        INSERT INTO xp_jobs_next SELECT ${fields}, ${jobColumns.includes('role_ids_json') ? 'role_ids_json' : "'[]'"} FROM xp_jobs;
        DROP TABLE xp_jobs;
        ALTER TABLE xp_jobs_next RENAME TO xp_jobs;
        CREATE INDEX xp_jobs_due ON xp_jobs (guild_id, kind, state, available_at, id);
      `);
      if (
        !database
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='xp_level_role_sweeps'",
          )
          .get()
      )
        database.exec(`
          CREATE TABLE xp_level_role_sweeps (
            guild_id TEXT PRIMARY KEY, after_user_id TEXT NOT NULL DEFAULT '',
            active INTEGER NOT NULL DEFAULT 1, role_ids_json TEXT NOT NULL
          );
        `);
    }
    if (version < 13) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_interaction_requests (
          id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          fingerprint TEXT NOT NULL, deadline INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('running','applied','completed','cancelled','uncertain')),
          reason TEXT, summary TEXT, delivered INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
      `);
    }
    if (version < 14) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_forum_posts (
          guild_id TEXT NOT NULL, post_id TEXT NOT NULL, forum_id TEXT NOT NULL,
          author_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
          next_check_at INTEGER NOT NULL DEFAULT 0, checked_at INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0, revoked_at INTEGER, revoke_reason TEXT,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, post_id)
        );
        CREATE INDEX IF NOT EXISTS xp_forum_posts_due ON xp_forum_posts (guild_id, state, next_check_at);
        CREATE TABLE IF NOT EXISTS xp_forum_rewards (
          guild_id TEXT NOT NULL, post_id TEXT NOT NULL, threshold INTEGER NOT NULL,
          user_id TEXT NOT NULL, forum_id TEXT NOT NULL,
          xp INTEGER NOT NULL CHECK (xp >= 0), role_id TEXT,
          awarded_at INTEGER NOT NULL, revoked_at INTEGER,
          recovered_xp INTEGER, shortfall_xp INTEGER,
          PRIMARY KEY (guild_id, post_id, threshold)
        );
        CREATE INDEX IF NOT EXISTS xp_forum_rewards_user ON xp_forum_rewards (guild_id, user_id, revoked_at);
      `);
    }
    if (version < 15) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_casino_bans (
          id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          expires_at INTEGER,
          state TEXT NOT NULL CHECK (state IN ('granting', 'active', 'removing')),
          role_present INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
          error_code TEXT, created_at INTEGER NOT NULL,
          UNIQUE (guild_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS xp_casino_bans_due ON xp_casino_bans (guild_id, next_attempt_at);
        CREATE TABLE IF NOT EXISTS xp_casino_quotes (
          id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          ban_id TEXT NOT NULL, amount_milli INTEGER NOT NULL,
          generation INTEGER NOT NULL, reset_version INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS xp_casino_quotes_expiry ON xp_casino_quotes (expires_at);
      `);
    }
    if (version < 16) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_history_policy (
          id INTEGER PRIMARY KEY CHECK (id = 1), introduced_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS xp_game_summary (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL, month TEXT NOT NULL,
          game TEXT NOT NULL, round_count INTEGER NOT NULL,
          wagered_xp INTEGER NOT NULL, payout_milli INTEGER NOT NULL,
          PRIMARY KEY (guild_id,user_id,month,game),
          CHECK (typeof(round_count)='integer' AND round_count>=0),
          CHECK (typeof(wagered_xp)='integer' AND wagered_xp BETWEEN 0 AND 9007199254740991),
          CHECK (typeof(payout_milli)='integer' AND payout_milli BETWEEN 0 AND 9007199254740991)
        );
        CREATE TABLE IF NOT EXISTS xp_activity_summary (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL, month TEXT NOT NULL,
          xp_milli INTEGER NOT NULL, messages INTEGER NOT NULL, voice_ms INTEGER NOT NULL,
          PRIMARY KEY (guild_id,user_id,month),
          CHECK (typeof(xp_milli)='integer' AND xp_milli BETWEEN 0 AND 9007199254740991),
          CHECK (typeof(messages)='integer' AND messages>=0),
          CHECK (typeof(voice_ms)='integer' AND voice_ms>=0)
        );
        CREATE TABLE IF NOT EXISTS xp_ledger_checkpoint (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          last_id INTEGER NOT NULL, balance_milli INTEGER NOT NULL,
          transaction_count INTEGER NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id,user_id),
          CHECK (balance_milli BETWEEN 0 AND 9007199254740991)
        );
        CREATE TABLE IF NOT EXISTS xp_ledger_summary (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL, month TEXT NOT NULL,
          kind TEXT NOT NULL, transaction_count INTEGER NOT NULL, delta_milli INTEGER NOT NULL,
          PRIMARY KEY (guild_id,user_id,month,kind),
          CHECK (typeof(transaction_count)='integer' AND transaction_count>=0),
          CHECK (typeof(delta_milli)='integer' AND delta_milli BETWEEN -9007199254740991 AND 9007199254740991)
        );
        CREATE TABLE IF NOT EXISTS xp_audit_summary (
          guild_id TEXT NOT NULL, month TEXT NOT NULL, action TEXT NOT NULL,
          level TEXT NOT NULL, source TEXT NOT NULL, record_count INTEGER NOT NULL,
          PRIMARY KEY (guild_id,month,action,level,source),
          CHECK (typeof(record_count)='integer' AND record_count>=0)
        );
        CREATE TABLE IF NOT EXISTS xp_attendance_archive (
          guild_id TEXT NOT NULL,user_id TEXT NOT NULL,total INTEGER NOT NULL,
          last_day TEXT NOT NULL,last_streak INTEGER NOT NULL,best_streak INTEGER NOT NULL,
          PRIMARY KEY(guild_id,user_id)
        );
        CREATE TABLE IF NOT EXISTS xp_attendance_monthly (
          guild_id TEXT NOT NULL,user_id TEXT NOT NULL,month TEXT NOT NULL,
          record_count INTEGER NOT NULL,PRIMARY KEY(guild_id,user_id,month)
        );
        CREATE INDEX IF NOT EXISTS xp_attendance_history ON xp_attendance(day);
        CREATE INDEX IF NOT EXISTS xp_message_receipts_history
          ON xp_message_receipts(CAST(message_id AS INTEGER));
        DROP TRIGGER xp_attendance_insert_summary;
        DROP TRIGGER xp_attendance_delete_summary;
        DROP TRIGGER xp_attendance_update_summary;
        CREATE TRIGGER xp_attendance_insert_summary AFTER INSERT ON xp_attendance
          BEGIN ${refreshAttendanceSql('NEW', true)} END;
        CREATE TRIGGER xp_attendance_delete_summary AFTER DELETE ON xp_attendance
          BEGIN ${refreshAttendanceSql('OLD', true)} END;
        CREATE TRIGGER xp_attendance_update_summary AFTER UPDATE ON xp_attendance
          BEGIN ${refreshAttendanceSql('OLD', true)} ${refreshAttendanceSql('NEW', true)} END;
        CREATE INDEX IF NOT EXISTS xp_game_history ON xp_game_rounds(created_at,id);
        CREATE INDEX IF NOT EXISTS xp_ledger_history ON xp_ledger(created_at,id);
        CREATE INDEX IF NOT EXISTS xp_daily_history ON xp_daily(day);
        CREATE INDEX IF NOT EXISTS xp_request_history ON xp_requests(created_at);
        CREATE INDEX IF NOT EXISTS xp_job_history ON xp_jobs(created_at);
        CREATE INDEX IF NOT EXISTS xp_interaction_history ON xp_interaction_requests(created_at);
        CREATE INDEX IF NOT EXISTS xp_receipt_history ON xp_message_receipts(CAST(message_id AS INTEGER));
        CREATE INDEX IF NOT EXISTS xp_audit_date ON xp_audit(guild_id,created_at,id);
        CREATE INDEX IF NOT EXISTS xp_audit_history ON xp_audit(created_at,id);
        CREATE INDEX IF NOT EXISTS xp_audit_action ON xp_audit(guild_id,action,id);
        CREATE INDEX IF NOT EXISTS xp_audit_level ON xp_audit(guild_id,
          CASE WHEN action LIKE 'diagnostic.%' THEN COALESCE(json_extract(details_json,'$.level'),'error') ELSE 'info' END,
          created_at,id);
        CREATE INDEX IF NOT EXISTS xp_audit_source ON xp_audit(guild_id,
          CASE WHEN action LIKE 'diagnostic.%' THEN json_extract(details_json,'$.source') ELSE 'audit' END,
          created_at,id);
      `);
      database
        .prepare('INSERT OR IGNORE INTO xp_history_policy VALUES (1,?)')
        .run(Date.now());
    }
    if (version < 17) {
      const timestamp = Date.now();
      const members = database
        .prepare(
          'SELECT * FROM xp_members WHERE xp_milli%1000<>0 ORDER BY guild_id,user_id',
        )
        .all();
      const insert = database.prepare(`INSERT INTO xp_ledger
        (guild_id,user_id,operation_key,kind,delta_milli,balance_after,
         reset_version,request_json,created_at)
        VALUES (?,?,'rounding:17','rounding',?,?,?,?,?)`);
      const update = database.prepare(
        'UPDATE xp_members SET xp_milli=? WHERE guild_id=? AND user_id=?',
      );
      for (const member of members) {
        const balance = roundXpMilli(member.xp_milli);
        const deltaMilli = balance - member.xp_milli;
        insert.run(
          member.guild_id,
          member.user_id,
          deltaMilli,
          balance,
          member.reset_version,
          JSON.stringify({ deltaMilli, kind: 'rounding', schema: 17 }),
          timestamp,
        );
        update.run(balance, member.guild_id, member.user_id);
        onBalanceRounded?.(member, balance, timestamp);
      }
    }
    if (version < 18) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_embed_templates (
          id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
          name TEXT NOT NULL COLLATE NOCASE, document_json TEXT NOT NULL,
          version INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          UNIQUE(guild_id,name), UNIQUE(guild_id,id)
        );
        CREATE TABLE IF NOT EXISTS xp_embed_posts (
          id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
          name TEXT NOT NULL COLLATE NOCASE, template_id INTEGER NOT NULL,
          channel_id TEXT NOT NULL, message_id TEXT, nonce TEXT NOT NULL,
          version INTEGER NOT NULL, synced_version INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL CHECK(state IN ('pending','working','synced','failed')),
          deleting INTEGER NOT NULL DEFAULT 0 CHECK(deleting IN (0,1)),
          attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
          error_code TEXT, sending_at INTEGER, UNIQUE(guild_id,name),
          FOREIGN KEY(guild_id,template_id) REFERENCES xp_embed_templates(guild_id,id),
          UNIQUE(guild_id,channel_id,message_id)
        );
        CREATE INDEX IF NOT EXISTS xp_embed_posts_queue ON xp_embed_posts(guild_id,state,next_attempt_at,id);
        CREATE INDEX IF NOT EXISTS xp_embed_posts_template ON xp_embed_posts(guild_id,template_id);
        CREATE TABLE IF NOT EXISTS xp_embed_requests (
          guild_id TEXT NOT NULL, actor_id TEXT NOT NULL, request_key TEXT NOT NULL,
          fingerprint TEXT NOT NULL, result_json TEXT NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY(guild_id,actor_id,request_key)
        );
        CREATE INDEX IF NOT EXISTS xp_embed_requests_time ON xp_embed_requests(created_at);
      `);
    }
    if (version < 19) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_gift_totals (
          guild_id TEXT NOT NULL, sender_id TEXT NOT NULL,
          recipient_id TEXT NOT NULL,
          amount_xp INTEGER NOT NULL CHECK(amount_xp > 0),
          PRIMARY KEY(guild_id,sender_id,recipient_id)
        );
        INSERT INTO xp_gift_totals
          (guild_id,sender_id,recipient_id,amount_xp)
        SELECT guild_id,actor_id,json_extract(details_json,'$.userId'),
          SUM(json_extract(details_json,'$.amountXp'))
        FROM xp_audit WHERE action='gift'
          AND json_type(details_json,'$.userId')='text'
          AND json_type(details_json,'$.amountXp')='integer'
          AND json_extract(details_json,'$.amountXp')>0
        GROUP BY guild_id,actor_id,json_extract(details_json,'$.userId')
        ON CONFLICT(guild_id,sender_id,recipient_id) DO NOTHING;
      `);
    }
    if (version < 20) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_quiz_sessions (
          id TEXT PRIMARY KEY,guild_id TEXT NOT NULL,user_id TEXT NOT NULL,
          request_id TEXT NOT NULL,generation INTEGER NOT NULL,settings_version INTEGER NOT NULL,
          snapshot_json TEXT NOT NULL,position INTEGER NOT NULL DEFAULT 0,correct INTEGER NOT NULL DEFAULT 0,
          hinted_json TEXT NOT NULL DEFAULT '[]',state TEXT NOT NULL DEFAULT 'active'
            CHECK(state IN ('active','completed','cancelled')),
          reward_state TEXT,message_id TEXT,expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL,
          UNIQUE(guild_id,request_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS xp_quiz_active ON xp_quiz_sessions(guild_id,user_id) WHERE state='active';
        CREATE INDEX IF NOT EXISTS xp_quiz_expiry ON xp_quiz_sessions(guild_id,expires_at);
        CREATE TABLE IF NOT EXISTS xp_quiz_rewards (
          guild_id TEXT NOT NULL,user_id TEXT NOT NULL,xp INTEGER NOT NULL CHECK(xp>=0),
          role_ids_json TEXT NOT NULL,awarded_at INTEGER NOT NULL,PRIMARY KEY(guild_id,user_id)
        );
        CREATE TABLE IF NOT EXISTS xp_quiz_hints (
          id TEXT PRIMARY KEY,guild_id TEXT NOT NULL,application_id TEXT NOT NULL,
          token_cipher TEXT NOT NULL,message_id TEXT,content TEXT NOT NULL,expires_at INTEGER NOT NULL,
          token_expires_at INTEGER NOT NULL,next_attempt_at INTEGER NOT NULL,created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS xp_quiz_hints_due ON xp_quiz_hints(guild_id,next_attempt_at);
      `);
    }
    if (version < 21)
      database.exec(`
        CREATE INDEX IF NOT EXISTS xp_quiz_started
        ON xp_quiz_sessions(guild_id,user_id,created_at DESC);
      `);
    if (
      version < 22 &&
      !database
        .prepare('PRAGMA table_info(xp_quiz_sessions)')
        .all()
        .some((column) => column.name === 'wrong_attempts')
    )
      database.exec(`
        ALTER TABLE xp_quiz_sessions ADD COLUMN wrong_attempts INTEGER NOT NULL
          DEFAULT 0 CHECK(wrong_attempts BETWEEN 0 AND 3);
      `);
    if (
      version < 23 &&
      !database
        .prepare('PRAGMA table_info(xp_quiz_rewards)')
        .all()
        .some((column) => column.name === 'pending_role_ids_json')
    )
      database.exec(`
        ALTER TABLE xp_quiz_rewards ADD COLUMN pending_role_ids_json TEXT NOT NULL DEFAULT '[]';
      `);
    if (version < 24)
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_santa_runs (
          guild_id TEXT NOT NULL,user_id TEXT NOT NULL,id TEXT NOT NULL,
          started_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
          elapsed_ms INTEGER CHECK(elapsed_ms BETWEEN 0 AND 86400000),
          finished_at INTEGER,PRIMARY KEY(guild_id,user_id)
        );
        CREATE INDEX IF NOT EXISTS xp_santa_runs_expiry ON xp_santa_runs(expires_at);
        CREATE TABLE IF NOT EXISTS xp_santa_bests (
          guild_id TEXT NOT NULL,user_id TEXT NOT NULL,
          elapsed_ms INTEGER NOT NULL CHECK(elapsed_ms BETWEEN 0 AND 86400000),
          achieved_at INTEGER NOT NULL,PRIMARY KEY(guild_id,user_id)
        );
        CREATE INDEX IF NOT EXISTS xp_santa_ranking
          ON xp_santa_bests(guild_id,elapsed_ms DESC,achieved_at,user_id);
      `);
    if (version < 25)
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_santa_rewards (
          guild_id TEXT NOT NULL,user_id TEXT NOT NULL,run_id TEXT NOT NULL,
          awarded_at INTEGER NOT NULL,role_pending INTEGER NOT NULL DEFAULT 1
            CHECK(role_pending IN (0,1)),PRIMARY KEY(guild_id,user_id)
        );
      `);
    if (version < 26)
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_santa_attempts (
          guild_id TEXT NOT NULL,user_id TEXT NOT NULL,
          count INTEGER NOT NULL CHECK(count>=1),PRIMARY KEY(guild_id,user_id)
        );
      `);
    if (version < 27)
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_quiz_progress (
          guild_id TEXT NOT NULL,user_id TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
          completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1)),
          PRIMARY KEY(guild_id,user_id)
        );
        CREATE TABLE IF NOT EXISTS xp_quiz_completions (
          id INTEGER PRIMARY KEY,guild_id TEXT NOT NULL,user_id TEXT NOT NULL,
          session_id TEXT,xp INTEGER NOT NULL CHECK(xp>=0),
          role_ids_json TEXT NOT NULL,completed_at INTEGER NOT NULL,
          UNIQUE(guild_id,session_id)
        );
        CREATE INDEX IF NOT EXISTS xp_quiz_completion_history
          ON xp_quiz_completions(guild_id,completed_at DESC,id DESC);
        INSERT INTO xp_quiz_progress(guild_id,user_id,completed)
          SELECT guild_id,user_id,1 FROM xp_quiz_rewards WHERE 1
          ON CONFLICT(guild_id,user_id) DO UPDATE SET completed=1;
        INSERT INTO xp_quiz_progress(guild_id,user_id,completed)
          SELECT guild_id,user_id,1 FROM xp_quiz_sessions
          WHERE state='completed' AND correct>0 AND position=correct
            AND correct=json_array_length(snapshot_json,'$.questions')
          ON CONFLICT(guild_id,user_id) DO UPDATE SET completed=1;
        INSERT OR IGNORE INTO xp_quiz_completions
          (id,guild_id,user_id,xp,role_ids_json,completed_at)
          SELECT rowid,guild_id,user_id,xp,role_ids_json,awarded_at
          FROM xp_quiz_rewards;
      `);
    if (version < 28) {
      if (
        !database
          .prepare('PRAGMA table_info(xp_santa_runs)')
          .all()
          .some((column) => column.name === 'seed')
      )
        database.exec('ALTER TABLE xp_santa_runs ADD COLUMN seed INTEGER;');
      if (
        !database
          .prepare('PRAGMA table_info(xp_santa_rewards)')
          .all()
          .some((column) => column.name === 'replay_id')
      )
        database.exec(
          'ALTER TABLE xp_santa_rewards ADD COLUMN replay_id TEXT;',
        );
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_santa_replays (
          id TEXT PRIMARY KEY,guild_id TEXT NOT NULL,user_id TEXT NOT NULL,run_id TEXT NOT NULL,
          seed INTEGER NOT NULL,rules_version INTEGER NOT NULL,ticks INTEGER NOT NULL,
          elapsed_ms INTEGER NOT NULL,input_gzip BLOB NOT NULL,input_hash TEXT NOT NULL,
          signals_json TEXT NOT NULL,attempts INTEGER NOT NULL,
          created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
          UNIQUE(guild_id,user_id,run_id)
        );
        CREATE INDEX IF NOT EXISTS xp_santa_replay_expiry ON xp_santa_replays(expires_at);
        CREATE INDEX IF NOT EXISTS xp_santa_replay_hash
          ON xp_santa_replays(guild_id,user_id,input_hash,created_at);
      `);
    }
    if (version < 29)
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_personal_role_moves (
          guild_id TEXT NOT NULL,request_id TEXT NOT NULL,user_id TEXT NOT NULL,
          role_id TEXT NOT NULL,above_role_id TEXT NOT NULL,
          amount_milli INTEGER NOT NULL CHECK(amount_milli>0),
          reset_version INTEGER NOT NULL,state TEXT NOT NULL
            CHECK(state IN ('pending','review','completed','refunded','refund_forfeited')),
          created_at INTEGER NOT NULL,completed_at INTEGER,
          PRIMARY KEY(guild_id,request_id)
        );
        CREATE INDEX IF NOT EXISTS xp_personal_role_pending ON xp_personal_role_moves(guild_id,state);
        CREATE INDEX IF NOT EXISTS xp_personal_role_cooldown
          ON xp_personal_role_moves(guild_id,user_id,state,completed_at DESC);
        CREATE INDEX IF NOT EXISTS xp_personal_role_history ON xp_personal_role_moves(completed_at);
      `);
    if (
      version < 30 &&
      !database
        .prepare('PRAGMA table_info(xp_products)')
        .all()
        .some((column) => column.name === 'removed_at')
    )
      database.exec('ALTER TABLE xp_products ADD COLUMN removed_at INTEGER;');
    if (version < 31)
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_sanction_counts (
          guild_id TEXT NOT NULL,user_id TEXT NOT NULL,count INTEGER NOT NULL CHECK(count>=0),
          updated_at INTEGER NOT NULL,PRIMARY KEY(guild_id,user_id)
        );
        CREATE INDEX IF NOT EXISTS xp_sanction_ranking ON xp_sanction_counts(guild_id,count DESC,user_id);
        CREATE TABLE IF NOT EXISTS xp_sanction_events (
          id INTEGER PRIMARY KEY,guild_id TEXT NOT NULL,request_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,user_id TEXT NOT NULL,kind TEXT NOT NULL
            CHECK(kind IN ('warn','deduct','kick','ban','auto-ban')),
          amount INTEGER NOT NULL CHECK(amount>=0),count_after INTEGER NOT NULL CHECK(count_after>=0),
          reason TEXT NOT NULL,threshold INTEGER NOT NULL DEFAULT 0,target_joined_at INTEGER,
          state TEXT NOT NULL CHECK(state IN ('recorded','pending','succeeded','failed','cancelled')),
          error_code TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
          UNIQUE(guild_id,request_id)
        );
        CREATE INDEX IF NOT EXISTS xp_sanction_history ON xp_sanction_events(guild_id,user_id,id DESC);
        CREATE INDEX IF NOT EXISTS xp_sanction_server_history ON xp_sanction_events(guild_id,id DESC);
        CREATE INDEX IF NOT EXISTS xp_sanction_pending ON xp_sanction_events(guild_id,state,id);
      `);
    if (version < 32) {
      if (
        !database
          .prepare('PRAGMA table_info(xp_sanction_counts)')
          .all()
          .some((column) => column.name === 'verbal_count')
      )
        database.exec(
          'ALTER TABLE xp_sanction_counts ADD COLUMN verbal_count INTEGER NOT NULL DEFAULT 0 CHECK(verbal_count>=0);',
        );
      if (
        !database
          .prepare('PRAGMA table_info(xp_sanction_events)')
          .all()
          .some((column) => column.name === 'warning_type')
      )
        database.exec(
          "ALTER TABLE xp_sanction_events ADD COLUMN warning_type TEXT NOT NULL DEFAULT 'warn' CHECK(warning_type IN ('warn','verbal'));",
        );
    }
    if (version < 33)
      database.exec(`
        CREATE TABLE xp_sanction_events_v33 (
          id INTEGER PRIMARY KEY,guild_id TEXT NOT NULL,request_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,user_id TEXT NOT NULL,kind TEXT NOT NULL
            CHECK(kind IN ('warn','deduct','kick','ban','auto-ban','timeout')),
          amount INTEGER NOT NULL CHECK(amount>=0),count_after INTEGER NOT NULL CHECK(count_after>=0),
          reason TEXT NOT NULL,threshold INTEGER NOT NULL DEFAULT 0,target_joined_at INTEGER,
          state TEXT NOT NULL CHECK(state IN ('recorded','pending','succeeded','failed','cancelled')),
          error_code TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
          warning_type TEXT NOT NULL DEFAULT 'warn' CHECK(warning_type IN ('warn','verbal')),
          duration_ms INTEGER NOT NULL DEFAULT 0 CHECK(typeof(duration_ms)='integer' AND
            ((kind='timeout' AND duration_ms BETWEEN 60000 AND 2419200000 AND duration_ms%60000=0)
              OR (kind!='timeout' AND duration_ms=0))),
          UNIQUE(guild_id,request_id)
        );
        INSERT INTO xp_sanction_events_v33
          (id,guild_id,request_id,actor_id,user_id,kind,amount,count_after,reason,threshold,
            target_joined_at,state,error_code,created_at,updated_at,warning_type)
          SELECT id,guild_id,request_id,actor_id,user_id,kind,amount,count_after,reason,threshold,
            target_joined_at,state,error_code,created_at,updated_at,warning_type
          FROM xp_sanction_events;
        DROP TABLE xp_sanction_events;
        ALTER TABLE xp_sanction_events_v33 RENAME TO xp_sanction_events;
        CREATE INDEX xp_sanction_history ON xp_sanction_events(guild_id,user_id,id DESC);
        CREATE INDEX xp_sanction_server_history ON xp_sanction_events(guild_id,id DESC);
        CREATE INDEX xp_sanction_pending ON xp_sanction_events(guild_id,state,id);
      `);
    if (version < 34)
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_personal_role_notices (
          guild_id TEXT NOT NULL,request_id TEXT NOT NULL,user_id TEXT NOT NULL,
          role_id TEXT NOT NULL,channel_id TEXT NOT NULL,amount_xp INTEGER NOT NULL
            CHECK(amount_xp BETWEEN 1 AND 1000000000),
          state TEXT NOT NULL CHECK(state IN ('pending','sent')),
          attempts INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,message_id TEXT,notified_at INTEGER,error_code TEXT,
          PRIMARY KEY(guild_id,request_id)
        );
        CREATE INDEX IF NOT EXISTS xp_personal_role_notice_pending
          ON xp_personal_role_notices(guild_id,state,available_at,request_id);
        CREATE INDEX IF NOT EXISTS xp_personal_role_notice_history
          ON xp_personal_role_notices(notified_at) WHERE state='sent';
      `);
    if (version < 35)
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_personal_role_welcomes (
          guild_id TEXT NOT NULL,request_id TEXT NOT NULL,owner_id TEXT NOT NULL,
          user_id TEXT NOT NULL,role_id TEXT NOT NULL,channel_id TEXT NOT NULL,
          template TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','sent','cancelled')),
          attempts INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,message_id TEXT,finished_at INTEGER,error_code TEXT,
          PRIMARY KEY(guild_id,request_id)
        );
        CREATE INDEX IF NOT EXISTS xp_personal_role_welcome_pending
          ON xp_personal_role_welcomes(guild_id,state,available_at,created_at,request_id);
        CREATE INDEX IF NOT EXISTS xp_personal_role_welcome_recipient
          ON xp_personal_role_welcomes(guild_id,user_id,state);
        CREATE INDEX IF NOT EXISTS xp_personal_role_welcome_history
          ON xp_personal_role_welcomes(finished_at) WHERE state IN ('sent','cancelled');
      `);
    if (version < 36)
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_personal_role_creations (
          guild_id TEXT NOT NULL,request_id TEXT NOT NULL,user_id TEXT NOT NULL,
          personal_role_id TEXT NOT NULL,role_id TEXT,role_name TEXT NOT NULL,
          amount_milli INTEGER NOT NULL CHECK(amount_milli>0),reset_version INTEGER NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending','review','completed','refunded','refund_forfeited')),
          created_at INTEGER NOT NULL,completed_at INTEGER,
          PRIMARY KEY(guild_id,request_id)
        );
        CREATE INDEX IF NOT EXISTS xp_personal_role_creation_pending
          ON xp_personal_role_creations(guild_id,user_id,state);
        CREATE INDEX IF NOT EXISTS xp_personal_role_creation_history
          ON xp_personal_role_creations(completed_at)
          WHERE state IN ('completed','refunded','refund_forfeited');
      `);
    if (version < 37) {
      if (
        !database
          .prepare('PRAGMA table_info(xp_pvp_matches)')
          .all()
          .some((column) => column.name === 'test_mode')
      )
        database.exec(
          'ALTER TABLE xp_pvp_matches ADD COLUMN test_mode INTEGER NOT NULL DEFAULT 0;',
        );
      database.exec(`
        CREATE TABLE IF NOT EXISTS xp_rps_rounds (
          id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          channel_id TEXT NOT NULL, generation INTEGER NOT NULL, reset_version INTEGER NOT NULL,
          settings_version INTEGER NOT NULL, snapshot_json TEXT NOT NULL,
          test_mode INTEGER NOT NULL CHECK(test_mode IN (0,1)),
          state TEXT NOT NULL CHECK(state IN ('choosing','revealing','draw','completed','cancelled')),
          amount_xp INTEGER NOT NULL CHECK(amount_xp>0),
          stake_xp INTEGER NOT NULL CHECK(stake_xp>0), fee_xp INTEGER NOT NULL CHECK(fee_xp>=0),
          reserve_milli INTEGER NOT NULL CHECK(reserve_milli>=0),
          round_index INTEGER NOT NULL DEFAULT 1, draw_count INTEGER NOT NULL DEFAULT 0,
          hand TEXT, opponent_hand TEXT, outcome TEXT, result_json TEXT,
          deadline INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          CHECK(amount_xp=stake_xp+fee_xp)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS xp_rps_active ON xp_rps_rounds(guild_id,user_id)
          WHERE state IN ('choosing','revealing','draw');
        CREATE INDEX IF NOT EXISTS xp_rps_due ON xp_rps_rounds(guild_id,state,deadline);
      `);
      const update = database.prepare(
        "UPDATE xp_settings SET value_json=?, version=version+1 WHERE guild_id=? AND section='games'",
      );
      for (const row of database
        .prepare(
          "SELECT guild_id,value_json FROM xp_settings WHERE section='games'",
        )
        .all()) {
        const value = JSON.parse(row.value_json);
        if (Object.hasOwn(value, 'rps')) continue;
        value.rps = defaultXpSettings('games').rps;
        update.run(JSON.stringify(value), row.guild_id);
      }
    }
    database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
