const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');

const root = __dirname;
function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || match[1].startsWith('#') || process.env[match[1]] !== undefined) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    process.env[match[1]] = value;
  }
}
loadDotEnv(process.env.DOTENV_PATH || path.join(root, '.env'));

function configuredAdmins() {
  const indexes = new Set();
  for (const key of Object.keys(process.env)) {
    const match = /^ADMIN_(\d+)_(?:USERNAME|PASSWORD|EMAIL)$/.exec(key);
    if (match) indexes.add(Number(match[1]));
  }
  const usernames = new Set();
  const emails = new Set();
  return [...indexes].sort((a, b) => a - b).flatMap(index => {
    const username = String(process.env[`ADMIN_${index}_USERNAME`] || '').trim();
    const password = String(process.env[`ADMIN_${index}_PASSWORD`] || '');
    const configuredEmail = String(process.env[`ADMIN_${index}_EMAIL`] || '').trim().toLowerCase();
    if (!username && !password && !configuredEmail) return [];
    if (!username || !password) throw new Error(`ADMIN_${index}_USERNAME and ADMIN_${index}_PASSWORD must both be set.`);
    if (!/^[a-zA-Z0-9_-]{3,24}$/.test(username)) throw new Error(`ADMIN_${index}_USERNAME must be 3–24 letters, numbers, dashes, or underscores.`);
    if (password.length < 10 || password.length > 200) throw new Error(`ADMIN_${index}_PASSWORD must be between 10 and 200 characters.`);
    if (configuredEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(configuredEmail)) throw new Error(`ADMIN_${index}_EMAIL must be a valid email address.`);
    const normalizedUsername = username.toLowerCase();
    if (usernames.has(normalizedUsername)) throw new Error(`Admin username "${username}" is configured more than once.`);
    const email = configuredEmail || `admin-${index}@admins.local`;
    if (emails.has(email)) throw new Error(`Admin email "${email}" is configured more than once.`);
    usernames.add(normalizedUsername);
    emails.add(email);
    return [{ index, username, password, email }];
  });
}

const adminAccounts = configuredAdmins();
const scrypt = promisify(crypto.scrypt);
const publicDir = path.join(root, 'public');
const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
const uploadDir = path.join(dataDir, 'uploads');
const databasePath = path.join(dataDir, 'project-container.sqlite');
const port = Number(process.env.PORT || 3001);
function configuredBytes(value, fallback, minimum = 1) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : fallback;
}
function formatByteLimit(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = Math.min(Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)), units.length - 1);
  const amount = bytes / (1024 ** index);
  return `${Number.isInteger(amount) ? amount : amount.toFixed(1)} ${units[index]}`;
}
const chunkSize = Math.min(64 * 1024 ** 2, Math.max(1024 ** 2, configuredBytes(process.env.CHUNK_SIZE_BYTES, 8 * 1024 ** 2)));
const projectQuota = Math.max(chunkSize, configuredBytes(process.env.PROJECT_QUOTA_BYTES, 100 * 1024 ** 3));
const maxFileSize = Math.max(chunkSize, configuredBytes(process.env.MAX_FILE_BYTES, projectQuota));
const sessionLifetime = 30 * 24 * 60 * 60 * 1000;
const activeChunkWrites = new Set();
const mimeTypes = {
  '.7z': 'application/x-7z-compressed', '.aac': 'audio/aac', '.avi': 'video/x-msvideo',
  '.c': 'text/x-c', '.cc': 'text/x-c++', '.conf': 'text/plain', '.cpp': 'text/x-c++',
  '.css': 'text/css', '.csv': 'text/csv', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gif': 'image/gif', '.go': 'text/x-go', '.gz': 'application/gzip', '.heic': 'image/heic',
  '.html': 'text/html', '.ico': 'image/x-icon', '.java': 'text/x-java-source', '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg', '.js': 'text/javascript', '.json': 'application/json', '.jsx': 'text/jsx',
  '.m4a': 'audio/mp4', '.md': 'text/markdown', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4', '.pdf': 'application/pdf', '.php': 'text/x-php', '.png': 'image/png',
  '.py': 'text/x-python', '.rar': 'application/vnd.rar', '.rs': 'text/plain', '.sh': 'text/x-shellscript',
  '.sql': 'application/sql', '.svg': 'image/svg+xml', '.tar': 'application/x-tar', '.toml': 'application/toml',
  '.ts': 'text/typescript', '.tsx': 'text/tsx', '.txt': 'text/plain', '.wav': 'audio/wav',
  '.webm': 'video/webm', '.webp': 'image/webp', '.xml': 'application/xml', '.yaml': 'text/yaml',
  '.yml': 'text/yaml', '.zip': 'application/zip'
};

fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(path.join(dataDir, 'projects'), { recursive: true });
const db = new DatabaseSync(databasePath);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    public_id TEXT NOT NULL COLLATE NOCASE UNIQUE,
    login_name TEXT COLLATE NOCASE,
    display_name TEXT NOT NULL,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS stages (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    depends_on_stage_id TEXT REFERENCES stages(id) ON DELETE SET NULL,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS memberships (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    access TEXT NOT NULL CHECK(access IN ('view', 'edit')),
    assigned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(project_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS files (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    stage_id TEXT NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
    relative_path TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    source_modified_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(stage_id, relative_path)
  );
  CREATE INDEX IF NOT EXISTS files_project_stage ON files(project_id, stage_id);
  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    stage_id TEXT NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    relative_path TEXT NOT NULL,
    size INTEGER NOT NULL,
    source_modified_at INTEGER NOT NULL,
    chunk_size INTEGER NOT NULL,
    chunk_count INTEGER NOT NULL,
    completed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS uploads_resume ON uploads(project_id, stage_id, relative_path, size, source_modified_at);
  CREATE TABLE IF NOT EXISTS upload_chunks (
    upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY(upload_id, chunk_index)
  );
`);
const userColumns = db.prepare('PRAGMA table_info(users)').all().map(column => column.name);
if (!userColumns.includes('login_name')) db.exec('ALTER TABLE users ADD COLUMN login_name TEXT COLLATE NOCASE');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_login_name ON users(login_name) WHERE login_name IS NOT NULL');

const statements = {
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  userByPublicId: db.prepare('SELECT * FROM users WHERE public_id = ? COLLATE NOCASE'),
  stageById: db.prepare('SELECT * FROM stages WHERE id = ? AND project_id = ?'),
  projectById: db.prepare('SELECT * FROM projects WHERE id = ?'),
  fileByPath: db.prepare('SELECT * FROM files WHERE stage_id = ? AND relative_path = ?'),
  uploadById: db.prepare('SELECT * FROM uploads WHERE id = ?'),
  uploadChunks: db.prepare('SELECT chunk_index FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index'),
  memberships: db.prepare(`SELECT p.id, p.name, p.description, p.created_at, p.updated_at,
      u.display_name AS owner_name, u.public_id AS owner_public_id, m.access
    FROM memberships m JOIN projects p ON p.id = m.project_id JOIN users u ON u.id = p.owner_id
    WHERE m.user_id = ? ORDER BY p.updated_at DESC`),
  ownedProjects: db.prepare(`SELECT p.id, p.name, p.description, p.created_at, p.updated_at,
      u.display_name AS owner_name, u.public_id AS owner_public_id, 'owner' AS access
    FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.owner_id = ? ORDER BY p.updated_at DESC`)
};

function json(res, status, data, headers = {}) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function fail(res, status, message, code) {
  json(res, status, { error: message, ...(code ? { code } : {}) });
}

async function readJson(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Request body is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('Request body must be valid JSON.'), { status: 400 }); }
}

function normalizeRelativePath(value) {
  if (typeof value !== 'string' || value.length > 1000 || value.includes('\0')) throw Object.assign(new Error('Invalid file path.'), { status: 400 });
  const replaced = value.replaceAll('\\', '/');
  if (replaced.startsWith('/') || /^[a-zA-Z]:/.test(replaced)) throw Object.assign(new Error('Absolute paths are not allowed.'), { status: 400 });
  const parts = replaced.split('/').filter(part => part && part !== '.');
  if (!parts.length || parts.some(part => part === '..')) throw Object.assign(new Error('Invalid file path.'), { status: 400 });
  return parts.join('/');
}

function parseCookie(req, key) {
  const entry = (req.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(`${key}=`));
  return entry ? entry.slice(key.length + 1) : '';
}

function cookieOptions(req) {
  const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(sessionLifetime / 1000)}${secure ? '; Secure' : ''}`;
}

async function currentUser(req) {
  const token = parseCookie(req, 'pc_session');
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const row = db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`).get(tokenHash, Date.now());
  return row || null;
}

function publicUser(user) {
  return { id: user.id, userId: user.public_id, loginName: user.login_name || null, name: user.display_name, email: user.email, role: user.role, createdAt: user.created_at };
}

function issueSession(res, req, user) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  db.prepare('INSERT INTO sessions(token_hash, user_id, expires_at) VALUES(?, ?, ?)').run(tokenHash, user.id, Date.now() + sessionLifetime);
  res.setHeader('Set-Cookie', `pc_session=${token}; ${cookieOptions(req)}`);
}

function projectAccess(projectId, userId) {
  const project = statements.projectById.get(projectId);
  if (!project) return { project: null, access: null };
  if (project.owner_id === userId) return { project, access: 'owner' };
  const membership = db.prepare('SELECT access FROM memberships WHERE project_id = ? AND user_id = ?').get(projectId, userId);
  return { project, access: membership?.access || null };
}

function requireProject(req, res, projectId, mode = 'view') {
  const result = projectAccess(projectId, req.user.id);
  if (!result.project) { fail(res, 404, 'Project not found.'); return null; }
  if (!result.access) { fail(res, 403, 'You do not have access to this project.'); return null; }
  if (mode === 'edit' && result.access === 'view') { fail(res, 403, 'This project is shared with view access.'); return null; }
  return result;
}

function projectDirectory(projectId, stageId) {
  return path.join(dataDir, 'projects', projectId, stageId);
}

function storagePath(projectId, stageId, relativePath) {
  const base = projectDirectory(projectId, stageId);
  const target = path.resolve(base, ...relativePath.split('/'));
  if (!target.startsWith(`${base}${path.sep}`)) throw Object.assign(new Error('Invalid file path.'), { status: 400 });
  return target;
}

function stageForRequest(res, projectId, stageId) {
  const stage = statements.stageById.get(stageId, projectId);
  if (!stage) fail(res, 404, 'Stage not found.');
  return stage;
}

function projectRows(user) {
  const rows = [...statements.ownedProjects.all(user.id), ...statements.memberships.all(user.id)];
  return rows.map(row => {
    const stageCount = db.prepare('SELECT COUNT(*) AS count FROM stages WHERE project_id = ?').get(row.id).count;
    const fileCount = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM files WHERE project_id = ?').get(row.id);
    return { id: row.id, name: row.name, description: row.description, ownerName: row.owner_name, ownerUserId: row.owner_public_id, access: row.access, createdAt: row.created_at, updatedAt: row.updated_at, stageCount, fileCount: fileCount.count, bytes: fileCount.bytes };
  }).sort((a, b) => b.updatedAt - a.updatedAt);
}

function listFolder(projectId, stageId, folder) {
  const prefix = folder ? `${folder}/` : '';
  const rows = db.prepare('SELECT relative_path, size, mime_type, source_modified_at, updated_at FROM files WHERE project_id = ? AND stage_id = ? AND substr(relative_path, 1, length(?)) = ? ORDER BY relative_path COLLATE NOCASE').all(projectId, stageId, prefix, prefix);
  const entries = new Map();
  for (const row of rows) {
    const rest = row.relative_path.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf('/');
    if (slash === -1) entries.set(rest, { name: rest, path: row.relative_path, type: 'file', size: row.size, mimeType: row.mime_type, modifiedAt: row.updated_at, sourceModifiedAt: row.source_modified_at });
    else {
      const name = rest.slice(0, slash);
      if (!entries.has(name)) entries.set(name, { name, path: `${prefix}${name}`, type: 'folder' });
    }
  }
  return [...entries.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1));
}

function uploadChunkRecords(uploadId) {
  return db.prepare('SELECT chunk_index AS chunkIndex, size, sha256 FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index').all(uploadId);
}

function uploadIsWriting(uploadId) {
  for (const key of activeChunkWrites) if (key.startsWith(`${uploadId}:`)) return true;
  return false;
}

function pruneExpiredUploads() {
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const expired = db.prepare('SELECT id FROM uploads WHERE completed = 0 AND updated_at < ?').all(cutoff);
  for (const upload of expired) {
    if (uploadIsWriting(upload.id)) continue;
    db.prepare('DELETE FROM uploads WHERE id = ?').run(upload.id);
    fs.rmSync(path.join(uploadDir, `${upload.id}.part`), { force: true });
  }
}
pruneExpiredUploads();
setInterval(pruneExpiredUploads, 24 * 60 * 60 * 1000).unref();

const crcTables = Array.from({ length: 8 }, () => new Uint32Array(256));
for (let index = 0; index < 256; index++) {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  crcTables[0][index] = value >>> 0;
}
for (let tableIndex = 1; tableIndex < crcTables.length; tableIndex++) {
  for (let index = 0; index < 256; index++) {
    const previous = crcTables[tableIndex - 1][index];
    crcTables[tableIndex][index] = crcTables[0][previous & 0xff] ^ (previous >>> 8);
  }
}

function updateCrc(crc, buffer) {
  let value = crc;
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const block = value ^ buffer.readUInt32LE(offset);
    value = crcTables[7][block & 0xff]
      ^ crcTables[6][(block >>> 8) & 0xff]
      ^ crcTables[5][(block >>> 16) & 0xff]
      ^ crcTables[4][block >>> 24]
      ^ crcTables[3][buffer[offset + 4]]
      ^ crcTables[2][buffer[offset + 5]]
      ^ crcTables[1][buffer[offset + 6]]
      ^ crcTables[0][buffer[offset + 7]];
    offset += 8;
  }
  for (; offset < buffer.length; offset++) value = crcTables[0][(value ^ buffer[offset]) & 0xff] ^ (value >>> 8);
  return value >>> 0;
}

async function writeArchive(res, entries, projectName, stageName) {
  let offset = 0n;
  const central = [];
  const write = async buffer => {
    if (!res.write(buffer)) await new Promise((resolve, reject) => {
      res.once('drain', resolve);
      res.once('error', reject);
    });
    offset += BigInt(buffer.length);
  };
  const dosDateTime = timestamp => {
    const date = new Date(timestamp || Date.now());
    const year = Math.max(1980, date.getUTCFullYear());
    const time = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2);
    const day = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
    return { time, day };
  };

  for (const entry of entries) {
    const filePath = storagePath(entry.project_id, entry.stage_id, entry.relative_path);
    const stat = await fsp.stat(filePath);
    const archivePath = entry.archivePath || entry.relative_path;
    const filename = Buffer.from(archivePath.replaceAll('\\', '/'));
    const { time, day } = dosDateTime(stat.mtimeMs);
    const localOffset = offset;
    const flags = 0x0808;
    const localExtra = Buffer.alloc(20);
    localExtra.writeUInt16LE(0x0001, 0);
    localExtra.writeUInt16LE(16, 2);
    localExtra.writeBigUInt64LE(0n, 4);
    localExtra.writeBigUInt64LE(0n, 12);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(45, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(day, 12);
    header.writeUInt32LE(0, 14);
    header.writeUInt32LE(0xffffffff, 18);
    header.writeUInt32LE(0xffffffff, 22);
    header.writeUInt16LE(filename.length, 26);
    header.writeUInt16LE(localExtra.length, 28);
    await write(header);
    await write(filename);
    await write(localExtra);

    let crc = 0xffffffff;
    let size = 0n;
    for await (const bytes of fs.createReadStream(filePath)) {
      crc = updateCrc(crc, bytes);
      size += BigInt(bytes.length);
      await write(bytes);
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const descriptor = Buffer.alloc(24);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeBigUInt64LE(size, 8);
    descriptor.writeBigUInt64LE(size, 16);
    await write(descriptor);

    const extra = Buffer.alloc(28);
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(24, 2);
    extra.writeBigUInt64LE(size, 4);
    extra.writeBigUInt64LE(size, 12);
    extra.writeBigUInt64LE(localOffset, 20);
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(45, 4);
    centralHeader.writeUInt16LE(45, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(time, 12);
    centralHeader.writeUInt16LE(day, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(0xffffffff, 20);
    centralHeader.writeUInt32LE(0xffffffff, 24);
    centralHeader.writeUInt16LE(filename.length, 28);
    centralHeader.writeUInt16LE(extra.length, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(0xffffffff, 42);
    central.push({ centralHeader, filename, extra });
  }

  const centralOffset = offset;
  for (const row of central) {
    await write(row.centralHeader);
    await write(row.filename);
    await write(row.extra);
  }
  const centralSize = offset - centralOffset;
  const zip64Offset = offset;
  const zip64 = Buffer.alloc(56);
  zip64.writeUInt32LE(0x06064b50, 0);
  zip64.writeBigUInt64LE(44n, 4);
  zip64.writeUInt16LE(45, 12);
  zip64.writeUInt16LE(45, 14);
  zip64.writeUInt32LE(0, 16);
  zip64.writeUInt32LE(0, 20);
  zip64.writeBigUInt64LE(BigInt(central.length), 24);
  zip64.writeBigUInt64LE(BigInt(central.length), 32);
  zip64.writeBigUInt64LE(centralSize, 40);
  zip64.writeBigUInt64LE(centralOffset, 48);
  await write(zip64);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeUInt32LE(0, 4);
  locator.writeBigUInt64LE(zip64Offset, 8);
  locator.writeUInt32LE(1, 16);
  await write(locator);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(0xffff, 8);
  end.writeUInt16LE(0xffff, 10);
  end.writeUInt32LE(0xffffffff, 12);
  end.writeUInt32LE(0xffffffff, 16);
  end.writeUInt16LE(0, 20);
  await write(end);
  res.end();
}

async function streamFile(req, res, projectId, stageId, file, download) {
  const target = storagePath(projectId, stageId, file.relative_path);
  let stat;
  try { stat = await fsp.stat(target); }
  catch { return fail(res, 404, 'File data is missing from storage.'); }
  const mime = file.mime_type || mimeTypes[path.extname(file.relative_path).toLowerCase()] || 'application/octet-stream';
  const originalFilename = path.posix.basename(file.relative_path);
  const filename = originalFilename.replace(/[^\x20-\x7E]|[\r\n"\\]/g, '_');
  const encodedFilename = encodeURIComponent(originalFilename).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  const headers = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=60',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"; filename*=UTF-8''${encodedFilename}`,
    'X-Content-Type-Options': 'nosniff',
    ETag: `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`
  };
  if (['text/html', 'application/xhtml+xml', 'image/svg+xml', 'application/xml', 'text/xml'].includes(mime)) headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
  const range = req.headers.range;
  if (stat.size === 0) {
    if (range) return res.writeHead(416, { 'Content-Range': 'bytes */0' }).end();
    headers['Content-Length'] = 0;
    res.writeHead(200, headers);
    return res.end();
  }
  let start = 0;
  let end = stat.size - 1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) return res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
    if (!match[1]) start = Math.max(0, stat.size - Number(match[2]));
    else start = Number(match[1]);
    if (match[1] && match[2]) end = Number(match[2]);
    if (start >= stat.size || end < start) return res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
    end = Math.min(end, stat.size - 1);
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
  } else {
    headers['Content-Length'] = stat.size;
    res.writeHead(200, headers);
  }
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(target, { start, end }).on('error', () => res.destroy()).pipe(res);
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  if (req.method === 'POST' && pathname === '/api/auth/signup') {
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    const userId = String(body.userId || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (name.length < 2 || name.length > 60) return fail(res, 400, 'Enter a name between 2 and 60 characters.');
    if (!/^[a-zA-Z0-9_-]{3,24}$/.test(userId)) return fail(res, 400, 'User ID must be 3 to 24 letters, numbers, dashes, or underscores.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return fail(res, 400, 'Enter a valid email address.');
    if (password.length < 10 || password.length > 200) return fail(res, 400, 'Password must be at least 10 characters.');
    if (statements.userByPublicId.get(userId)) return fail(res, 409, 'That user ID is already taken.', 'USER_ID_TAKEN');
    if (db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(email)) return fail(res, 409, 'An account with that email already exists.', 'EMAIL_TAKEN');
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = await scrypt(password, salt, 64);
    const role = adminAccounts.length === 0 && db.prepare('SELECT COUNT(*) AS count FROM users').get().count === 0 ? 'admin' : 'user';
    let result;
    try {
      result = db.prepare('INSERT INTO users(public_id, display_name, email, password_hash, role, created_at) VALUES(?, ?, ?, ?, ?, ?)')
        .run(userId, name, email, `${salt}:${Buffer.from(derived).toString('hex')}`, role, Date.now());
    } catch (error) {
      if (statements.userByPublicId.get(userId)) return fail(res, 409, 'That user ID is already taken.', 'USER_ID_TAKEN');
      if (db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(email)) return fail(res, 409, 'An account with that email already exists.', 'EMAIL_TAKEN');
      throw error;
    }
    const user = statements.userById.get(Number(result.lastInsertRowid));
    issueSession(res, req, user);
    return json(res, 201, { user: publicUser(user) });
  }

  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const body = await readJson(req);
    const identifier = String(body.email || '').trim();
    const password = String(body.password || '');
    const user = db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE OR login_name = ? COLLATE NOCASE').get(identifier, identifier);
    if (!user) return fail(res, 401, 'Username/email or password is incorrect.');
    const [salt, expectedHex] = user.password_hash.split(':');
    const actual = Buffer.from(await scrypt(password, salt, 64));
    const expected = Buffer.from(expectedHex, 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return fail(res, 401, 'Username/email or password is incorrect.');
    issueSession(res, req, user);
    return json(res, 200, { user: publicUser(user) });
  }

  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    const token = parseCookie(req, 'pc_session');
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(crypto.createHash('sha256').update(token).digest('hex'));
    res.setHeader('Set-Cookie', `pc_session=; ${cookieOptions(req).replace(/Max-Age=\d+/, 'Max-Age=0')}`);
    return json(res, 200, { ok: true });
  }

  const user = await currentUser(req);
  if (!user) return fail(res, 401, 'Please sign in to continue.', 'UNAUTHENTICATED');
  req.user = user;

  if (req.method === 'GET' && pathname === '/api/me') return json(res, 200, { user: publicUser(user) });

  if (req.method === 'PATCH' && pathname === '/api/me/user-id') {
    const body = await readJson(req);
    const nextId = String(body.userId || '').trim();
    if (!/^[a-zA-Z0-9_-]{3,24}$/.test(nextId)) return fail(res, 400, 'User ID must be 3–24 letters, numbers, dashes, or underscores.');
    const existing = statements.userByPublicId.get(nextId);
    if (existing && existing.id !== user.id) return fail(res, 409, 'That user ID is already taken.', 'USER_ID_TAKEN');
    db.prepare('UPDATE users SET public_id = ? WHERE id = ?').run(nextId, user.id);
    return json(res, 200, { user: publicUser(statements.userById.get(user.id)) });
  }

  if (req.method === 'GET' && pathname === '/api/dashboard') {
    const projects = projectRows(user);
    let admin = null;
    if (user.role === 'admin') {
      admin = {
        users: db.prepare(`SELECT u.id, u.public_id AS userId, u.display_name AS name, u.email, u.role, u.created_at AS createdAt,
          (SELECT COUNT(*) FROM projects p WHERE p.owner_id = u.id) AS ownedCount,
          (SELECT COUNT(*) FROM memberships m WHERE m.user_id = u.id) AS sharedCount
          FROM users u ORDER BY u.created_at`).all(),
        projects: db.prepare(`SELECT p.id, p.name, p.owner_id AS ownerId, owner.display_name AS ownerName,
          (SELECT COUNT(*) FROM memberships m WHERE m.project_id = p.id) AS memberCount
          FROM projects p JOIN users owner ON owner.id = p.owner_id ORDER BY p.updated_at DESC`).all()
      };
      admin.projects = admin.projects.map(project => ({ ...project, members: db.prepare(`SELECT u.public_id AS userId, u.display_name AS name, m.access
        FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.project_id = ? ORDER BY u.public_id`).all(project.id) }));
    }
    return json(res, 200, { projects, admin });
  }

  if (req.method === 'POST' && pathname === '/api/projects') {
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    const description = String(body.description || '').trim().slice(0, 500);
    if (name.length < 2 || name.length > 80) return fail(res, 400, 'Project name must be between 2 and 80 characters.');
    const projectId = crypto.randomUUID();
    const stageId = crypto.randomUUID();
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO projects(id, owner_id, name, description, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)').run(projectId, user.id, name, description, now, now);
      db.prepare('INSERT INTO stages(id, project_id, name, depends_on_stage_id, position, created_at) VALUES(?, ?, ?, NULL, 0, ?)').run(stageId, projectId, 'Stage 1', now);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    fs.mkdirSync(projectDirectory(projectId, stageId), { recursive: true });
    return json(res, 201, { projectId, stageId });
  }

  if (req.method === 'GET' && pathname === '/api/projects') return json(res, 200, { projects: projectRows(user) });

  if (req.method === 'GET' && pathname === '/api/projects/detail') {
    const projectId = url.searchParams.get('projectId') || '';
    const access = requireProject(req, res, projectId);
    if (!access) return;
    const stages = db.prepare(`SELECT s.id, s.name, s.depends_on_stage_id AS dependsOnStageId, s.position, s.created_at AS createdAt,
      parent.name AS dependsOnName,
      (SELECT COUNT(*) FROM files f WHERE f.stage_id = s.id) AS fileCount,
      (SELECT COALESCE(SUM(f.size),0) FROM files f WHERE f.stage_id = s.id) AS bytes
      FROM stages s LEFT JOIN stages parent ON parent.id = s.depends_on_stage_id
      WHERE s.project_id = ? ORDER BY s.position`).all(projectId);
    const members = access.access === 'owner' ? db.prepare(`SELECT u.public_id AS userId, u.display_name AS name, m.access
      FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.project_id = ? ORDER BY u.public_id`).all(projectId) : [];
    return json(res, 200, { project: { id: access.project.id, name: access.project.name, description: access.project.description, ownerId: access.project.owner_id, ownerName: db.prepare('SELECT display_name FROM users WHERE id = ?').get(access.project.owner_id).display_name, access: access.access, createdAt: access.project.created_at, updatedAt: access.project.updated_at }, stages, members, canEdit: access.access !== 'view' });
  }

  const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
  if (req.method === 'PATCH' && projectMatch) {
    const projectId = decodeURIComponent(projectMatch[1]);
    const access = requireProject(req, res, projectId, 'edit');
    if (!access) return;
    if (access.access !== 'owner') return fail(res, 403, 'Only the project owner can edit project details.');
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    const description = String(body.description || '').trim().slice(0, 500);
    if (name.length < 2 || name.length > 80) return fail(res, 400, 'Project name must be between 2 and 80 characters.');
    db.prepare('UPDATE projects SET name = ?, description = ?, updated_at = ? WHERE id = ?').run(name, description, Date.now(), projectId);
    return json(res, 200, { ok: true });
  }

  const shareMatch = /^\/api\/projects\/([^/]+)\/share$/.exec(pathname);
  if (req.method === 'POST' && shareMatch) {
    const projectId = decodeURIComponent(shareMatch[1]);
    const access = requireProject(req, res, projectId, 'edit');
    if (!access) return;
    if (access.access !== 'owner') return fail(res, 403, 'Only the project owner can manage sharing.');
    const body = await readJson(req);
    const target = statements.userByPublicId.get(String(body.userId || '').trim());
    if (!target) return fail(res, 404, 'No account has that user ID.');
    if (target.id === user.id) return fail(res, 400, 'You already own this project.');
    const membershipAccess = body.access === 'edit' ? 'edit' : 'view';
    db.prepare(`INSERT INTO memberships(project_id,user_id,access,assigned_by,created_at) VALUES(?,?,?,?,?)
      ON CONFLICT(project_id,user_id) DO UPDATE SET access=excluded.access, assigned_by=excluded.assigned_by`).run(projectId, target.id, membershipAccess, user.id, Date.now());
    return json(res, 200, { ok: true });
  }

  const unshareMatch = /^\/api\/projects\/([^/]+)\/share\/([^/]+)$/.exec(pathname);
  if (req.method === 'DELETE' && unshareMatch) {
    const projectId = decodeURIComponent(unshareMatch[1]);
    const access = requireProject(req, res, projectId, 'edit');
    if (!access) return;
    if (access.access !== 'owner') return fail(res, 403, 'Only the project owner can manage sharing.');
    const target = statements.userByPublicId.get(decodeURIComponent(unshareMatch[2]));
    if (target) db.prepare('DELETE FROM memberships WHERE project_id = ? AND user_id = ?').run(projectId, target.id);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/admin/assignments') {
    if (user.role !== 'admin') return fail(res, 403, 'Administrator access is required.');
    const body = await readJson(req);
    const target = statements.userByPublicId.get(String(body.userId || '').trim());
    const project = statements.projectById.get(String(body.projectId || ''));
    if (!target || !project) return fail(res, 404, 'Choose an existing user and project.');
    if (target.id === project.owner_id) return fail(res, 400, 'The owner already has access to this project.');
    const membershipAccess = body.access === 'edit' ? 'edit' : 'view';
    db.prepare(`INSERT INTO memberships(project_id,user_id,access,assigned_by,created_at) VALUES(?,?,?,?,?)
      ON CONFLICT(project_id,user_id) DO UPDATE SET access=excluded.access, assigned_by=excluded.assigned_by`).run(project.id, target.id, membershipAccess, user.id, Date.now());
    return json(res, 200, { ok: true });
  }

  if (req.method === 'DELETE' && pathname === '/api/admin/assignments') {
    if (user.role !== 'admin') return fail(res, 403, 'Administrator access is required.');
    const body = await readJson(req);
    const target = statements.userByPublicId.get(String(body.userId || '').trim());
    const project = statements.projectById.get(String(body.projectId || ''));
    if (target && project && target.id !== project.owner_id) db.prepare('DELETE FROM memberships WHERE project_id = ? AND user_id = ?').run(project.id, target.id);
    return json(res, 200, { ok: true });
  }

  const stageMatch = /^\/api\/projects\/([^/]+)\/stages$/.exec(pathname);
  if (req.method === 'POST' && stageMatch) {
    const projectId = decodeURIComponent(stageMatch[1]);
    const access = requireProject(req, res, projectId, 'edit');
    if (!access) return;
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    if (name.length < 2 || name.length > 60) return fail(res, 400, 'Stage name must be between 2 and 60 characters.');
    let parent = null;
    if (body.dependsOnStageId) {
      parent = statements.stageById.get(String(body.dependsOnStageId), projectId);
      if (!parent) return fail(res, 400, 'Choose an earlier stage in this project.');
    }
    const id = crypto.randomUUID();
    const position = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM stages WHERE project_id = ?').get(projectId).position;
    db.prepare('INSERT INTO stages(id,project_id,name,depends_on_stage_id,position,created_at) VALUES(?,?,?,?,?,?)').run(id, projectId, name, parent?.id || null, position, Date.now());
    fs.mkdirSync(projectDirectory(projectId, id), { recursive: true });
    return json(res, 201, { id, name, dependsOnStageId: parent?.id || null, dependsOnName: parent?.name || null, position, fileCount: 0, bytes: 0 });
  }

  const stageOrderMatch = /^\/api\/projects\/([^/]+)\/stages\/order$/.exec(pathname);
  if (req.method === 'PATCH' && stageOrderMatch) {
    const projectId = decodeURIComponent(stageOrderMatch[1]);
    if (!requireProject(req, res, projectId, 'edit')) return;
    const body = await readJson(req);
    const stageIds = body.stageIds;
    const currentIds = db.prepare('SELECT id FROM stages WHERE project_id = ? ORDER BY position').all(projectId).map(stage => stage.id);
    if (!Array.isArray(stageIds) || stageIds.length !== currentIds.length || new Set(stageIds).size !== currentIds.length || stageIds.some(id => typeof id !== 'string' || !currentIds.includes(id))) {
      return fail(res, 400, 'Provide every stage in this project exactly once.');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const setPosition = db.prepare('UPDATE stages SET position = ? WHERE id = ? AND project_id = ?');
      stageIds.forEach((id, position) => setPosition.run(position, id, projectId));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return json(res, 200, { ok: true, stageIds });
  }

  if (req.method === 'GET' && pathname === '/api/files') {
    const projectId = url.searchParams.get('projectId') || '';
    const stageId = url.searchParams.get('stageId') || '';
    const folder = url.searchParams.get('path') ? normalizeRelativePath(url.searchParams.get('path')) : '';
    const access = requireProject(req, res, projectId);
    if (!access) return;
    if (!stageForRequest(res, projectId, stageId)) return;
    return json(res, 200, { path: folder, items: listFolder(projectId, stageId, folder) });
  }

  if (req.method === 'DELETE' && pathname === '/api/files') {
    const body = await readJson(req);
    const projectId = String(body.projectId || '');
    const stageId = String(body.stageId || '');
    const relativePath = normalizeRelativePath(body.path || '');
    const access = requireProject(req, res, projectId, 'edit');
    if (!access) return;
    if (!stageForRequest(res, projectId, stageId)) return;
    const rows = body.folder === true
      ? db.prepare(`SELECT relative_path FROM files WHERE project_id = ? AND stage_id = ? AND substr(relative_path, 1, length(?)) = ?`).all(projectId, stageId, `${relativePath}/`, `${relativePath}/`)
      : db.prepare('SELECT relative_path FROM files WHERE project_id = ? AND stage_id = ? AND relative_path = ?').all(projectId, stageId, relativePath);
    if (!rows.length) return fail(res, 404, body.folder === true ? 'Folder not found.' : 'File not found.');
    const remove = db.prepare('DELETE FROM files WHERE project_id = ? AND stage_id = ? AND relative_path = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        remove.run(projectId, stageId, row.relative_path);
        fs.rmSync(storagePath(projectId, stageId, row.relative_path), { force: true });
      }
      db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(Date.now(), projectId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return json(res, 200, { removed: rows.length });
  }

  if (req.method === 'POST' && pathname === '/api/uploads/init') {
    const body = await readJson(req);
    const projectId = String(body.projectId || '');
    const stageId = String(body.stageId || '');
    const relativePath = normalizeRelativePath(body.path);
    const size = Number(body.size);
    const sourceModifiedAt = Math.max(0, Number(body.lastModified) || 0);
    if (!Number.isSafeInteger(size) || size < 0 || size > maxFileSize) return fail(res, 413, `Maximum file size is ${formatByteLimit(maxFileSize)}.`);
    const access = requireProject(req, res, projectId, 'edit');
    if (!access) return;
    if (!stageForRequest(res, projectId, stageId)) return;
    const existing = statements.fileByPath.get(stageId, relativePath);
    const forceNew = body.forceNew === true;
    if (existing && existing.size === size && existing.source_modified_at === sourceModifiedAt && !forceNew) {
      const completed = db.prepare(`SELECT * FROM uploads WHERE project_id = ? AND stage_id = ? AND relative_path = ? AND size = ? AND source_modified_at = ? AND completed = 1 ORDER BY updated_at DESC LIMIT 1`).get(projectId, stageId, relativePath, size, sourceModifiedAt);
      if (completed) return json(res, 200, { alreadyUploaded: true, uploadId: completed.id, chunkSize: completed.chunk_size, chunkCount: completed.chunk_count, receivedChunks: uploadChunkRecords(completed.id) });
    }
    db.exec('BEGIN IMMEDIATE');
    let partPath = '';
    let upload;
    try {
      const resumable = forceNew ? null : db.prepare(`SELECT * FROM uploads WHERE project_id = ? AND stage_id = ? AND relative_path = ? AND size = ? AND source_modified_at = ? AND completed = 0 ORDER BY updated_at DESC LIMIT 1`).get(projectId, stageId, relativePath, size, sourceModifiedAt);
      if (resumable && fs.existsSync(path.join(uploadDir, `${resumable.id}.part`))) {
        db.exec('COMMIT');
        return json(res, 200, { uploadId: resumable.id, chunkSize: resumable.chunk_size, chunkCount: resumable.chunk_count, receivedChunks: uploadChunkRecords(resumable.id), resumed: true });
      }
      const usedBytes = db.prepare('SELECT COALESCE(SUM(size),0) AS total FROM files WHERE project_id = ?').get(projectId).total;
      const replacedSize = existing?.size || 0;
      const pendingBytes = db.prepare('SELECT COALESCE(SUM(size),0) AS total FROM uploads WHERE project_id = ? AND completed = 0').get(projectId).total;
      if (usedBytes - replacedSize + pendingBytes + size > projectQuota) {
        db.exec('ROLLBACK');
        return fail(res, 413, `This project is over its ${formatByteLimit(projectQuota)} storage limit.`, 'PROJECT_QUOTA');
      }
      const id = crypto.randomUUID();
      const now = Date.now();
      const count = Math.ceil(size / chunkSize);
      partPath = path.join(uploadDir, `${id}.part`);
      const descriptor = fs.openSync(partPath, 'wx');
      fs.closeSync(descriptor);
      db.prepare(`INSERT INTO uploads(id,project_id,stage_id,user_id,relative_path,size,source_modified_at,chunk_size,chunk_count,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, projectId, stageId, user.id, relativePath, size, sourceModifiedAt, chunkSize, count, now, now);
      upload = { id, count };
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      if (partPath) fs.rmSync(partPath, { force: true });
      throw error;
    }
    return json(res, 201, { uploadId: upload.id, chunkSize, chunkCount: upload.count, receivedChunks: [], resumed: false });
  }

  const uploadStatusMatch = /^\/api\/uploads\/([^/]+)$/.exec(pathname);
  if (req.method === 'GET' && uploadStatusMatch) {
    const upload = statements.uploadById.get(decodeURIComponent(uploadStatusMatch[1]));
    if (!upload) return fail(res, 404, 'Upload session not found.');
    const access = requireProject(req, res, upload.project_id, 'edit');
    if (!access) return;
    if (upload.user_id !== user.id && access.access !== 'owner') return fail(res, 403, 'Only the uploader or project owner can view this upload.');
    return json(res, 200, { completed: Boolean(upload.completed), chunkCount: upload.chunk_count, receivedChunks: uploadChunkRecords(upload.id) });
  }

  const chunkMatch = /^\/api\/uploads\/([^/]+)\/(\d+)$/.exec(pathname);
  if (req.method === 'PUT' && chunkMatch) {
    const upload = statements.uploadById.get(decodeURIComponent(chunkMatch[1]));
    if (!upload) return fail(res, 404, 'Upload session not found.');
    const access = requireProject(req, res, upload.project_id, 'edit');
    if (!access) return;
    if (upload.user_id !== user.id && access.access !== 'owner') return fail(res, 403, 'Only the uploader or project owner can resume this upload.');
    const chunkIndex = Number(chunkMatch[2]);
    if (upload.completed || chunkIndex < 0 || chunkIndex >= upload.chunk_count) return fail(res, 409, 'This upload chunk is not expected.');
    if (activeChunkWrites.has(`${upload.id}:complete`)) { req.resume(); return fail(res, 409, 'This upload is being finalized.'); }
    const lockKey = `${upload.id}:${chunkIndex}`;
    if (activeChunkWrites.has(lockKey)) { req.resume(); return fail(res, 409, 'This chunk is already being received.'); }
    activeChunkWrites.add(lockKey);
    const expectedSize = Math.min(upload.chunk_size, upload.size - chunkIndex * upload.chunk_size);
    const declaredSize = Number(req.headers['content-length']);
    if (Number.isFinite(declaredSize) && declaredSize !== expectedSize) {
      activeChunkWrites.delete(lockKey);
      req.resume();
      return fail(res, 400, 'Chunk size does not match the upload session.');
    }
    const expectedDigest = String(req.headers['x-chunk-sha256'] || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedDigest)) {
      activeChunkWrites.delete(lockKey);
      req.resume();
      return fail(res, 400, 'A SHA-256 chunk checksum is required.');
    }
    const existingChunk = db.prepare('SELECT sha256 FROM upload_chunks WHERE upload_id = ? AND chunk_index = ?').get(upload.id, chunkIndex);
    if (existingChunk?.sha256 === expectedDigest) {
      activeChunkWrites.delete(lockKey);
      req.resume();
      return json(res, 200, { received: true, alreadyReceived: true });
    }
    const tempPath = path.join(uploadDir, `${upload.id}-${chunkIndex}.chunk.part`);
    const uploadPath = path.join(uploadDir, `${upload.id}.part`);
    let tempHandle;
    let uploadHandle;
    try {
      tempHandle = await fsp.open(tempPath, 'w');
      const hash = crypto.createHash('sha256');
      let received = 0;
      for await (const bytes of req) {
        received += bytes.length;
        if (received > expectedSize) throw Object.assign(new Error('Chunk is larger than expected.'), { status: 413 });
        hash.update(bytes);
        let written = 0;
        while (written < bytes.length) {
          const result = await tempHandle.write(bytes, written, bytes.length - written, received - bytes.length + written);
          written += result.bytesWritten;
        }
      }
      if (received !== expectedSize) throw Object.assign(new Error('Chunk ended before all bytes arrived.'), { status: 400 });
      await tempHandle.sync();
      const actualDigest = hash.digest('hex');
      if (actualDigest !== expectedDigest) throw Object.assign(new Error('Chunk checksum did not match. Retry this chunk.'), { status: 400 });
      await tempHandle.close();
      tempHandle = null;

      uploadHandle = await fsp.open(uploadPath, 'r+');
      let copied = 0;
      for await (const bytes of fs.createReadStream(tempPath)) {
        let written = 0;
        while (written < bytes.length) {
          const result = await uploadHandle.write(bytes, written, bytes.length - written, chunkIndex * upload.chunk_size + copied + written);
          written += result.bytesWritten;
        }
        copied += bytes.length;
      }
      await uploadHandle.sync();
      await uploadHandle.close();
      uploadHandle = null;
      db.prepare(`INSERT INTO upload_chunks(upload_id,chunk_index,size,sha256) VALUES(?,?,?,?)
        ON CONFLICT(upload_id,chunk_index) DO UPDATE SET size=excluded.size,sha256=excluded.sha256`).run(upload.id, chunkIndex, received, actualDigest);
      db.prepare('UPDATE uploads SET updated_at = ? WHERE id = ?').run(Date.now(), upload.id);
      return json(res, 200, { received: true });
    } catch (error) {
      if (!res.destroyed && !res.headersSent) fail(res, error.status || 500, error.message || 'Could not save this chunk.');
      else if (!res.destroyed) res.destroy();
      return;
    } finally {
      if (tempHandle) await tempHandle.close().catch(() => {});
      if (uploadHandle) await uploadHandle.close().catch(() => {});
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      activeChunkWrites.delete(lockKey);
    }
  }

  const completeMatch = /^\/api\/uploads\/([^/]+)\/complete$/.exec(pathname);
  if (req.method === 'POST' && completeMatch) {
    const upload = statements.uploadById.get(decodeURIComponent(completeMatch[1]));
    if (!upload) return fail(res, 404, 'Upload session not found.');
    const access = requireProject(req, res, upload.project_id, 'edit');
    if (!access) return;
    if (upload.completed) return json(res, 200, { completed: true });
    const completionLock = `${upload.id}:complete`;
    if (uploadIsWriting(upload.id) || activeChunkWrites.has(completionLock)) return fail(res, 409, 'A chunk is still being received.');
    activeChunkWrites.add(completionLock);
    try {
      const count = db.prepare('SELECT COUNT(*) AS count FROM upload_chunks WHERE upload_id = ?').get(upload.id).count;
      if (count !== upload.chunk_count) return fail(res, 409, 'Some chunks are still missing.', 'CHUNKS_MISSING');
      const part = path.join(uploadDir, `${upload.id}.part`);
      const stat = await fsp.stat(part).catch(() => null);
      if (!stat || stat.size < upload.size) return fail(res, 409, 'The saved upload is incomplete.', 'UPLOAD_INCOMPLETE');
      const target = storagePath(upload.project_id, upload.stage_id, upload.relative_path);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.rename(part, target);
      const extension = path.extname(upload.relative_path).toLowerCase();
      const mime = mimeTypes[extension] || 'application/octet-stream';
      const now = Date.now();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`INSERT INTO files(project_id,stage_id,relative_path,size,mime_type,source_modified_at,updated_at) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(stage_id,relative_path) DO UPDATE SET project_id=excluded.project_id,size=excluded.size,mime_type=excluded.mime_type,source_modified_at=excluded.source_modified_at,updated_at=excluded.updated_at`)
          .run(upload.project_id, upload.stage_id, upload.relative_path, upload.size, mime, upload.source_modified_at, now);
        db.prepare('UPDATE uploads SET completed = 1, updated_at = ? WHERE id = ?').run(now, upload.id);
        db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, upload.project_id);
        const olderUploads = db.prepare('SELECT id, completed FROM uploads WHERE stage_id = ? AND relative_path = ? AND id != ?').all(upload.stage_id, upload.relative_path, upload.id);
        for (const older of olderUploads) {
          if (older.completed || !uploadIsWriting(older.id)) {
            db.prepare('DELETE FROM uploads WHERE id = ?').run(older.id);
            if (!older.completed) fs.rmSync(path.join(uploadDir, `${older.id}.part`), { force: true });
          }
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return json(res, 200, { completed: true, path: upload.relative_path, size: upload.size });
    } finally {
      activeChunkWrites.delete(completionLock);
    }
  }

  if (req.method === 'GET' && pathname === '/api/file') {
    const projectId = url.searchParams.get('projectId') || '';
    const stageId = url.searchParams.get('stageId') || '';
    const relativePath = normalizeRelativePath(url.searchParams.get('path') || '');
    const access = requireProject(req, res, projectId);
    if (!access) return;
    if (!stageForRequest(res, projectId, stageId)) return;
    const file = statements.fileByPath.get(stageId, relativePath);
    if (!file) return fail(res, 404, 'File not found.');
    return streamFile(req, res, projectId, stageId, file, url.searchParams.get('download') === '1');
  }

  if (req.method === 'HEAD' && pathname === '/api/file') {
    const projectId = url.searchParams.get('projectId') || '';
    const stageId = url.searchParams.get('stageId') || '';
    const relativePath = normalizeRelativePath(url.searchParams.get('path') || '');
    const access = requireProject(req, res, projectId);
    if (!access) return;
    if (!stageForRequest(res, projectId, stageId)) return;
    const file = statements.fileByPath.get(stageId, relativePath);
    if (!file) return fail(res, 404, 'File not found.');
    return streamFile(req, res, projectId, stageId, file, false);
  }

  if (req.method === 'GET' && pathname === '/api/archive') {
    const projectId = url.searchParams.get('projectId') || '';
    const stageId = url.searchParams.get('stageId') || '';
    const access = requireProject(req, res, projectId);
    if (!access) return;
    const projectName = access.project.name.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'project';
    let files;
    let archiveName = `${projectName}.zip`;
    if (stageId) {
      const stage = stageForRequest(res, projectId, stageId);
      if (!stage) return;
      const stageName = stage.name.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'stage';
      files = db.prepare('SELECT project_id,stage_id,relative_path FROM files WHERE project_id = ? AND stage_id = ? ORDER BY relative_path').all(projectId, stageId);
      archiveName = `${projectName}-${stageName}.zip`;
    } else {
      const stages = db.prepare('SELECT id,name,position FROM stages WHERE project_id = ? ORDER BY position').all(projectId);
      const stageLabels = new Map(stages.map(stage => [stage.id, `${String(stage.position + 1).padStart(2, '0')}-${stage.name.normalize('NFKC').replace(/[\\/:\u0000-\u001f\u007f]/g, '-').replace(/\.\.+/g, '-').trim().replace(/^[. ]+|[. ]+$/g, '') || 'stage'}`]));
      files = db.prepare('SELECT project_id,stage_id,relative_path FROM files WHERE project_id = ? ORDER BY stage_id,relative_path').all(projectId)
        .map(file => ({ ...file, archivePath: `${stageLabels.get(file.stage_id) || 'stage'}/${file.relative_path}` }));
    }
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${archiveName}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    try { await writeArchive(res, files, projectName, ''); }
    catch (error) { if (!res.destroyed) res.destroy(error); }
    return;
  }

  return fail(res, 404, 'API route not found.');
}

async function serveStatic(req, res, url) {
  const requested = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const file = path.resolve(publicDir, `.${requested}`);
  if (!file.startsWith(`${publicDir}${path.sep}`) && file !== path.join(publicDir, 'index.html')) return fail(res, 404, 'Page not found.');
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) return fail(res, 404, 'Page not found.');
    const mime = mimeTypes[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime, 'Content-Length': stat.size, 'Cache-Control': file.endsWith('.html') ? 'no-cache' : 'public, max-age=3600' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  } catch { fail(res, 404, 'Page not found.'); }
}

const server = http.createServer({ requestTimeout: 0, headersTimeout: 60_000, keepAliveTimeout: 5_000 }, async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else if (req.method === 'GET' || req.method === 'HEAD') await serveStatic(req, res, url);
    else fail(res, 405, 'Method not allowed.');
  } catch (error) {
    console.error(error);
    if (!res.headersSent) fail(res, error.status || 500, error.status ? error.message : 'The server could not complete that request.');
    else if (!res.destroyed) res.destroy(error);
  }
});

async function provisionAdmins() {
  const findByLogin = db.prepare('SELECT * FROM users WHERE login_name = ? COLLATE NOCASE');
  const findByPublicId = db.prepare('SELECT * FROM users WHERE public_id = ? COLLATE NOCASE');
  const findByEmail = db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE');
  const insert = db.prepare('INSERT INTO users(public_id, login_name, display_name, email, password_hash, role, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)');
  const update = db.prepare('UPDATE users SET login_name = ?, email = ?, password_hash = ?, role = ? WHERE id = ?');
  for (const admin of adminAccounts) {
    const matches = [findByLogin.get(admin.username), findByPublicId.get(admin.username), findByEmail.get(admin.email)].filter(Boolean);
    const uniqueMatches = [...new Map(matches.map(user => [user.id, user])).values()];
    if (uniqueMatches.length > 1) throw new Error(`Configured administrator ${admin.username} matches more than one existing account; resolve the account conflict before starting.`);
    const existing = uniqueMatches[0];
    const usernameCollision = findByPublicId.get(admin.username);
    const loginCollision = findByLogin.get(admin.username);
    const emailCollision = findByEmail.get(admin.email);
    if ((usernameCollision && usernameCollision.id !== existing?.id) || (loginCollision && loginCollision.id !== existing?.id) || (emailCollision && emailCollision.id !== existing?.id)) {
      throw new Error(`Configured administrator ${admin.username} conflicts with an existing account; use a distinct username/email or match the intended account.`);
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = await scrypt(admin.password, salt, 64);
    const passwordHash = `${salt}:${Buffer.from(derived).toString('hex')}`;
    if (existing) update.run(admin.username, admin.email, passwordHash, 'admin', existing.id);
    else insert.run(admin.username, admin.username, admin.username, admin.email, passwordHash, 'admin', Date.now());
  }
}

async function startServer() {
  await provisionAdmins();
  server.listen(port, () => console.log(`Project Container is ready at http://localhost:${port}`));
}
startServer().catch(error => {
  console.error(`Project Container could not start: ${error.message}`);
  db.close();
  process.exitCode = 1;
});

function shutdown() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
