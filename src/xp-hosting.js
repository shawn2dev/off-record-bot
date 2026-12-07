import * as fs from 'node:fs';
import { Buffer } from 'node:buffer';
import { join, dirname, resolve } from 'node:path';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { invalidateXpAuth } from './xp-api-maintenance.js';
import { XpApiError } from './xp-api-errors.js';
import {
  HOSTING_CHUNK_BYTES,
  HOSTING_DATABASE_BYTES,
} from './xp-hosting-protocol.js';

const uuid = '[a-f0-9-]{36}';
const backupName = /^xp-[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.sqlite$/;
const candidateName = new RegExp(`^candidate-${uuid}\\.sqlite$`);
const fail = (code, status = 400) => {
  throw new XpApiError(code, status);
};
const paths = (file) => {
  const database = resolve(file);
  const directory = dirname(database);
  return {
    database,
    directory,
    work: join(directory, 'hosting'),
    backups: join(directory, 'backups'),
  };
};
function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function writeJson(file, value) {
  const temporary = `${file}.tmp`;
  const fd = fs.openSync(temporary, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, file);
  syncDirectory(dirname(file));
}
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function task(input) {
  return new Promise((resolveTask, reject) => {
    let answered = false;
    const worker = new Worker(
      new URL('./xp-hosting-task.js', import.meta.url),
      {
        workerData: input,
        resourceLimits: {
          maxOldGenerationSizeMb: 128,
          maxYoungGenerationSizeMb: 16,
        },
      },
    );
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new XpApiError('HOST_DB_INVALID'));
    }, 60000);
    worker.once('message', (message) => {
      answered = true;
      clearTimeout(timer);
      if (message.error) reject(new XpApiError(message.error));
      else resolveTask(message.result);
    });
    worker.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once('exit', (code) => {
      clearTimeout(timer);
      if (!answered || code !== 0) reject(new XpApiError('HOST_DB_INVALID'));
    });
  });
}
function resetAuthentication(file) {
  const database = new DatabaseSync(file);
  try {
    database.exec('PRAGMA journal_mode = DELETE;');
    invalidateXpAuth(database);
    database.exec('DELETE FROM xp_voice;');
  } finally {
    database.close();
  }
}
function syncFile(file) {
  const fd = fs.openSync(file, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function rollback(p, marker) {
  if (
    !candidateName.test(marker.candidate) ||
    !new RegExp(`^rollback-${uuid}\\.sqlite$`).test(marker.rollback)
  )
    throw new Error('Invalid database recovery journal.');
  const original = join(p.work, marker.rollback);
  if (fs.existsSync(original)) {
    for (const suffix of ['-wal', '-shm'])
      fs.rmSync(`${p.database}${suffix}`, { force: true });
    fs.renameSync(original, p.database);
    syncDirectory(p.directory);
  }
  if (!fs.existsSync(p.database))
    throw new Error(
      'Database recovery could not locate the original database.',
    );
  resetAuthentication(p.database);
  syncFile(p.database);
  writeJson(join(p.work, 'last.json'), {
    state: 'failed',
    at: Date.now(),
    code: 'HOST_RESTORE_ROLLED_BACK',
  });
  fs.rmSync(join(p.work, 'restore.json'));
  syncDirectory(p.work);
}

export function recoverHostingRestore(file) {
  const p = paths(file);
  const marker = readJson(join(p.work, 'restore.json'));
  if (marker) {
    console.error(
      'Recovering the previous database after an incomplete hosting restore.',
    );
    rollback(p, marker);
  } else if (readJson(join(p.work, 'last.json'))?.state === 'queued') {
    console.error(
      'Hosting restore was interrupted before database replacement.',
    );
    resetAuthentication(p.database);
    writeJson(join(p.work, 'last.json'), {
      state: 'failed',
      at: Date.now(),
      code: 'HOST_RESTORE_ROLLED_BACK',
    });
  }
}

export class XpHosting {
  constructor({ databasePath, store, guildId, clock = Date.now }) {
    this.paths = paths(databasePath);
    this.store = store;
    this.guildId = guildId;
    this.clock = clock;
    this.job = null;
    fs.mkdirSync(this.paths.work, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.paths.backups, { recursive: true, mode: 0o700 });
    this.cleanup();
  }

  get busy() {
    return this.job?.state === 'restoring';
  }
  get pendingRestore() {
    return fs.existsSync(join(this.paths.work, 'restore.json'));
  }

  cleanup() {
    this.expire();
    const marker = readJson(join(this.paths.work, 'restore.json'));
    const temporary = new RegExp(
      `^(?:candidate|rollback|snapshot)-${uuid}\\.sqlite(?:-(?:wal|shm))?$`,
    );
    for (const name of fs.readdirSync(this.paths.work)) {
      if (
        !temporary.test(name) ||
        name.startsWith(this.job?.candidate || '\0') ||
        name.startsWith(marker?.rollback || '\0')
      )
        continue;
      const file = join(this.paths.work, name);
      if (this.clock() - fs.lstatSync(file).mtimeMs > 3600000) fs.rmSync(file);
    }
  }

  catalogue() {
    return fs
      .readdirSync(this.paths.backups)
      .filter((name) => backupName.test(name))
      .flatMap((name) => {
        const file = join(this.paths.backups, name);
        let fd;
        try {
          if (!fs.lstatSync(file).isFile()) return [];
          fd = fs.openSync(
            file,
            fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
          );
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.size < 100) return [];
          const header = Buffer.alloc(16);
          fs.readSync(fd, header, 0, 16, 0);
          if (header.toString('binary') !== 'SQLite format 3\0') return [];
          return [
            {
              id: createHash('sha256').update(name).digest('hex').slice(0, 32),
              name,
              sizeBytes: stat.size,
              createdAt: stat.mtimeMs,
              kind: name.startsWith('xp-pre-restore-') ? 'safety' : 'scheduled',
            },
          ];
        } catch (error) {
          if (['ENOENT', 'ELOOP'].includes(error.code)) return [];
          throw error;
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
        }
      })
      .sort(
        (a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name),
      );
  }

  status(offset = 0) {
    this.expire();
    const disk = fs.statfsSync(this.paths.directory);
    const totalBytes = disk.blocks * disk.bsize;
    const freeBytes = disk.bavail * disk.bsize;
    const usedBytes = (disk.blocks - disk.bfree) * disk.bsize;
    const items = this.catalogue();
    return {
      storage: {
        totalBytes,
        freeBytes,
        usedBytes,
        usedPercent: Math.round((usedBytes / totalBytes) * 1000) / 10,
      },
      databaseBytes: fs.statSync(this.paths.database).size,
      items: items.slice(offset, offset + 50),
      total: items.length,
      nextOffset: offset + 50 < items.length ? offset + 50 : null,
      chunkBytes: HOSTING_CHUNK_BYTES,
      maxDatabaseBytes: HOSTING_DATABASE_BYTES,
      job: this.publicJob(),
      lastRestore: readJson(join(this.paths.work, 'last.json')),
    };
  }

  publicJob() {
    if (!this.job) return null;
    const { id, state, received, size, preview, proof, error } = this.job;
    return { id, state, received, size, preview, proof, error };
  }

  expire() {
    if (
      this.job &&
      !this.busy &&
      !this.job.writing &&
      this.job.state !== 'validating' &&
      this.clock() > this.job.expiresAt
    )
      this.cancel();
  }

  begin(size) {
    this.expire();
    if (this.job) fail('HOST_BUSY', 409);
    if (
      !Number.isSafeInteger(size) ||
      size < 100 ||
      size > HOSTING_DATABASE_BYTES
    )
      fail('HOST_DB_SIZE');
    const disk = fs.statfsSync(this.paths.directory);
    if (
      disk.bavail * disk.bsize <
      size * 3 + fs.statSync(this.paths.database).size + 512 * 1024 * 1024
    )
      fail('HOST_DISK_LOW', 409);
    const id = randomUUID();
    const candidate = `candidate-${id}.sqlite`;
    fs.closeSync(fs.openSync(join(this.paths.work, candidate), 'wx', 0o600));
    this.job = {
      id,
      candidate,
      state: 'uploading',
      size,
      received: 0,
      expiresAt: this.clock() + 1800000,
    };
    return this.publicJob();
  }

  chunk(id, offset, bytes) {
    this.expire();
    const job = this.job;
    if (!job || job.id !== id || job.state !== 'uploading')
      fail('HOST_JOB_EXPIRED', 409);
    if (
      !Buffer.isBuffer(bytes) ||
      !bytes.length ||
      bytes.length > HOSTING_CHUNK_BYTES ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset + bytes.length > job.size
    )
      fail('HOST_DB_SIZE');
    const file = join(this.paths.work, job.candidate);
    if (offset < job.received) {
      const old = Buffer.alloc(bytes.length);
      const fd = fs.openSync(file, 'r');
      try {
        fs.readSync(fd, old, 0, old.length, offset);
      } finally {
        fs.closeSync(fd);
      }
      if (offset + bytes.length > job.received || !old.equals(bytes))
        fail('HOST_JOB_EXPIRED', 409);
    } else {
      if (offset !== job.received) fail('HOST_JOB_EXPIRED', 409);
      const fd = fs.openSync(file, 'r+');
      try {
        let written = 0;
        while (written < bytes.length) {
          const count = fs.writeSync(
            fd,
            bytes,
            written,
            bytes.length - written,
            offset + written,
          );
          if (!count)
            throw new Error('Database upload write made no progress.');
          written += count;
        }
        fs.ftruncateSync(fd, offset + bytes.length);
      } finally {
        fs.closeSync(fd);
      }
      job.received += bytes.length;
    }
    job.expiresAt = this.clock() + 1800000;
    return this.publicJob();
  }

  backup(id) {
    const entry = this.catalogue().find((item) => item.id === id);
    if (!entry) fail('NOT_FOUND', 404);
    const fd = fs.openSync(
      join(this.paths.backups, entry.name),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      fs.closeSync(fd);
      fail('NOT_FOUND', 404);
    }
    entry.sizeBytes = stat.size;
    entry.createdAt = stat.mtimeMs;
    return { entry, fd };
  }

  async prepareBackup(id) {
    const { entry, fd } = this.backup(id);
    let job;
    try {
      job = this.begin(entry.sizeBytes);
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
    this.job.writing = true;
    try {
      await pipeline(
        fs.createReadStream(null, { fd }),
        fs.createWriteStream(join(this.paths.work, this.job.candidate), {
          flags: 'w',
          mode: 0o600,
        }),
      );
      this.job.received = entry.sizeBytes;
    } catch (error) {
      this.job.writing = false;
      this.cancel();
      throw error;
    }
    this.job.writing = false;
    return this.validate(job.id);
  }

  validate(id) {
    this.expire();
    const job = this.job;
    if (
      !job ||
      job.id !== id ||
      job.state !== 'uploading' ||
      job.writing ||
      job.received !== job.size
    )
      fail('HOST_JOB_EXPIRED', 409);
    job.state = 'validating';
    const schema = this.store.database
      .prepare(
        'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name',
      )
      .all();
    job.validation = task({
      action: 'validate',
      file: join(this.paths.work, job.candidate),
      version: this.store.database.prepare('PRAGMA user_version').get()
        .user_version,
      schema,
      guildId: this.guildId,
    }).then(
      (preview) => {
        job.preview = preview;
        job.proof = randomBytes(32).toString('hex');
        job.expiresAt = this.clock() + 600000;
        job.state = 'ready';
      },
      (error) => {
        console.error(
          'Hosting database validation failed.',
          error.code || error.name,
        );
        job.state = 'failed';
        job.error =
          error instanceof XpApiError ? error.code : 'HOST_DB_INVALID';
      },
    );
    return this.publicJob();
  }

  claim({ id, proof, confirmation }) {
    this.expire();
    const job = this.job;
    if (
      !job ||
      job.id !== id ||
      job.state !== 'ready' ||
      proof !== job.proof ||
      confirmation !== '복구'
    )
      fail('HOST_JOB_EXPIRED', 409);
    writeJson(join(this.paths.work, 'last.json'), {
      state: 'queued',
      at: this.clock(),
    });
    job.state = 'restoring';
    return job.id;
  }

  cancel() {
    if (!this.job) return {};
    if (this.busy || this.job.writing || this.job.state === 'validating')
      fail('HOST_BUSY', 409);
    for (const suffix of ['', '-wal', '-shm'])
      fs.rmSync(join(this.paths.work, `${this.job.candidate}${suffix}`), {
        force: true,
      });
    this.job = null;
    return {};
  }

  async install(id) {
    if (this.job?.id !== id || !this.busy) fail('HOST_JOB_EXPIRED', 409);
    const p = this.paths;
    const marker = {
      candidate: this.job.candidate,
      rollback: `rollback-${id}.sqlite`,
    };
    const snapshot = join(p.work, `snapshot-${id}.sqlite`);
    try {
      const safety = `xp-pre-restore-${this.clock()}-${id}.sqlite`;
      await task({
        action: 'snapshot',
        file: p.database,
        destination: snapshot,
      });
      fs.chmodSync(snapshot, 0o600);
      syncFile(snapshot);
      fs.renameSync(snapshot, join(p.backups, safety));
      syncDirectory(p.backups);
      syncFile(join(p.work, marker.candidate));
      writeJson(join(p.work, 'restore.json'), marker);
      resetAuthentication(p.database);
      fs.renameSync(p.database, join(p.work, marker.rollback));
      syncDirectory(p.directory);
      syncDirectory(p.work);
      for (const suffix of ['-wal', '-shm'])
        fs.rmSync(`${p.database}${suffix}`, { force: true });
      fs.renameSync(join(p.work, marker.candidate), p.database);
      syncDirectory(p.directory);
      syncDirectory(p.work);
      writeJson(join(p.work, 'last.json'), {
        state: 'starting',
        at: this.clock(),
      });
    } catch (error) {
      console.error(
        'Hosting restore failed; restoring the previous database.',
        error.code || error.name,
      );
      if (readJson(join(p.work, 'restore.json'))) rollback(p, marker);
      else
        writeJson(join(p.work, 'last.json'), {
          state: 'failed',
          at: this.clock(),
          code: 'HOST_RESTORE_ROLLED_BACK',
        });
    } finally {
      for (const suffix of ['', '-wal', '-shm'])
        fs.rmSync(`${snapshot}${suffix}`, { force: true });
    }
  }

  confirmStartup() {
    const p = this.paths;
    const marker = readJson(join(p.work, 'restore.json'));
    if (!marker) return;
    writeJson(join(p.work, 'last.json'), {
      state: 'completed',
      at: this.clock(),
    });
    fs.rmSync(join(p.work, 'restore.json'));
    syncDirectory(p.work);
    fs.rmSync(join(p.work, marker.rollback), { force: true });
  }
}
