import { expect } from 'chai';
import { describe, it, beforeEach, afterEach } from 'mocha';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sinon from 'sinon';
import { spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { XpStore } from '../src/xp-store.js';
import { XpAuth } from '../src/xp-auth.js';
import { XpHosting, recoverHostingRestore } from '../src/xp-hosting.js';
import {
  HOSTING_CHUNK_BYTES,
  HOSTING_DATABASE_BYTES,
} from '../src/xp-hosting-protocol.js';
import { XP_OWNER_ID, defaultXpSettings } from '../src/xp-settings.js';

const GUILD = '111111111111111118';
const LATE = '222222222222222222';
describe('DB-only owner hosting service', function () {
  this.timeout(15000);
  let directory, file, store, hosting, time, backup;
  const open = () => {
    store = new XpStore(file);
    new XpAuth(store, { guildId: GUILD });
    hosting = new XpHosting({
      databasePath: file,
      store,
      guildId: GUILD,
      clock: () => time,
    });
  };
  beforeEach(() => {
    directory = fs.mkdtempSync(join(tmpdir(), 'offrecord-hosting-'));
    file = join(directory, 'xp.sqlite');
    time = Date.now();
    open();
    store.activate(GUILD, XP_OWNER_ID, time);
    backup = join(directory, 'backups', 'xp-20261207T030000Z.sqlite');
    store.database.prepare('VACUUM INTO ?').run(backup);
    sinon.stub(console, 'error');
  });
  afterEach(async () => {
    await hosting.job?.validation;
    try {
      store.close();
    } catch (error) {
      if (error.code !== 'ERR_INVALID_STATE') throw error;
    }
    sinon.restore();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const prepare = async () => {
    const job = await hosting.prepareBackup(hosting.catalogue()[0].id);
    await hosting.job.validation;
    expect(hosting.job.state).to.equal('ready');
    return { id: job.id, proof: hosting.job.proof, confirmation: '복구' };
  };
  const tamper = (sql) => {
    const db = new DatabaseSync(backup);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };

  it('reports exact filesystem metrics and only regular SQLite snapshots, newest first', () => {
    const second = join(directory, 'backups', 'xp-manual.sqlite');
    fs.copyFileSync(backup, second);
    fs.utimesSync(backup, new Date(time - 10000), new Date(time - 10000));
    fs.utimesSync(second, new Date(time), new Date(time));
    const secret = join(directory, 'private.env');
    fs.writeFileSync(secret, 'PRIVATE_TEST_VALUE=not-a-database\n');
    fs.symlinkSync(backup, join(directory, 'backups', 'xp-symlink.sqlite'));
    fs.copyFileSync(secret, join(directory, 'backups', 'xp-not-db.sqlite'));
    fs.mkdirSync(join(directory, 'backups', 'xp-directory.sqlite'));
    const result = hosting.status();
    const disk = fs.statfsSync(directory);
    expect(result.storage.totalBytes).to.equal(disk.blocks * disk.bsize);
    expect(result.storage.freeBytes).to.be.greaterThan(0);
    expect(result.items.map((row) => row.name)).to.deep.equal([
      'xp-manual.sqlite',
      'xp-20261207T030000Z.sqlite',
    ]);
    expect(result.items[0].sizeBytes).to.equal(fs.statSync(second).size);
    expect(JSON.stringify(result))
      .not.to.include(directory)
      .and.not.to.include('PRIVATE_TEST_VALUE');
    expect(() => hosting.backup('../../private.env'))
      .to.throw()
      .with.property('code', 'NOT_FOUND');
    expect(fs.readFileSync(secret, 'utf8')).to.equal(
      'PRIVATE_TEST_VALUE=not-a-database\n',
    );
    const { fd, entry } = hosting.backup(result.items[0].id);
    try {
      expect(fs.readFileSync(fd)).to.deep.equal(fs.readFileSync(second));
    } finally {
      fs.closeSync(fd);
    }
    expect(entry.name).to.equal('xp-manual.sqlite');
  });

  it('paginates exactly fifty backups without reversing the newest-first order', () => {
    for (let index = 0; index < 55; index++) {
      const path = join(directory, 'backups', `xp-manual-${index}.sqlite`);
      fs.copyFileSync(backup, path);
      fs.utimesSync(
        path,
        new Date(time + index * 1000),
        new Date(time + index * 1000),
      );
    }
    const first = hosting.status();
    const second = hosting.status(first.nextOffset);
    expect(first.items).to.have.length(50);
    expect(second.items).to.have.length(6);
    expect(second.nextOffset).to.equal(null);
    expect(
      new Set([...first.items, ...second.items].map((row) => row.id)).size,
    ).to.equal(56);
  });

  it('bounds upload sizes, offsets, concurrent jobs and exact retried chunks', () => {
    for (const size of [0, 99, HOSTING_DATABASE_BYTES + 1, '100', 1.5])
      expect(() => hosting.begin(size))
        .to.throw()
        .with.property('code', 'HOST_DB_SIZE');
    const job = hosting.begin(200);
    expect(() => hosting.begin(200))
      .to.throw()
      .with.property('code', 'HOST_BUSY');
    const bytes = Buffer.alloc(100, 5);
    expect(hosting.chunk(job.id, 0, bytes).received).to.equal(100);
    expect(hosting.chunk(job.id, 0, bytes).received).to.equal(100);
    expect(() => hosting.chunk(job.id, 0, Buffer.alloc(100, 6))).to.throw();
    expect(() => hosting.chunk(job.id, 101, bytes)).to.throw();
    expect(() => hosting.chunk(job.id, -1, bytes)).to.throw();
    expect(() =>
      hosting.chunk(job.id, 100, Buffer.alloc(HOSTING_CHUNK_BYTES + 1)),
    ).to.throw();
    expect(() => hosting.validate(job.id)).to.throw();
    hosting.chunk(job.id, 100, bytes);
    expect(
      fs.statSync(join(directory, 'hosting', hosting.job.candidate)).mode &
        0o777,
    ).to.equal(0o600);
    hosting.cancel();
    expect(hosting.publicJob()).to.equal(null);
  });

  it('expires abandoned uploads and does not alter the live database', () => {
    const job = hosting.begin(200);
    const staged = join(directory, 'hosting', hosting.job.candidate);
    hosting.chunk(job.id, 0, Buffer.alloc(100));
    time += 1800001;
    hosting.expire();
    expect(fs.existsSync(staged)).to.equal(false);
    expect(hosting.publicJob()).to.equal(null);
    expect(store.member(GUILD, XP_OWNER_ID).active).to.equal(1);
  });

  it('cleans abandoned staging files without deleting ordinary private files', () => {
    const job = hosting.begin(200);
    const old = join(directory, 'hosting', hosting.job.candidate);
    hosting.job = null;
    const secret = join(directory, 'hosting', 'private.env');
    fs.writeFileSync(secret, 'PRIVATE_TEST_VALUE=untouched');
    fs.utimesSync(old, new Date(time - 3600001), new Date(time - 3600001));
    hosting.cleanup();
    expect(fs.existsSync(old)).to.equal(false);
    expect(fs.readFileSync(secret, 'utf8')).to.include('untouched');
    expect(() => hosting.chunk(job.id, 0, Buffer.alloc(100))).to.throw();
  });

  it('accepts schema-one authentication backups and upgrades them on reopen without changing member data', async () => {
    tamper('DROP TABLE xp_auth_refresh; UPDATE xp_auth_schema SET version = 1');
    await prepare();
    const restored = new XpStore(
      join(directory, 'hosting', hosting.job.candidate),
    );
    try {
      new XpAuth(restored, { guildId: GUILD });
      expect(
        restored.database
          .prepare('SELECT MAX(version) AS version FROM xp_auth_schema')
          .get().version,
      ).to.equal(2);
      expect(
        restored.database
          .prepare('SELECT COUNT(*) AS n FROM xp_auth_refresh')
          .get().n,
      ).to.equal(0);
      expect(restored.profile(GUILD, XP_OWNER_ID)).to.deep.equal(
        store.profile(GUILD, XP_OWNER_ID),
      );
    } finally {
      restored.close();
    }
  });

  it('publishes the daily backup atomically and leaves no unverified staging file', function () {
    const available = spawnSync('sqlite3', ['--version']);
    if (available.error?.code === 'ENOENT') this.skip();
    const result = spawnSync('bash', ['scripts/backup-xp.sh'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        XP_DATABASE_PATH: file,
        XP_BACKUP_DIRECTORY: join(directory, 'backups'),
      },
    });
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.include('verified');
    expect(
      fs
        .readdirSync(join(directory, 'backups'))
        .filter((name) => name.startsWith('.xp-backup.')),
    ).to.deep.equal([]);
    for (const entry of hosting.catalogue()) {
      const db = new DatabaseSync(join(directory, 'backups', entry.name), {
        readOnly: true,
      });
      try {
        expect(
          db.prepare('PRAGMA integrity_check').get().integrity_check,
        ).to.equal('ok');
      } finally {
        db.close();
      }
    }
  });

  for (const [label, sql, code] of [
    ['newer schema', 'PRAGMA user_version = 999', 'HOST_DB_INCOMPATIBLE'],
    [
      'unrecognized triggers',
      'CREATE TRIGGER unexpected AFTER INSERT ON xp_messages BEGIN DELETE FROM xp_members; END',
      'HOST_DB_INCOMPATIBLE',
    ],
    [
      'SQLite-prefixed triggers masquerading as internal schema objects',
      'CREATE TRIGGER sqliteXhidden AFTER INSERT ON xp_runtime BEGIN DELETE FROM xp_members; END',
      'HOST_DB_INCOMPATIBLE',
    ],
    [
      'newer authentication schema',
      'INSERT INTO xp_auth_schema VALUES (99)',
      'HOST_DB_INCOMPATIBLE',
    ],
    [
      'another guild',
      `INSERT INTO xp_runtime VALUES (1, '${LATE}', 0, 0, '${XP_OWNER_ID}')`,
      'HOST_DB_GUILD',
    ],
    [
      'inconsistent XP ledger',
      'UPDATE xp_members SET xp_milli = 1000',
      'HOST_DB_INVALID',
    ],
    [
      'malformed access JSON',
      `INSERT INTO xp_settings VALUES ('${GUILD}', 'access', 1, 'not-json', 0, '${XP_OWNER_ID}')`,
      'HOST_DB_INVALID',
    ],
    [
      'invalid access permissions that would prevent login',
      `INSERT INTO xp_settings VALUES ('${GUILD}', 'access', 1, '{"adminRoles":null}', 0, '${XP_OWNER_ID}')`,
      'HOST_DB_INVALID',
    ],
  ]) {
    it(`rejects ${label} without changing live data`, async () => {
      tamper(sql);
      await hosting.prepareBackup(hosting.catalogue()[0].id);
      await hosting.job.validation;
      expect(hosting.job.state).to.equal('failed');
      expect(hosting.job.error).to.equal(code);
      expect(store.member(GUILD, XP_OWNER_ID).xp_milli).to.equal(0);
    });
  }

  it('rejects a malformed uploaded file with an explicit failed job', async () => {
    const job = hosting.begin(100);
    hosting.chunk(job.id, 0, Buffer.alloc(100, 42));
    hosting.validate(job.id);
    expect(() => hosting.cancel())
      .to.throw()
      .with.property('code', 'HOST_BUSY');
    await hosting.job.validation;
    expect(hosting.publicJob()).to.include({
      state: 'failed',
      error: 'HOST_DB_INVALID',
    });

    it('accepts current validated settings across every dashboard section', async () => {
      for (const section of [
        'activity',
        'logs',
        'rolepolicy',
        'attendance',
        'lifecycle',
        'access',
        'gift',
        'nickname',
        'raffle',
        'shop',
        'games',
      ]) {
        store.updateSettings(
          GUILD,
          section,
          defaultXpSettings(section),
          0,
          { userId: XP_OWNER_ID, roleIds: [] },
          time,
        );
      }
      fs.rmSync(backup);
      store.database.prepare('VACUUM INTO ?').run(backup);
      await prepare();
      expect(hosting.job.preview.schemaVersion).to.equal(12);
    });
  });

  it('requires the exact typed confirmation and fresh proof before claiming a restore', async () => {
    const request = await prepare();
    expect(() =>
      hosting.claim({ ...request, confirmation: '복구 ' }),
    ).to.throw();
    expect(() => hosting.claim({ ...request, proof: 'wrong' })).to.throw();
    time += 600001;
    expect(() => hosting.claim(request)).to.throw();
    expect(hosting.publicJob()).to.equal(null);
  });

  it('records an interrupted accepted request even if shutdown fails before replacing the DB', async () => {
    const request = await prepare();
    store.activate(GUILD, LATE, time);
    hosting.claim(request);
    expect(hosting.status().lastRestore.state).to.equal('queued');
    store.close();
    recoverHostingRestore(file);
    open();
    expect(store.member(GUILD, LATE).active).to.equal(1);
    expect(hosting.status().lastRestore.state).to.equal('failed');
  });

  it('restores a validated uploaded DB, saves the current DB and revokes sessions', async () => {
    tamper(
      "INSERT INTO xp_auth_sessions VALUES ('hash', '111111111111111118', 'owner', '{}', 0, 0, 9999999999999)",
    );
    const bytes = fs.readFileSync(backup);
    const upload = hosting.begin(bytes.length);
    hosting.chunk(upload.id, 0, bytes);
    hosting.validate(upload.id);
    await hosting.job.validation;
    expect(hosting.job.state).to.equal('ready');
    store.activate(GUILD, LATE, time);
    const id = hosting.claim({
      id: upload.id,
      proof: hosting.job.proof,
      confirmation: '복구',
    });
    expect(() => hosting.cancel()).to.throw();
    store.close();
    await hosting.install(id);
    open();
    expect(store.member(GUILD, LATE)).to.equal(undefined);
    expect(
      store.database
        .prepare('SELECT guild_id FROM xp_runtime WHERE id = 1')
        .get().guild_id,
    ).to.equal(GUILD);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_auth_sessions').get()
        .n,
    ).to.equal(0);
    expect(hosting.pendingRestore).to.equal(true);
    hosting.confirmStartup();
    expect(hosting.status().lastRestore.state).to.equal('completed');
    expect(hosting.pendingRestore).to.equal(false);
    const safety = hosting.catalogue().find((row) => row.kind === 'safety');
    const saved = new DatabaseSync(join(directory, 'backups', safety.name), {
      readOnly: true,
    });
    try {
      expect(
        saved.prepare('SELECT 1 FROM xp_members WHERE user_id = ?').get(LATE),
      ).not.to.equal(undefined);
    } finally {
      saved.close();
    }
    expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
  });

  for (const stage of ['journal', 'original-moved', 'candidate-installed']) {
    it(`recovers the original DB after interruption at ${stage}`, async () => {
      const request = await prepare();
      store.activate(GUILD, LATE, time);
      const id = hosting.claim(request);
      const candidate = join(directory, 'hosting', hosting.job.candidate);
      store.close();
      await hosting.install(id);
      if (stage !== 'candidate-installed') fs.renameSync(file, candidate);
      if (stage === 'journal')
        fs.renameSync(
          join(directory, 'hosting', `rollback-${id}.sqlite`),
          file,
        );
      recoverHostingRestore(file);
      open();
      expect(store.member(GUILD, LATE).active).to.equal(1);
      expect(hosting.status().lastRestore.state).to.equal('failed');
      expect(hosting.pendingRestore).to.equal(false);
    });
  }

  it('keeps the original DB and reports failure if installation cannot use its candidate', async () => {
    const request = await prepare();
    const candidate = join(directory, 'hosting', hosting.job.candidate);
    const id = hosting.claim(request);
    fs.rmSync(candidate);
    store.close();
    await hosting.install(id);
    open();
    expect(store.member(GUILD, XP_OWNER_ID).active).to.equal(1);
    expect(hosting.status().lastRestore.state).to.equal('failed');
    expect(hosting.pendingRestore).to.equal(false);
  });
});
