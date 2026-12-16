import { expect } from 'chai';
import assert from 'node:assert/strict';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { XpStore } from '../src/xp-store.js';
import { XpAuth } from '../src/xp-auth.js';
import { defaultXpSettings, XP_OWNER_ID } from '../src/xp-settings.js';
import {
  migrationHash,
  planExperienceReset,
  resetExperience,
  verifyExperienceReset,
  assertMigrationDiscordMember,
} from '../src/xp-experience-migration.js';
import {
  xpDataEpoch,
  assertXpMigrationReady,
  assertXpRequestEpoch,
  assertXpDiscordEpoch,
} from '../src/xp-data-epoch.js';
import { runXpRuntime } from '../src/xp-bot.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XpApi } from '../src/xp-api.js';
import { xpApiError } from '../src/xp-api-errors.js';
import {
  transferExperience,
  verifyExperienceTransfer,
  prepareExperienceResume,
} from '../src/xp-experience-transfer.js';

const guildId = '111111111111111111';
const otherGuild = '999999999999999999';
const users = [
  '222222222222222222',
  '333333333333333333',
  '444444444444444444',
];
const cutoverAt = 1800000000000;
const snowflake = (time) => ((BigInt(time) - 1420070400000n) << 22n).toString();

describe('Approved offline experience migration', () => {
  let store, db, inputs;
  beforeEach(() => {
    store = new XpStore(':memory:');
    db = store.database;
    new XpAuth(store, { secure: true });
    db.exec('PRAGMA foreign_keys=ON');
    for (const section of ['bot', 'nickname', 'activity']) {
      const value = defaultXpSettings(section);
      if (section === 'bot') value.paused = true;
      db.prepare('INSERT INTO xp_settings VALUES (?,?,1,?,1,?)').run(
        guildId,
        section,
        JSON.stringify(value),
        XP_OWNER_ID,
      );
    }
    db.prepare('INSERT INTO xp_runtime VALUES (1,?,1,1,?)').run(
      guildId,
      XP_OWNER_ID,
    );
    for (const [index, id] of [...users, '555555555555555555'].entries())
      db.prepare(
        'INSERT INTO xp_members (guild_id,user_id,xp_milli,messages,voice_ms,last_message_at,active,generation,reset_version,joined_at) VALUES (?,?,100000,5,60000,123,?,2,3,1)',
      ).run(guildId, id, index === 3 ? 0 : 1);
    db.prepare(
      "INSERT INTO xp_members (guild_id,user_id,xp_milli) VALUES (?,'other',99000)",
    ).run(otherGuild);
    for (const [index, guild] of [guildId, otherGuild].entries()) {
      const id = index + 1;
      db.prepare("INSERT INTO xp_audit VALUES (?,?,?,'settings','{}',1)").run(
        id * 10,
        guild,
        XP_OWNER_ID,
      );
      db.prepare(
        "INSERT INTO xp_audit VALUES (?,?,?,'gift','{\"amount\":100}',1)",
      ).run(id * 10 + 1, guild, users[0]);
      db.prepare('INSERT INTO xp_message_receipts VALUES (?,?,?)').run(
        `message-${id}`,
        guild,
        users[0],
      );
      db.prepare('INSERT INTO xp_messages VALUES (?,1)').run(`message-${id}`);
      db.prepare(
        "INSERT INTO xp_requests VALUES (?,?,'purchase','old-key','old-fingerprint','{\"amount\":100}',1)",
      ).run(guild, users[0]);
      db.prepare(
        "INSERT INTO xp_products (id,guild_id,version,title,description,role_id,price_xp,enabled,sort_order,role_locked,updated_at) VALUES (?,?,1,'title','description',?,100,1,1,1,1)",
      ).run(id, guild, `role-${id}`);
      db.prepare(
        "INSERT INTO xp_auth_sessions VALUES (?,?,?,'{}',1,1,9999999999999)",
      ).run(`session-${id}`, guild, users[0]);
      db.prepare('INSERT INTO xp_auth_tokens VALUES (?,?,1,9999999999999)').run(
        `token-${id}`,
        `session-${id}`,
      );
      db.prepare(
        'INSERT INTO xp_auth_refresh VALUES (?,?,1,9999999999999)',
      ).run(`refresh-${id}`, `session-${id}`);
      db.prepare(
        "INSERT INTO xp_auth_codes VALUES (?,?,'challenge','attempt',1,9999999999999)",
      ).run(`code-${id}`, `session-${id}`);
      db.prepare(
        `INSERT INTO xp_timed_raffles (id,guild_id,actor_id,channel_id,state,amount_xp,fee_xp,payout_xp,deduct_xp,generation,reset_version,min_level,max_level,use_button,ends_at,created_at,notify_pending)
        VALUES (?,?,'actor','channel','completed',100,0,100,100,2,3,0,100,1,1,1,0)`,
      ).run(`raffle-${id}`, guild);
      db.prepare('INSERT INTO xp_raffle_entries VALUES (?,?,2,3,1)').run(
        `raffle-${id}`,
        users[0],
      );
    }
    db.exec(
      "INSERT INTO xp_messages VALUES ('unscoped-message',1); INSERT INTO xp_auth_states VALUES ('state','login','challenge','attempt','/',9999999999999)",
    );
    const formula = defaultXpSettings('activity').levelFormula;
    const snapshot = {
      guildId,
      formula,
      members: users.map((userId, index) => ({
        userId,
        joinedAt: new Date(1).toISOString(),
        roleIds: [],
        classification: index === 2 ? 'no-prefix' : 'valid-prefix',
        nickname: index === 2 ? null : `[Lv.${index === 0 ? 0 : 4}] name`,
        level: index === 2 ? null : index === 0 ? 0 : 4,
      })),
    };
    const preview = {
      guildId,
      formula,
      bonusPercent: 90,
      rounding: 'floor-additional-bonus-to-integer-XP',
      snapshotHash: migrationHash(JSON.stringify(snapshot)),
      entries: users.map((userId, index) => ({
        userId,
        sourceLevel: snapshot.members[index].level,
        transferXp: [28, 802, 0][index],
        transferMilli: [28000, 802000, 0][index],
      })),
      summary: { targets: 3, totalXp: '830' },
    };
    inputs = {
      snapshot,
      preview,
      snapshotHash: preview.snapshotHash,
      previewHash: migrationHash(JSON.stringify(preview)),
      settings: {
        guildId,
        runtimeVersion: 1,
        rows: db
          .prepare(
            'SELECT section,version,value_json FROM xp_settings WHERE guild_id=? ORDER BY section',
          )
          .all(guildId),
      },
    };
  });
  afterEach(() => store.close());
  const options = {
    actorId: XP_OWNER_ID,
    runtimeStopped: true,
    timestamp: cutoverAt,
  };

  const resumeMembers = () =>
    new Map(
      inputs.snapshot.members.map((source) => [
        source.userId,
        {
          user: { id: source.userId, bot: false, global_name: 'display' },
          nick: source.nickname,
          joined_at: source.joinedAt,
          roles: [...source.roleIds],
        },
      ]),
    );
  const resumeOptions = () => ({
    ...options,
    members: resumeMembers(),
    verificationHash: '6'.repeat(64),
    dashboardVersion: '7'.repeat(16),
  });

  it('preserves managed templates, posts, mutation receipts and their audit records during an XP reset', () => {
    db.prepare(
      `INSERT INTO xp_embed_templates
      (id,guild_id,name,document_json,version,updated_at) VALUES (1,?,'notice','{}',1,1)`,
    ).run(guildId);
    db.prepare(
      `INSERT INTO xp_embed_posts
      (guild_id,name,template_id,channel_id,message_id,nonce,version,state,next_attempt_at)
      VALUES (?,'notice-post',1,'channel','message','nonce',1,'synced',1)`,
    ).run(guildId);
    db.prepare(
      "INSERT INTO xp_embed_requests VALUES (?,?,'key','fingerprint','{}',1)",
    ).run(guildId, users[0]);
    db.prepare(
      "INSERT INTO xp_audit (guild_id,actor_id,action,details_json,created_at) VALUES (?,?,'embed.POST.template.','{}',1)",
    ).run(guildId, XP_OWNER_ID);
    const tables = [
      'xp_embed_templates',
      'xp_embed_posts',
      'xp_embed_requests',
    ];
    const before = tables.map((table) =>
      db.prepare(`SELECT * FROM ${table}`).all(),
    );
    const plan = planExperienceReset(db, inputs);
    resetExperience(db, inputs, plan, options);
    expect(
      tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all()),
    ).to.deep.equal(before);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_audit WHERE action LIKE 'embed.%'",
        )
        .get().n,
    ).to.equal(1);
  });

  it('prepares stripped nickname bases without crediting again or lifting the global pause', () => {
    const plan = planExperienceReset(db, inputs);
    resetExperience(db, inputs, plan, options);
    transferExperience(db, inputs, plan, options);
    const result = prepareExperienceResume(db, inputs, plan, resumeOptions());
    expect(result).to.include({
      nicknameBases: 3,
      excludedNicknames: 0,
      botStillPaused: true,
    });
    expect(store.botStatus(guildId).paused).to.equal(true);
    expect(store.settings(guildId, 'nickname').value.enabled).to.equal(true);
    expect(xpDataEpoch(db, guildId).pending).to.equal(false);
    expect(
      db
        .prepare('SELECT base_name FROM xp_nicknames ORDER BY user_id')
        .all()
        .map((row) => row.base_name),
    ).to.deep.equal(['name', 'name', 'display']);
    expect(
      db
        .prepare('SELECT count(*) n FROM xp_ledger WHERE guild_id=?')
        .get(guildId).n,
    ).to.equal(3);
    expect(
      db
        .prepare('SELECT sum(xp_milli) n FROM xp_members WHERE guild_id=?')
        .get(guildId).n,
    ).to.equal(830000);
    expect(() =>
      prepareExperienceResume(db, inputs, plan, resumeOptions()),
    ).to.throw();
    expect(
      db
        .prepare(
          "SELECT count(*) n FROM xp_audit WHERE action='migration.resume'",
        )
        .get().n,
    ).to.equal(1);
  });

  it('rolls back nickname preparation and retains the startup gate on a late source drift', () => {
    const plan = planExperienceReset(db, inputs);
    resetExperience(db, inputs, plan, options);
    transferExperience(db, inputs, plan, options);
    const resume = resumeOptions();
    resume.members.get(users[1]).nick = 'changed';
    expect(() => prepareExperienceResume(db, inputs, plan, resume)).to.throw();
    expect(xpDataEpoch(db, guildId).pending).to.equal(true);
    expect(store.settings(guildId, 'nickname').value.enabled).to.equal(false);
    expect(db.prepare('SELECT count(*) n FROM xp_nicknames').get().n).to.equal(
      0,
    );
    expect(verifyExperienceTransfer(db, inputs, plan).targets).to.equal(3);
  });

  it('preserves excluded legacy nicknames and never doubles their prefix after exclusion removal', async () => {
    const row = inputs.settings.rows.find(
      (setting) => setting.section === 'nickname',
    );
    const value = JSON.parse(row.value_json);
    value.excludedRoleIds = [users[1]];
    row.value_json = JSON.stringify(value);
    db.prepare(
      "UPDATE xp_settings SET value_json=? WHERE guild_id=? AND section='nickname'",
    ).run(row.value_json, guildId);
    inputs.snapshot.members[1].roleIds = [users[1]];
    inputs.snapshotHash = migrationHash(JSON.stringify(inputs.snapshot));
    inputs.preview.snapshotHash = inputs.snapshotHash;
    inputs.previewHash = migrationHash(JSON.stringify(inputs.preview));
    const plan = planExperienceReset(db, inputs);
    resetExperience(db, inputs, plan, options);
    transferExperience(db, inputs, plan, options);
    const resume = resumeOptions();
    expect(
      prepareExperienceResume(db, inputs, plan, resume).excludedNicknames,
    ).to.equal(1);
    const discord = {
      member: async (id) => {
        const member = resume.members.get(id);
        return {
          userId: id,
          bot: false,
          joinedAt: 1,
          nickname: member.nick,
          displayName: member.nick ?? member.user.global_name,
          roleIds: member.roles,
          manageable: true,
        };
      },
      setNickname: async (id, name) => {
        resume.members.get(id).nick = name;
      },
    };
    const economy = new XpEconomy(store, {
      guildId,
      discord,
      clock: () => cutoverAt,
    });
    try {
      for (let index = 0; index < 3; index += 1) await economy.tick();
      expect(resume.members.get(users[0]).nick).to.equal('[lv.0] name');
      expect(resume.members.get(users[1]).nick).to.equal('[Lv.4] name');
      expect(resume.members.get(users[2]).nick).to.equal('[lv.0] display');
      db.prepare(
        "UPDATE xp_nickname_sweeps SET active=1,after_user_id='' WHERE guild_id=?",
      ).run(guildId);
      for (let index = 0; index < 3; index += 1) await economy.tick();
      expect(resume.members.get(users[1]).nick).to.equal('[Lv.4] name');
      store.updateSettings(
        guildId,
        'nickname',
        { excludedRoleIds: [] },
        2,
        { userId: XP_OWNER_ID },
        cutoverAt,
      );
      for (let index = 0; index < 3; index += 1) await economy.tick();
      expect(resume.members.get(users[1]).nick).to.equal('[lv.4] name');
    } finally {
      await economy.close();
    }
  });

  it('sets every approved balance once, including zero, without touching other data or queuing nicknames', () => {
    const plan = planExperienceReset(db, inputs);
    resetExperience(db, inputs, plan, options);
    const result = transferExperience(db, inputs, plan, options);
    expect(result).to.include({
      targets: 3,
      zeroXp: 1,
      totalXp: '830',
      totalMilli: '830000',
      xpTransferred: true,
    });
    expect(verifyExperienceTransfer(db, inputs, plan)).to.deep.equal(result);
    expect(
      db
        .prepare(
          'SELECT xp_milli FROM xp_members WHERE guild_id=? ORDER BY user_id',
        )
        .all(guildId)
        .map((row) => row.xp_milli),
    ).to.deep.equal([28000, 802000, 0, 0]);
    expect(
      db
        .prepare('SELECT xp_milli FROM xp_members WHERE guild_id=?')
        .get(otherGuild).xp_milli,
    ).to.equal(99000);
    expect(
      db.prepare('SELECT count(*) n FROM xp_jobs WHERE guild_id=?').get(guildId)
        .n,
    ).to.equal(0);
    expect(
      db
        .prepare('SELECT count(*) n FROM xp_ledger WHERE guild_id=?')
        .get(guildId).n,
    ).to.equal(3);
    expect(xpDataEpoch(db, guildId).pending).to.equal(true);
    expect(
      transferExperience(db, inputs, plan, options).alreadyTransferred,
    ).to.equal(true);
    expect(
      db
        .prepare('SELECT count(*) n FROM xp_ledger WHERE guild_id=?')
        .get(guildId).n,
    ).to.equal(3);
    expect(() => resetExperience(db, inputs, plan, options)).to.throw();
  });

  it('rolls back all members and ledger entries if a later target cannot be credited', () => {
    db.exec(`CREATE TRIGGER fail_transfer BEFORE INSERT ON xp_ledger
      WHEN NEW.kind='migration' AND NEW.user_id='${users[1]}'
      BEGIN SELECT RAISE(ABORT,'TRANSFER_TEST_FAILURE'); END`);
    const plan = planExperienceReset(db, inputs);
    resetExperience(db, inputs, plan, options);
    expect(() => transferExperience(db, inputs, plan, options)).to.throw(
      'TRANSFER_TEST_FAILURE',
    );
    expect(verifyExperienceReset(db, inputs, plan).xpTransferred).to.equal(
      false,
    );
    expect(
      db
        .prepare('SELECT count(*) n FROM xp_ledger WHERE guild_id=?')
        .get(guildId).n,
    ).to.equal(0);
  });

  it('rejects a transfer that changes another guild and preserves the reset state', () => {
    db.exec(`CREATE TRIGGER corrupt_transfer AFTER UPDATE OF xp_milli ON xp_members
      WHEN NEW.guild_id='${guildId}' AND NEW.xp_milli>0
      BEGIN UPDATE xp_members SET xp_milli=1 WHERE guild_id='${otherGuild}'; END`);
    const plan = planExperienceReset(db, inputs);
    resetExperience(db, inputs, plan, options);
    expect(() => transferExperience(db, inputs, plan, options)).to.throw(
      'Unrelated data',
    );
    expect(verifyExperienceReset(db, inputs, plan).xpTransferred).to.equal(
      false,
    );
    expect(
      db
        .prepare('SELECT xp_milli FROM xp_members WHERE guild_id=?')
        .get(otherGuild).xp_milli,
    ).to.equal(99000);
  });

  it('refuses transfers before reset, with a running runtime, or after a completed balance changes', () => {
    const plan = planExperienceReset(db, inputs);
    expect(() => transferExperience(db, inputs, plan, options)).to.throw();
    resetExperience(db, inputs, plan, options);
    expect(() =>
      transferExperience(db, inputs, plan, {
        ...options,
        runtimeStopped: false,
      }),
    ).to.throw('Stop the runtime');
    transferExperience(db, inputs, plan, options);
    db.prepare(
      'UPDATE xp_members SET xp_milli=xp_milli+1 WHERE guild_id=? AND user_id=?',
    ).run(guildId, users[0]);
    expect(() => transferExperience(db, inputs, plan, options)).to.throw(
      'balance',
    );
    expect(
      db
        .prepare(
          'SELECT xp_milli FROM xp_members WHERE guild_id=? AND user_id=?',
        )
        .get(guildId, users[0]).xp_milli,
    ).to.equal(28001);
  });

  it('resets current and departed personal records while preserving all other guild and configuration data', () => {
    for (const guild of [guildId, otherGuild])
      db.prepare('INSERT INTO xp_gift_totals VALUES (?,?,?,100)').run(
        guild,
        users[0],
        users[1],
      );
    const plan = planExperienceReset(db, inputs);
    const result = resetExperience(db, inputs, plan, options);
    expect(result.resetMembers).to.equal(4);
    expect(result.xpTransferred).to.equal(false);
    expect(store.giftRecords(guildId, users[0]).totalXp).to.equal(0);
    expect(store.giftRecords(otherGuild, users[0]).totalXp).to.equal(100);
    expect(verifyExperienceReset(db, inputs, plan)).to.deep.equal(result);
    expect(
      db
        .prepare(
          'SELECT sum(xp_milli) total,sum(messages) messages FROM xp_members WHERE guild_id=?',
        )
        .get(guildId),
    ).to.include({ total: 0, messages: 0 });
    expect(
      db
        .prepare('SELECT xp_milli FROM xp_members WHERE guild_id=?')
        .get(otherGuild).xp_milli,
    ).to.equal(99000);
    expect(db.prepare('SELECT count(*) n FROM xp_messages').get().n).to.equal(
      2,
    );
    expect(
      db.prepare('SELECT count(*) n FROM xp_raffle_entries').get().n,
    ).to.equal(1);
    expect(
      db.prepare('SELECT count(*) n FROM xp_auth_sessions').get().n,
    ).to.equal(1);
    expect(
      db.prepare('SELECT count(*) n FROM xp_auth_tokens').get().n,
    ).to.equal(1);
    expect(
      db.prepare('SELECT token_hash FROM xp_auth_refresh').get().token_hash,
    ).to.equal('refresh-2');
    expect(
      db.prepare('SELECT count(*) n FROM xp_auth_states').get().n,
    ).to.equal(1);
    expect(
      db.prepare('SELECT role_locked FROM xp_products WHERE id=1').get()
        .role_locked,
    ).to.equal(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).to.deep.equal([]);
  });

  it('preserves casino restrictions across reset and transfer while invalidating only the current guild release quotes', () => {
    for (const [index, guild] of [guildId, otherGuild].entries()) {
      db.prepare(
        `INSERT INTO xp_casino_bans (id,guild_id,user_id,expires_at,state,role_present,next_attempt_at,created_at)
         VALUES (?,?,?,?,'active',1,?,1)`,
      ).run(
        `ban-${index}`,
        guild,
        users[0],
        index ? null : cutoverAt + 1,
        cutoverAt + 1,
      );
      db.prepare(
        'INSERT INTO xp_casino_quotes VALUES (?,?,?,?,10000000,2,3,?)',
      ).run(`quote-${index}`, guild, users[0], `ban-${index}`, cutoverAt + 1);
    }
    const bans = db.prepare('SELECT * FROM xp_casino_bans ORDER BY id').all();
    const plan = planExperienceReset(db, inputs);
    resetExperience(db, inputs, plan, options);
    transferExperience(db, inputs, plan, options);
    expect(
      db.prepare('SELECT * FROM xp_casino_bans ORDER BY id').all(),
    ).to.deep.equal(bans);
    expect(db.prepare('SELECT id FROM xp_casino_quotes').all()).to.deep.equal([
      { id: 'quote-1' },
    ]);
  });

  it('refuses reset planning while casino role grants or paid removals are unfinished', () => {
    const insert = db.prepare(
      `INSERT INTO xp_casino_bans (id,guild_id,user_id,state,created_at)
       VALUES ('pending',?,?,?,1)`,
    );
    for (const state of ['granting', 'removing']) {
      insert.run(guildId, users[0], state);
      expect(() => planExperienceReset(db, inputs)).to.throw(
        'Unfinished operations',
      );
      db.exec('DELETE FROM xp_casino_bans');
    }
  });

  it('is idempotent and never resets an already reset member a second time', () => {
    const plan = planExperienceReset(db, inputs);
    resetExperience(db, inputs, plan, options);
    expect(resetExperience(db, inputs, plan, options).alreadyReset).to.equal(
      true,
    );
    expect(
      db
        .prepare(
          'SELECT reset_version FROM xp_members WHERE guild_id=? LIMIT 1',
        )
        .get(guildId).reset_version,
    ).to.equal(4);
    db.prepare('UPDATE xp_members SET xp_milli=1 WHERE guild_id=?').run(
      guildId,
    );
    expect(() => resetExperience(db, inputs, plan, options)).to.throw();
    expect(
      db
        .prepare('SELECT xp_milli FROM xp_members WHERE guild_id=? LIMIT 1')
        .get(guildId).xp_milli,
    ).to.equal(1);
  });

  it('rolls back deleted histories, revoked authentication and balance changes if any reset statement fails', () => {
    db.exec(
      "CREATE TRIGGER fail_reset BEFORE UPDATE OF xp_milli ON xp_members BEGIN SELECT RAISE(ABORT,'RESET_TEST_FAILURE'); END",
    );
    const plan = planExperienceReset(db, inputs);
    expect(() => resetExperience(db, inputs, plan, options)).to.throw(
      'RESET_TEST_FAILURE',
    );
    expect(planExperienceReset(db, inputs)).to.deep.equal(plan);
    expect(xpDataEpoch(db, guildId)).to.equal(null);
  });

  it('refuses stale plans, formula or settings changes, duplicate targets and unknown tables without writes', () => {
    const plan = planExperienceReset(db, inputs);
    expect(() =>
      resetExperience(db, inputs, plan, { ...options, runtimeStopped: false }),
    ).to.throw('Stop the runtime');
    db.prepare(
      'UPDATE xp_members SET messages=messages+1 WHERE guild_id=?',
    ).run(guildId);
    expect(() => resetExperience(db, inputs, plan, options)).to.throw('stale');
    inputs.preview.entries[0].transferXp = 0;
    expect(() => planExperienceReset(db, inputs)).to.throw();
    inputs.preview.entries[0].transferXp = 28;
    inputs.preview.entries.push(inputs.preview.entries[0]);
    expect(() => planExperienceReset(db, inputs)).to.throw('Duplicate');
    inputs.preview.entries.pop();
    db.exec('CREATE TABLE xp_unknown (value TEXT)');
    expect(() => planExperienceReset(db, inputs)).to.throw('inventory');
  });

  it('blocks runtime startup and every request while the migration awaits later approvals', async () => {
    resetExperience(db, inputs, planExperienceReset(db, inputs), options);
    expect(() => assertXpMigrationReady(db, guildId)).to.throw(
      'MIGRATION_PENDING',
    );
    expect(() => assertXpRequestEpoch(db, guildId, 'old-key')).to.throw(
      'MIGRATION_PENDING',
    );
    let madeClient = false;
    await assert.rejects(
      runXpRuntime({ guildId }, store, {
        makeClient: () => {
          madeClient = true;
        },
      }),
      { code: 'MIGRATION_PENDING' },
    );
    expect(madeClient).to.equal(false);
    store = new XpStore(':memory:');
  });

  it('rolls back the entire reset if a trigger changes another guild', () => {
    db.exec(`CREATE TRIGGER alter_other_guild AFTER DELETE ON xp_requests
      BEGIN UPDATE xp_members SET xp_milli=1 WHERE guild_id='${otherGuild}'; END`);
    const plan = planExperienceReset(db, inputs);
    expect(() => resetExperience(db, inputs, plan, options)).to.throw(
      'Preserved records',
    );
    expect(planExperienceReset(db, inputs)).to.deep.equal(plan);
  });

  it('rejects changed formulas or frozen settings without clearing any personal data', () => {
    const plan = planExperienceReset(db, inputs);
    const original = inputs.preview.formula;
    inputs.preview.formula = { ...original, quadratic: 101 };
    expect(() => resetExperience(db, inputs, plan, options)).to.throw(
      'formula',
    );
    inputs.preview.formula = original;
    db.prepare(
      "UPDATE xp_settings SET version=version+1 WHERE guild_id=? AND section='bot'",
    ).run(guildId);
    expect(() => resetExperience(db, inputs, plan, options)).to.throw(
      'settings',
    );
    expect(
      db
        .prepare('SELECT sum(xp_milli) n FROM xp_members WHERE guild_id=?')
        .get(guildId).n,
    ).to.equal(400000);
    expect(
      db
        .prepare('SELECT count(*) n FROM xp_requests WHERE guild_id=?')
        .get(guildId).n,
    ).to.equal(1);
  });

  it('fails closed on malformed cutover metadata', () => {
    db.prepare(
      "INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at) VALUES (?,?,'migration.reset','null',1)",
    ).run(guildId, XP_OWNER_ID);
    expect(() => xpDataEpoch(db, guildId)).to.throw('Invalid migration');
    expect(() => assertXpRequestEpoch(db, guildId, 'old-key')).to.throw(
      'Invalid migration',
    );
  });

  it('accepts only explicitly approved role drift without relaxing nickname or membership checks', () => {
    const source = {
      nickname: '[Lv.4] name',
      joinedAt: '2026-01-01',
      roleIds: ['old-role'],
    };
    const member = {
      user: { bot: false },
      nick: source.nickname,
      joined_at: source.joinedAt,
      roles: ['new-role'],
    };
    expect(() => assertMigrationDiscordMember(source, member)).to.throw(
      'without approval',
    );
    expect(() =>
      assertMigrationDiscordMember(source, member, ['new-role']),
    ).not.to.throw();
    expect(() =>
      assertMigrationDiscordMember(source, { ...member, nick: '[Lv.5] name' }, [
        'new-role',
      ]),
    ).to.throw('nickname');
    expect(() =>
      assertMigrationDiscordMember(
        source,
        { ...member, joined_at: '2026-02-01' },
        ['new-role'],
      ),
    ).to.throw('membership');
    expect(() =>
      assertMigrationDiscordMember(
        source,
        { ...member, roles: ['another-role'] },
        ['new-role'],
      ),
    ).to.throw('without approval');
    expect(() =>
      assertMigrationDiscordMember(source, { ...member, roles: ['old-role'] }, [
        'new-role',
      ]),
    ).not.to.throw();
  });

  it('binds role-drift approval to the plan and execution record without altering the frozen XP preview', () => {
    inputs.approvedRoleDriftHash = 'b'.repeat(64);
    const plan = planExperienceReset(db, inputs);
    const result = resetExperience(db, inputs, plan, options);
    expect(result.approvedRoleDriftHash).to.equal(inputs.approvedRoleDriftHash);
    expect(result.plannedTransferXp).to.equal('830');
    delete inputs.approvedRoleDriftHash;
    expect(() => verifyExperienceReset(db, inputs, plan)).to.throw();
  });

  it('rejects stale browser keys, old Discord interactions and old component messages after an approved resumption', () => {
    const result = resetExperience(
      db,
      inputs,
      planExperienceReset(db, inputs),
      options,
    );
    db.prepare(
      "INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at) VALUES (?,?,'migration.resume',?,?)",
    ).run(guildId, XP_OWNER_ID, JSON.stringify(result), cutoverAt + 1);
    const key = `m:${result.epoch}:fresh-key`;
    expect(() => assertXpRequestEpoch(db, guildId, key)).not.to.throw();
    for (const stale of [
      'old-key',
      `m:${'f'.repeat(64)}:old`,
      snowflake(cutoverAt),
      `shop:${snowflake(cutoverAt - 1)}:1:1`,
    ])
      expect(() => assertXpRequestEpoch(db, guildId, stale)).to.throw(
        'STALE_REQUEST',
      );
    expect(() =>
      assertXpRequestEpoch(db, guildId, snowflake(cutoverAt + 1)),
    ).not.to.throw();
    expect(() =>
      assertXpRequestEpoch(
        db,
        guildId,
        `shop:${snowflake(cutoverAt + 1)}:1:1:0123456789abcdef`,
      ),
    ).not.to.throw();
    expect(() =>
      assertXpDiscordEpoch(db, guildId, {
        id: snowflake(cutoverAt + 2),
        message: { id: snowflake(cutoverAt - 1) },
      }),
    ).to.throw('STALE_REQUEST');
    expect(() =>
      assertXpDiscordEpoch(db, guildId, {
        id: snowflake(cutoverAt + 2),
        message: { id: snowflake(cutoverAt + 1) },
      }),
    ).not.to.throw();
    const economy = { db, guildId, clock: () => Date.now() };
    expect(() =>
      XpEconomy.prototype.requestRecord.call(
        economy,
        'purchase',
        { userId: users[0] },
        { key: 'old-key' },
      ),
    ).to.throw('STALE_REQUEST');
    expect(
      XpEconomy.prototype.requestRecord.call(
        economy,
        'purchase',
        { userId: users[0] },
        { key },
      ).previous,
    ).to.equal(undefined);
  });

  it('exposes the cutover epoch to the dashboard and localizes stale-request errors', async () => {
    const result = resetExperience(
      db,
      inputs,
      planExperienceReset(db, inputs),
      options,
    );
    const api = { config: { guildId }, store, clock: () => cutoverAt };
    const response = await XpApi.prototype.route.call(
      api,
      'GET',
      new URL('https://api.example.test/api/me'),
      null,
      {
        session: { user: { id: users[0] } },
        member: {},
        actor: { userId: users[0] },
        permissions: [],
      },
    );
    expect(response.dataEpoch).to.equal(result.epoch);
    let error;
    try {
      assertXpRequestEpoch(db, guildId, 'old-key');
    } catch (caught) {
      error = caught;
    }
    expect(xpApiError(error).body.error.message).to.include('이전');
  });
});
