import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, dirname } from 'node:path';
import { PROTOCOL, PRODUCT, publishRoom } from './lib/discovery.mjs';

const root = dirname(fileURLToPath(import.meta.url));
export async function startChatServer(options = {}) {
const devVersion = process.env.NODE_ENV === 'development' ? randomUUID() : null;
const dir = options.dataDir || process.env.DATA_DIR || join(root, 'data');
mkdirSync(dir, { recursive: true });
const roomFile = join(dir, 'room.json');
let roomId;
try { roomId = JSON.parse(readFileSync(roomFile, 'utf8')).roomId; } catch {}
if (!/^[a-f0-9-]{36}$/.test(String(roomId || ''))) {
  roomId = randomUUID();
  writeFileSync(roomFile, JSON.stringify({ roomId }), { mode: 0o600 });
}
const instanceId = randomUUID();
const hostName = hostname();
const roomName = `同频 · ${hostName}`;
let version = '';
try { version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version || ''; } catch {}
const fileDir = join(dir, 'files');
mkdirSync(fileDir, { recursive: true });
const saveDir = options.saveDir || process.env.SAVE_DIR
  || (options.dataDir || process.env.DATA_DIR ? fileDir : join(homedir(), 'Pictures', '手机传图'));
mkdirSync(saveDir, { recursive: true });
const appOwnsFiles = saveDir === fileDir;
const keepFiles = options.keepFiles ?? (process.env.KEEP_FILES === undefined ? !appOwnsFiles : process.env.KEEP_FILES !== '0');
const maxFileBytes = 800 * 1024 * 1024;
const db = new DatabaseSync(join(dir, 'chat.sqlite'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, userId TEXT NOT NULL, text TEXT NOT NULL, createdAt INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_time ON messages(createdAt);`);
const columns = new Set(db.prepare('PRAGMA table_info(messages)').all().map(row => row.name));
if (!columns.has('fileId')) db.exec('ALTER TABLE messages ADD COLUMN fileId TEXT');
if (!columns.has('fileName')) db.exec('ALTER TABLE messages ADD COLUMN fileName TEXT');
if (!columns.has('fileSize')) db.exec('ALTER TABLE messages ADD COLUMN fileSize INTEGER');
if (!columns.has('filePath')) db.exec('ALTER TABLE messages ADD COLUMN filePath TEXT');
if (!columns.has('folderId')) db.exec("ALTER TABLE messages ADD COLUMN folderId TEXT DEFAULT 'default'");
if (!columns.has('starred')) db.exec('ALTER TABLE messages ADD COLUMN starred INTEGER NOT NULL DEFAULT 0');
if (!columns.has('tags')) db.exec("ALTER TABLE messages ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
db.exec(`CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  isDefault INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_file ON messages(fileId);`);
db.prepare("INSERT OR IGNORE INTO folders (id, name, isDefault, createdAt) VALUES ('default', '默认文件夹', 1, ?)").run(Date.now());
const retentionDays = Math.max(1, Number(options.retentionDays ?? process.env.RETENTION_DAYS ?? 60) || 60);
const retention = retentionDays * 86400_000;
const parsedMinFreeGb = options.minFreeDiskBytes !== undefined
  ? Number(options.minFreeDiskBytes) / (1024 ** 3)
  : Number(process.env.MIN_FREE_DISK_GB ?? 80);
const minFreeDiskBytes = Number.isFinite(parsedMinFreeGb) && parsedMinFreeGb > 0
  ? Math.round(parsedMinFreeGb * (1024 ** 3))
  : 0;
const diskCleanupBatchSize = Math.max(1, Math.min(200, Number(options.diskCleanupBatchSize ?? process.env.DISK_CLEANUP_BATCH_SIZE ?? 10) || 10));
const getDiskStats = options.getDiskStats || (() => {
  try {
    const stat = statfsSync(saveDir);
    const bsize = Number(stat.bsize);
    return {
      freeBytes: Number(stat.bavail) * bsize,
      totalBytes: Number(stat.blocks) * bsize
    };
  } catch (error) {
    console.error('获取磁盘空间失败', error);
    return { freeBytes: null, totalBytes: null };
  }
});
function getFreeDiskBytes() {
  if (typeof options.getFreeDiskBytes === 'function') return options.getFreeDiskBytes();
  return getDiskStats().freeBytes;
}
function getStorageInfo() {
  const stats = getDiskStats();
  const freeBytes = typeof options.getFreeDiskBytes === 'function' ? options.getFreeDiskBytes() : stats.freeBytes;
  return {
    freeBytes: Number.isFinite(freeBytes) ? freeBytes : null,
    totalBytes: Number.isFinite(stats.totalBytes) ? stats.totalBytes : null,
    minFreeDiskBytes,
    retentionDays,
    diskCleanupBatchSize
  };
}
function formatGiB(bytes) {
  return (bytes / (1024 ** 3)).toFixed(1) + ' GB';
}
function removeEmptyDateDir(filePath) {
  if (!filePath || (!filePath.includes('/') && !filePath.includes('\\'))) return;
  const folder = dirname(join(saveDir, filePath));
  if (folder === saveDir) return;
  try { rmdirSync(folder); } catch {}
}
const streams = new Map();
const emit = (res, type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
function broadcast(type, data) { for (const res of streams.keys()) emit(res, type, data); }
function deleteStoredFile(row) {
  if (!row?.fileId) return;
  const target = row.filePath ? join(saveDir, row.filePath) : join(fileDir, row.fileId);
  try { unlinkSync(target); } catch (error) { if (error.code !== 'ENOENT') console.error('文件清理失败', error); }
  removeEmptyDateDir(row.filePath);
}
function enforceDiskSpace(extraNeededBytes = 0) {
  if (keepFiles || minFreeDiskBytes <= 0) return { deletedCount: 0, freedBytes: 0 };
  const targetFree = minFreeDiskBytes + Math.max(0, Number(extraNeededBytes) || 0);
  let freeBytes = getFreeDiskBytes();
  if (!Number.isFinite(freeBytes) || freeBytes >= targetFree) return { deletedCount: 0, freedBytes: 0 };

  let deletedCount = 0;
  let freedBytes = 0;
  const selBatch = db.prepare('SELECT id, fileId, filePath, fileSize FROM messages WHERE fileId IS NOT NULL ORDER BY createdAt ASC, id ASC LIMIT ?');
  const delRow = db.prepare('DELETE FROM messages WHERE id=?');

  for (let round = 0; round < 200; round++) {
    const batch = selBatch.all(diskCleanupBatchSize);
    if (!batch.length) break;
    for (const row of batch) {
      deleteStoredFile(row);
      delRow.run(row.id);
      deletedCount++;
      freedBytes += Number(row.fileSize || 0);
      broadcast('file_deleted', { id: row.id, fileId: row.fileId });
    }
    freeBytes = getFreeDiskBytes();
    if (!Number.isFinite(freeBytes) || freeBytes >= targetFree) break;
  }

  if (deletedCount > 0) {
    console.log(`磁盘剩余空间低于 ${formatGiB(minFreeDiskBytes)}（当前剩余 ${Number.isFinite(freeBytes) ? formatGiB(freeBytes) : '未知'}），已自动删除最早的 ${deletedCount} 个文件（释放 ${(freedBytes / (1024 ** 2)).toFixed(1)} MB）`);
    broadcast('folders_changed', { folders: listFolders() });
    broadcast('files_changed', {});
  }
  return { deletedCount, freedBytes };
}
const clean = () => {
  const cutoff = Date.now() - retention;
  const expiredFiles = db.prepare('SELECT id, fileId, filePath FROM messages WHERE createdAt < ? AND fileId IS NOT NULL').all(cutoff);
  if (!keepFiles) {
    for (const row of expiredFiles) deleteStoredFile(row);
  }
  const removed = db.prepare('DELETE FROM messages WHERE createdAt < ?').run(cutoff);
  if (expiredFiles.length > 0) {
    console.log(`已自动清理超过 ${retentionDays} 天的 ${expiredFiles.length} 个过期文件`);
    for (const row of expiredFiles) broadcast('file_deleted', { id: row.id, fileId: row.fileId });
    broadcast('folders_changed', { folders: listFolders() });
  } else if (Number(removed.changes || 0) > 0) {
    broadcast('files_changed', {});
  }
  return enforceDiskSpace();
};
clean();
for (const name of readdirSync(fileDir)) {
  if (name.endsWith('.uploading') || (/^[a-f0-9-]{36}$/.test(name) && !db.prepare('SELECT 1 FROM messages WHERE fileId=?').get(name))) {
    try { unlinkSync(join(fileDir, name)); } catch (error) { console.error('残留文件清理失败', error); }
  }
}
for (const entry of readdirSync(saveDir, { withFileTypes: true })) {
  const folder = join(saveDir, entry.name);
  if (!entry.isDirectory()) {
    if (entry.name.endsWith('.uploading')) { try { unlinkSync(folder); } catch (error) { console.error('残留文件清理失败', error); } }
    continue;
  }
  for (const name of readdirSync(folder)) {
    if (name.endsWith('.uploading')) { try { unlinkSync(join(folder, name)); } catch (error) { console.error('残留文件清理失败', error); } }
  }
}
const cleanup = setInterval(clean, 60_000);
const shades = ['blue', 'green', 'amber', 'rose', 'violet', 'teal'];
const colors = ['蓝色', '青色', '金色', '粉色', '紫色', '碧色'];
const animals = ['水獭', '狐狸', '海豚', '小鹿', '企鹅', '松鼠', '白鲸', '熊猫', '山雀', '海豹'];
const query = `SELECT m.id,m.userId,m.text,m.createdAt,m.fileId,m.fileName,m.fileSize,COALESCE(m.folderId,'default') AS folderId,COALESCE(m.starred,0) AS starred,COALESCE(m.tags,'[]') AS tags,u.name,u.color FROM messages m JOIN users u ON u.id=m.userId`;
function parseTags(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string') : [];
  } catch { return []; }
}
function normalizeTags(input) {
  if (!Array.isArray(input)) return null;
  const seen = new Set();
  const out = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const tag = item.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 24);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 10) break;
  }
  return out;
}
function cleanFolderName(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.replace(/[\\/\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!value || value.length > 60) return null;
  return value;
}
function hydrateMessage(row) {
  if (!row) return row;
  return {
    ...row,
    folderId: row.fileId ? (row.folderId || 'default') : null,
    starred: Boolean(row.starred),
    tags: parseTags(row.tags)
  };
}
function listFolders() {
  const cutoff = Date.now() - retention;
  const folders = db.prepare('SELECT id, name, isDefault, createdAt FROM folders ORDER BY isDefault DESC, createdAt ASC').all();
  const stats = db.prepare(`SELECT COALESCE(folderId,'default') AS folderId, COUNT(*) AS fileCount, COALESCE(SUM(fileSize),0) AS totalSize FROM messages WHERE fileId IS NOT NULL AND createdAt>=? GROUP BY COALESCE(folderId,'default')`).all(cutoff);
  const byId = new Map(stats.map(s => [s.folderId, s]));
  return folders.map(f => ({
    id: f.id,
    name: f.name,
    isDefault: Boolean(f.isDefault),
    createdAt: f.createdAt,
    fileCount: Number(byId.get(f.id)?.fileCount || 0),
    totalSize: Number(byId.get(f.id)?.totalSize || 0)
  }));
}
function listFiles() {
  const cutoff = Date.now() - retention;
  return db.prepare(query + ' WHERE m.fileId IS NOT NULL AND m.createdAt>=? ORDER BY m.createdAt DESC, m.id DESC').all(cutoff).map(hydrateMessage);
}
function resolveFolderId(raw) {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id || id === 'default') return 'default';
  return db.prepare('SELECT id FROM folders WHERE id=?').get(id) ? id : 'default';
}
function deletePhysicalFile(row) {
  deleteStoredFile(row);
}
function clientIp(req) {
  const raw = String(req.socket?.remoteAddress || '').trim();
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}
function onlineMembers() {
  const byId = new Map();
  for (const entry of streams.values()) {
    const existing = byId.get(entry.id);
    if (!existing) {
      byId.set(entry.id, { id: entry.id, name: entry.name, color: entry.color, ip: entry.ip, tabs: 1, connectedAt: entry.connectedAt });
    } else {
      existing.tabs++;
      if (entry.connectedAt < existing.connectedAt) existing.connectedAt = entry.connectedAt;
      if (!existing.ip && entry.ip) existing.ip = entry.ip;
    }
  }
  return [...byId.values()].sort((a, b) => a.connectedAt - b.connectedAt);
}
function presence() {
  const members = onlineMembers();
  broadcast('presence', { count: members.length, members });
}
function identity(req, res) {
  const id = /(?:^|;\s*)lan_identity=([a-f0-9-]{36})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  let user = id && db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!user) {
    const index = Math.floor(Math.random() * shades.length);
    user = { id: randomUUID(), name: colors[index] + animals[Math.floor(Math.random() * animals.length)] + ' ' + Math.floor(1000 + Math.random() * 9000), color: shades[index] };
    db.prepare('INSERT INTO users VALUES (?,?,?)').run(user.id, user.name, user.color);
    res.setHeader('Set-Cookie', `lan_identity=${user.id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
  }
  return user;
}
function json(res, status, value) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); }
function sameOrigin(req) {
  if (!req.headers.origin) return true;
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}
function fileName(raw) {
  try {
    const value = decodeURIComponent(raw || '').replace(/[\\/\x00-\x1f\x7f]/g, '_').trim();
    if (value && Buffer.byteLength(value) <= 255) return value;
  } catch {}
  return null;
}
const inlineMediaTypes = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'],
  ['.ico', 'image/x-icon'],
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.ogv', 'video/ogg']
]);
function inlineMediaType(name) {
  const value = String(name || '');
  const dot = value.lastIndexOf('.');
  return dot > 0 ? inlineMediaTypes.get(value.slice(dot).toLowerCase()) || null : null;
}
function parseRange(header, size) {
  if (!header || size <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return 'invalid';
  let start, end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return 'invalid';
  }
  return { start, end };
}
function dateFolder(ts) {
  const date = new Date(ts), pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function storageName(name) {
  let value = String(name || '').replace(/[\\/\x00-\x1f\x7f:]/g, '_').replace(/^\.+/, '').trim();
  if (!value || value === '.' || value === '..') value = '文件';
  return value;
}
function uniqueName(folder, name) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let n = 1; existsSync(join(folder, candidate)) && n < 1000; n++) candidate = `${stem}-${n}${ext}`;
  return candidate;
}
function fileMessage(id) { return hydrateMessage(db.prepare(query + ' WHERE m.id=?').get(id)); }
function fileMessageByFileId(fileId) { return hydrateMessage(db.prepare(query + ' WHERE m.fileId=? AND m.createdAt>=?').get(fileId, Date.now() - retention)); }
async function body(req) {
  let chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 24_000) throw new Error('消息太长'); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString());
}
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/files.js', ['files.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']]
]);
const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'");
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/health' && req.method === 'GET') {
      return json(res, 200, {
        product: PRODUCT,
        protocol: PROTOCOL,
        roomId,
        instanceId,
        name: roomName,
        host: hostName,
        port: server.address()?.port,
        version,
        storage: getStorageInfo()
      });
    }
    if (req.method === 'GET' && assets.has(url.pathname)) {
      const [name, type] = assets.get(url.pathname);
      res.writeHead(200, { 'Content-Type': type }); return res.end(readFileSync(join(root, 'public', name)));
    }
    if (url.pathname === '/api/me' && req.method === 'GET') return json(res, 200, identity(req, res));
    if (url.pathname === '/api/presence' && req.method === 'GET') {
      const members = onlineMembers();
      return json(res, 200, { count: members.length, members });
    }
    if (url.pathname === '/api/folders' && req.method === 'GET') {
      return json(res, 200, { folders: listFolders() });
    }
    if (url.pathname === '/api/folders' && req.method === 'POST') {
      if (!sameOrigin(req)) return json(res, 403, { error: '请求来源不匹配' });
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: '需要 JSON 请求' });
      identity(req, res);
      const data = await body(req);
      const name = cleanFolderName(data.name);
      if (!name) return json(res, 400, { error: '请输入 1–60 字符的有效文件夹名称' });
      const exists = db.prepare('SELECT id FROM folders WHERE lower(name)=lower(?)').get(name);
      if (exists) return json(res, 409, { error: '已存在同名文件夹' });
      const id = randomUUID();
      const createdAt = Date.now();
      db.prepare('INSERT INTO folders (id, name, isDefault, createdAt) VALUES (?, ?, 0, ?)').run(id, name, createdAt);
      const folder = { id, name, isDefault: false, createdAt, fileCount: 0, totalSize: 0 };
      broadcast('folders_changed', { folders: listFolders() });
      return json(res, 201, folder);
    }
    const folderMatch = /^\/api\/folders\/(default|[a-f0-9-]{36})$/.exec(url.pathname);
    if (folderMatch && req.method === 'PATCH') {
      if (!sameOrigin(req)) return json(res, 403, { error: '请求来源不匹配' });
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: '需要 JSON 请求' });
      identity(req, res);
      const folderId = folderMatch[1];
      const existing = db.prepare('SELECT id, name, isDefault, createdAt FROM folders WHERE id=?').get(folderId);
      if (!existing) return json(res, 404, { error: '文件夹不存在' });
      const data = await body(req);
      const name = cleanFolderName(data.name);
      if (!name) return json(res, 400, { error: '请输入 1–60 字符的有效文件夹名称' });
      const dup = db.prepare('SELECT id FROM folders WHERE lower(name)=lower(?) AND id!=?').get(name, folderId);
      if (dup) return json(res, 409, { error: '已存在同名文件夹' });
      db.prepare('UPDATE folders SET name=? WHERE id=?').run(name, folderId);
      const folders = listFolders();
      broadcast('folders_changed', { folders });
      return json(res, 200, folders.find(f => f.id === folderId));
    }
    if (folderMatch && req.method === 'DELETE') {
      if (!sameOrigin(req)) return json(res, 403, { error: '请求来源不匹配' });
      identity(req, res);
      const folderId = folderMatch[1];
      const existing = db.prepare('SELECT id, isDefault FROM folders WHERE id=?').get(folderId);
      if (!existing) return json(res, 404, { error: '文件夹不存在' });
      if (existing.isDefault) return json(res, 400, { error: '默认文件夹不能删除' });
      const moved = db.prepare("UPDATE messages SET folderId='default' WHERE folderId=?").run(folderId);
      db.prepare('DELETE FROM folders WHERE id=?').run(folderId);
      const folders = listFolders();
      broadcast('folders_changed', { folders });
      broadcast('files_changed', {});
      return json(res, 200, { ok: true, movedCount: Number(moved.changes || 0), folders });
    }
    if (url.pathname === '/api/files' && req.method === 'GET') {
      return json(res, 200, { folders: listFolders(), files: listFiles(), storage: getStorageInfo() });
    }
    if (url.pathname === '/api/files/batch' && req.method === 'POST') {
      if (!sameOrigin(req)) return json(res, 403, { error: '请求来源不匹配' });
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: '需要 JSON 请求' });
      identity(req, res);
      const data = await body(req);
      const action = data.action;
      const rawIds = Array.isArray(data.fileIds) ? data.fileIds : [];
      const fileIds = [...new Set(rawIds.filter(id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)))].slice(0, 500);
      if (!fileIds.length) return json(res, 400, { error: '请选择至少一个文件' });
      let affected = 0;
      if (action === 'move') {
        const targetId = typeof data.folderId === 'string' ? data.folderId.trim() : '';
        if (!targetId || !db.prepare('SELECT id FROM folders WHERE id=?').get(targetId)) {
          return json(res, 400, { error: '目标文件夹不存在' });
        }
        const stmt = db.prepare('UPDATE messages SET folderId=? WHERE fileId=?');
        for (const fid of fileIds) affected += Number(stmt.run(targetId, fid).changes || 0);
      } else if (action === 'delete') {
        const sel = db.prepare('SELECT id, fileId, filePath FROM messages WHERE fileId=?');
        const del = db.prepare('DELETE FROM messages WHERE fileId=?');
        for (const fid of fileIds) {
          const row = sel.get(fid);
          if (!row) continue;
          deletePhysicalFile(row);
          del.run(fid);
          broadcast('file_deleted', { id: row.id, fileId: row.fileId });
          affected++;
        }
      } else if (action === 'star' || action === 'unstar') {
        const flag = action === 'star' ? 1 : 0;
        const stmt = db.prepare('UPDATE messages SET starred=? WHERE fileId=?');
        for (const fid of fileIds) affected += Number(stmt.run(flag, fid).changes || 0);
      } else if (action === 'tag') {
        const cleaned = normalizeTags([data.tag]);
        if (!cleaned?.length) return json(res, 400, { error: '请输入有效标记名称' });
        const tag = cleaned[0];
        const sel = db.prepare('SELECT tags FROM messages WHERE fileId=?');
        const upd = db.prepare('UPDATE messages SET tags=? WHERE fileId=?');
        for (const fid of fileIds) {
          const row = sel.get(fid);
          if (!row) continue;
          const next = normalizeTags([...parseTags(row.tags), tag]);
          upd.run(JSON.stringify(next), fid);
          affected++;
        }
      } else {
        return json(res, 400, { error: '不支持的批量操作' });
      }
      const folders = listFolders();
      broadcast('folders_changed', { folders });
      broadcast('files_changed', {});
      return json(res, 200, { ok: true, affected, folders });
    }
    const fileItemMatch = /^\/api\/files\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (fileItemMatch && req.method === 'PATCH') {
      if (!sameOrigin(req)) return json(res, 403, { error: '请求来源不匹配' });
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: '需要 JSON 请求' });
      identity(req, res);
      const fid = fileItemMatch[1];
      const current = db.prepare('SELECT id, fileId, fileName, folderId, starred, tags FROM messages WHERE fileId=? AND createdAt>=?').get(fid, Date.now() - retention);
      if (!current) return json(res, 404, { error: '文件不存在或已过期' });
      const data = await body(req);
      let nextName = current.fileName;
      let nextFolder = current.folderId || 'default';
      let nextStarred = Number(current.starred || 0);
      let nextTags = current.tags || '[]';
      let folderChanged = false;
      if (data.fileName !== undefined) {
        const cleaned = fileName(encodeURIComponent(String(data.fileName || '')));
        if (!cleaned) return json(res, 400, { error: '文件名无效或过长' });
        nextName = cleaned;
      }
      if (data.folderId !== undefined) {
        const targetId = typeof data.folderId === 'string' ? data.folderId.trim() : '';
        if (!targetId || !db.prepare('SELECT id FROM folders WHERE id=?').get(targetId)) {
          return json(res, 400, { error: '目标文件夹不存在' });
        }
        folderChanged = targetId !== nextFolder;
        nextFolder = targetId;
      }
      if (data.starred !== undefined) {
        nextStarred = data.starred ? 1 : 0;
      }
      if (data.tags !== undefined) {
        const cleaned = normalizeTags(data.tags);
        if (!cleaned) return json(res, 400, { error: '标记格式无效' });
        nextTags = JSON.stringify(cleaned);
      }
      db.prepare('UPDATE messages SET fileName=?, folderId=?, starred=?, tags=? WHERE fileId=?').run(nextName, nextFolder, nextStarred, nextTags, fid);
      const updated = fileMessageByFileId(fid);
      broadcast('file_updated', updated);
      if (folderChanged) broadcast('folders_changed', { folders: listFolders() });
      return json(res, 200, updated);
    }
    if (fileItemMatch && req.method === 'DELETE') {
      if (!sameOrigin(req)) return json(res, 403, { error: '请求来源不匹配' });
      identity(req, res);
      const fid = fileItemMatch[1];
      const row = db.prepare('SELECT id, fileId, filePath FROM messages WHERE fileId=?').get(fid);
      if (!row) return json(res, 404, { error: '文件不存在或已删除' });
      deletePhysicalFile(row);
      db.prepare('DELETE FROM messages WHERE fileId=?').run(fid);
      broadcast('file_deleted', { id: row.id, fileId: row.fileId });
      broadcast('folders_changed', { folders: listFolders() });
      return json(res, 200, { ok: true, id: row.id, fileId: row.fileId });
    }
    const download = /^\/api\/files\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (download && req.method === 'GET') {
      const row = db.prepare('SELECT fileName,fileSize,filePath FROM messages WHERE fileId=? AND createdAt>=?').get(download[1], Date.now() - retention);
      if (!row) return json(res, 404, { error: '文件不存在或已过期' });
      const source = row.filePath ? join(saveDir, row.filePath) : join(fileDir, download[1]);
      if (!existsSync(source)) return json(res, 404, { error: '文件不存在或已过期' });
      const safeAscii = row.fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
      const mediaType = url.searchParams.get('inline') === '1' ? inlineMediaType(row.fileName) : null;
      if (mediaType) {
        const range = parseRange(req.headers.range, row.fileSize);
        if (range === 'invalid') {
          res.writeHead(416, { 'Content-Range': `bytes */${row.fileSize}`, 'Accept-Ranges': 'bytes' });
          return res.end();
        }
        const headers = {
          'Content-Type': mediaType,
          'Accept-Ranges': 'bytes',
          'Content-Disposition': `inline; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(row.fileName)}`,
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff'
        };
        if (range) {
          res.writeHead(206, { ...headers, 'Content-Length': range.end - range.start + 1, 'Content-Range': `bytes ${range.start}-${range.end}/${row.fileSize}` });
          const stream = createReadStream(source, { start: range.start, end: range.end });
          stream.on('error', error => { console.error('预览失败', error); res.destroy(error); });
          stream.pipe(res); return;
        }
        res.writeHead(200, { ...headers, 'Content-Length': row.fileSize });
        const stream = createReadStream(source);
        stream.on('error', error => { console.error('预览失败', error); res.destroy(error); });
        stream.pipe(res); return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': row.fileSize,
        'Content-Disposition': `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(row.fileName)}`,
        'X-Content-Type-Options': 'nosniff' });
      const stream = createReadStream(source);
      stream.on('error', error => { console.error('下载失败', error); res.destroy(error); });
      stream.pipe(res); return;
    }
    if (url.pathname === '/api/messages' && req.method === 'GET') {
      const before = url.searchParams.get('before');
      if (before && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)))) return json(res, 400, { error: '无效分页' });
      const rows = db.prepare(query + ' WHERE m.createdAt>=? AND m.id<? ORDER BY m.id DESC LIMIT 101').all(Date.now() - retention, before ? Number(before) : Number.MAX_SAFE_INTEGER).map(hydrateMessage);
      return json(res, 200, { hasMore: rows.length > 100, messages: rows.slice(0, 100).reverse() });
    }
    if (url.pathname === '/api/events' && req.method === 'GET') {
      const user = identity(req, res);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      streams.set(res, { id: user.id, name: user.name, color: user.color, ip: clientIp(req), connectedAt: Date.now() });
      emit(res, 'ready', { devVersion }); presence();
      const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
      req.on('close', () => { clearInterval(heartbeat); streams.delete(res); presence(); }); return;
    }
    if (url.pathname === '/api/messages' && req.method === 'POST') {
      if (!sameOrigin(req)) return json(res, 403, { error: '请求来源不匹配' });
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: '需要 JSON 消息' });
      const user = identity(req, res);
      const data = await body(req);
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (!text || text.length > 4000) return json(res, 400, { error: '请输入 1–4000 字符的消息' });
      const createdAt = Date.now();
      const result = db.prepare('INSERT INTO messages (userId,text,createdAt) VALUES (?,?,?)').run(user.id, text, createdAt);
      const message = fileMessage(Number(result.lastInsertRowid));
      broadcast('message', message); return json(res, 201, message);
    }
    if (url.pathname === '/api/files' && req.method === 'POST') {
      if (!sameOrigin(req)) return json(res, 403, { error: '请求来源不匹配' });
      if ((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/octet-stream') return json(res, 415, { error: '需要文件数据' });
      const name = fileName(req.headers['x-file-name']);
      if (!name) return json(res, 400, { error: '文件名无效或过长' });
      const declared = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(declared) || declared < 0) return json(res, 411, { error: '无法确定文件大小' });
      if (declared > maxFileBytes) return json(res, 413, { error: '文件不能超过 800 MB' });
      const user = identity(req, res);
      enforceDiskSpace(declared);
      const targetFolderId = resolveFolderId(req.headers['x-folder-id']);
      const id = randomUUID(), createdAt = Date.now(), day = dateFolder(createdAt);
      const folder = join(saveDir, day);
      mkdirSync(folder, { recursive: true });
      const temp = join(folder, id + '.uploading');
      let handle, dest = null;
      try {
        handle = await open(temp, 'wx');
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > maxFileBytes || size > declared) throw new Error('文件大小超出限制');
          await handle.writeFile(chunk);
        }
        if (size !== declared) throw new Error('文件上传未完成');
        await handle.close(); handle = null;
        const stored = uniqueName(folder, storageName(name));
        dest = join(folder, stored);
        await rename(temp, dest);
        const result = db.prepare('INSERT INTO messages (userId,text,createdAt,fileId,fileName,fileSize,filePath,folderId) VALUES (?,?,?,?,?,?,?,?)').run(user.id, '', createdAt, id, name, size, join(day, stored), targetFolderId);
        const message = fileMessage(Number(result.lastInsertRowid));
        broadcast('message', message);
        broadcast('folders_changed', { folders: listFolders() });
        return json(res, 201, message);
      } catch (error) {
        if (handle) await handle.close();
        await rm(temp, { force: true });
        if (dest) await rm(dest, { force: true });
        console.error('上传失败', error);
        if (!res.headersSent) return json(res, error.message.includes('大小') ? 413 : 400, { error: error.message.includes('大小') ? '文件不能超过 800 MB' : '上传失败，请重试' });
        return;
      }
    }
    json(res, 404, { error: '没有找到这个页面' });
  } catch (error) { if (!res.headersSent) json(res, 400, { error: '请求未完成，请稍后重试' }); else res.end(); console.error(error.message); }
});
const requestedPort = options.port ?? Number(process.env.PORT || 81);
server.requestTimeout = 0;
const candidates = options.fallback ? [...new Set([requestedPort, 8787, 0])] : [requestedPort];
function listen(port, host) {
  return new Promise((resolve, reject) => {
    const failed = error => { server.off('listening', ready); reject(error); };
    const ready = () => { server.off('error', failed); resolve(); };
    server.once('error', failed);
    server.once('listening', ready);
    server.listen({ port, host, ...(host === '::' ? { ipv6Only: false } : {}) });
  });
}
try {
  let lastError;
  for (let index = 0; index < candidates.length; index++) {
    let bound = false;
    for (const host of ['::', '0.0.0.0']) {
      try {
        await listen(candidates[index], host);
        bound = true;
        break;
      } catch (error) {
        lastError = error;
        if (!['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) throw error;
      }
    }
    if (bound) break;
    if (index === candidates.length - 1) throw lastError;
  }
} catch (error) { clearInterval(cleanup); db.close(); throw error; }
const port = server.address().port;
let advertisement = null;
try {
  advertisement = await publishRoom({ port, roomId, instanceId, host: hostName, name: roomName, version });
} catch (error) {
  console.warn('mDNS 广播不可用，服务仍可继续运行：' + (error?.message || error));
}
console.log(`群聊已启动：http://localhost:${port}`);
console.log(`文件保存目录：${saveDir}${keepFiles ? '（消息过期后保留文件）' : ''}`);
console.log(`mDNS 服务：_lanchat._tcp${advertisement ? ' 已广播' : ' 未启用'}`);
for (const list of Object.values(networkInterfaces())) for (const net of list || []) if (net.family === 'IPv4' && !net.internal) console.log(`局域网地址：http://${net.address}:${port}`);
let closing;
return {
  port,
  roomId,
  instanceId,
  host: hostName,
  name: roomName,
  version,
  saveDir,
  keepFiles,
  clean,
  enforceDiskSpace,
  getStorageInfo,
  close() {
    if (closing) return closing;
    clearInterval(cleanup);
    for (const res of streams.keys()) res.end();
    closing = (async () => {
      try { await advertisement?.stop(); } catch {}
      await new Promise(resolve => {
        const timer = setTimeout(() => server.closeAllConnections(), 5000);
        server.close(() => { clearTimeout(timer); resolve(); });
      });
      db.close();
    })();
    return closing;
  }
};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await startChatServer();
  const shutdown = async () => { await service.close(); process.exit(0); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}
