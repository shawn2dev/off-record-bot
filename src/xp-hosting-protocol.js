export const HOSTING_CHUNK_BYTES = 8 * 1024 * 1024;
export const HOSTING_DATABASE_BYTES = 256 * 1024 * 1024;
export const hostingChunkPath = (path) =>
  /^\/api\/owner\/hosting\/uploads\/([a-f0-9-]{36})\/(\d{1,10})$/.exec(path);
export const hostingDownloadPath = (path) =>
  /^\/api\/owner\/hosting\/backups\/([a-f0-9]{32})\/download$/.exec(path);
