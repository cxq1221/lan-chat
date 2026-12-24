import { createFileManager } from './files.js';

const $ = id => document.getElementById(id);
let me, source, sending = false, hasMore = false, loading = false, historyLoaded = false;
let devVersion;
let activeView = 'chat'; // 'chat' | 'files'
const messages = new Map();
const messageNodes = new Map();
const timeline = $('timeline');
const input = $('input');
const folderSelect = $('upload-folder-select');
const MAX_FILE_BYTES = 800 * 1024 * 1024;
const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|avif|ico)$/i;
const VIDEO_RE = /\.(mp4|m4v|webm|mov|ogv)$/i;

const desktopParams = new URLSearchParams(location.search);
const desktopAddresses = desktopParams.getAll('lan');
if (desktopParams.has('desktop') || desktopAddresses.length) {
  $('desktop-access').hidden = false;
  const role = desktopParams.get('role');
  const roomName = desktopParams.get('room');
  $('desktop-access-label').textContent = role === 'client' ? '已连接现有聊天室' : '局域网访问地址';
  $('desktop-room-name').textContent = roomName ? (role === 'client' ? `· ${roomName}` : '') : '';
  const rows = desktopAddresses.map(address => {
    const row = document.createElement('div'); row.className = 'desktop-address-row';
    const value = document.createElement('code'); value.textContent = address;
    const copy = document.createElement('button'); copy.type = 'button'; copy.textContent = '复制';
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(address); copy.textContent = '已复制'; }
      catch { copy.textContent = '复制失败'; }
      setTimeout(() => { copy.textContent = '复制'; }, 1500);
    };
    row.append(value, copy); return row;
  });
  if (!rows.length) {
    const empty = document.createElement('span'); empty.className = 'desktop-address-empty';
    empty.textContent = '未检测到局域网地址'; rows.push(empty);
  }
  $('desktop-address-list').replaceChildren(...rows);
}
try { input.value = sessionStorage.getItem('lan-chat-dev-draft') || ''; sessionStorage.removeItem('lan-chat-dev-draft'); } catch {}

const colors = new Set(['blue', 'green', 'amber', 'rose', 'violet', 'teal']);
async function api(path, options) {
  const res = await fetch(path, options);
  const value = await res.json();
  if (!res.ok) throw new Error(value.error || '连接失败，请重试');
  return value;
}
function avatar(user) { const el = document.createElement('span'); el.className = 'avatar ' + (colors.has(user.color) ? user.color : 'blue'); el.textContent = user.name.slice(2, 3); return el; }
function error(text = '') { $('error').textContent = text; $('error').hidden = !text; }
function bottom() { timeline.scrollTop = timeline.scrollHeight; $('new-messages').hidden = true; }
function fileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1000) return bytes + ' B';
  if (bytes < 1_000_000) return (bytes / 1000).toFixed(1) + ' KB';
  if (bytes < 1_000_000_000) return (bytes / 1_000_000).toFixed(1) + ' MB';
  return (bytes / 1_000_000_000).toFixed(2) + ' GB';
}
function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  return fileSize(Math.round(bytesPerSec)) + '/s';
}
function createSpeedTracker() {
  const startedAt = performance.now();
  let lastAt = startedAt;
  let lastBytes = 0;
  let smoothBps = 0;
  return {
    sample(loaded) {
      const now = performance.now();
      const dt = now - lastAt;
      if (dt >= 200) {
        const instant = ((loaded - lastBytes) * 1000) / dt;
        smoothBps = smoothBps > 0 ? smoothBps * 0.6 + instant * 0.4 : instant;
        lastAt = now;
        lastBytes = loaded;
      } else if (smoothBps === 0 && now - startedAt >= 80 && loaded > 0) {
        smoothBps = (loaded * 1000) / (now - startedAt);
      }
      return smoothBps;
    },
    finish(loaded) {
      const elapsed = Math.max(1, performance.now() - startedAt);
      return loaded > 0 ? (loaded * 1000) / elapsed : 0;
    }
  };
}
function mediaKind(fileName) {
  const name = String(fileName || '');
  if (IMAGE_RE.test(name)) return 'image';
  if (VIDEO_RE.test(name)) return 'video';
  return null;
}
function fileDownloadUrl(fileId) { return '/api/files/' + encodeURIComponent(fileId); }
function fileInlineUrl(fileId) { return fileDownloadUrl(fileId) + '?inline=1'; }
function formatMessageTime(ts) {
  const date = new Date(ts);
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

// --- View Switcher ---
function switchView(view) {
  activeView = view === 'files' ? 'files' : 'chat';
  const isFiles = activeView === 'files';
  $('chat-view').hidden = isFiles;
  $('composer-wrap').hidden = isFiles;
  $('files-view').hidden = !isFiles;
  $('nav-chat').classList.toggle('active', !isFiles);
  $('nav-files').classList.toggle('active', isFiles);
  $('mobile-nav-chat').classList.toggle('active', !isFiles);
  $('mobile-nav-files').classList.toggle('active', isFiles);
  $('header-eyebrow').textContent = isFiles ? '文件管理' : '一起在线';
  $('header-title').innerHTML = isFiles ? '文件库 <span>FILES</span>' : '公共聊天室 <span>LAN</span>';
  if (isFiles) fileManager.load().catch(e => error(e.message));
}
$('nav-chat').onclick = () => switchView('chat');
$('nav-files').onclick = () => switchView('files');
$('mobile-nav-chat').onclick = () => switchView('chat');
$('mobile-nav-files').onclick = () => switchView('files');

function renderFolderSelect(folders) {
  const previous = folderSelect.value || 'default';
  const frag = document.createDocumentFragment();
  for (const f of folders) {
    const opt = document.createElement('option');
    opt.value = f.id;
    opt.textContent = f.name;
    frag.append(opt);
  }
  folderSelect.replaceChildren(frag);
  folderSelect.value = folders.some(f => f.id === previous) ? previous : 'default';
}

function getCurrentUploadFolderId() {
  if (activeView === 'files') return fileManager.getActiveFolderForUpload(folderSelect.value || 'default');
  return folderSelect.value || 'default';
}

// --- Chat Message Badges & Cards ---
function buildMessageBadges(m) {
  const badges = [];
  if (m.folderId && m.folderId !== 'default') {
    const b = document.createElement('span');
    b.className = 'msg-badge';
    b.textContent = `📁 ${fileManager.getFolderName(m.folderId)}`;
    badges.push(b);
  }
  if (m.starred) {
    const s = document.createElement('span');
    s.className = 'msg-badge star';
    s.textContent = '★ 已星标';
    badges.push(s);
  }
  for (const t of (m.tags || []).slice(0, 3)) {
    const tb = document.createElement('span');
    tb.className = 'msg-badge';
    tb.textContent = `#${t}`;
    badges.push(tb);
  }
  if (!badges.length) return null;
  const wrap = document.createElement('div');
  wrap.className = 'msg-badges';
  wrap.append(...badges);
  return wrap;
}

function buildFileCard(m) {
  const card = document.createElement('a'); card.className = 'file-card';
  card.href = fileDownloadUrl(m.fileId); card.setAttribute('download', m.fileName);
  const icon = document.createElement('span'); icon.className = 'file-icon'; icon.textContent = '↧';
  const details = document.createElement('span'); details.className = 'file-details';
  const fileName = document.createElement('strong'); fileName.textContent = m.fileName;
  const size = document.createElement('small'); size.textContent = fileSize(m.fileSize);
  details.append(fileName, size);
  const badges = buildMessageBadges(m);
  if (badges) details.append(badges);
  card.append(icon, details);
  card.addEventListener('click', e => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    enqueueDownload(m);
  });
  return card;
}

function buildMediaCard(m, kind) {
  const card = document.createElement('div');
  card.className = `media-card media-${kind}`;
  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = 'media-preview';
  previewBtn.setAttribute('aria-label', `预览 ${m.fileName}`);
  previewBtn.onclick = () => openLightboxWithMessage(m, chatMediaMessages());

  const inlineUrl = fileInlineUrl(m.fileId);
  if (kind === 'image') {
    const img = document.createElement('img');
    img.src = inlineUrl;
    img.alt = m.fileName;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.onerror = () => { card.replaceWith(buildFileCard(m)); };
    previewBtn.append(img);
  } else {
    const video = document.createElement('video');
    video.src = inlineUrl;
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    const overlay = document.createElement('div');
    overlay.className = 'video-play-badge';
    const circle = document.createElement('span');
    circle.className = 'video-play-circle';
    circle.textContent = '▶';
    overlay.append(circle);
    const pill = document.createElement('span');
    pill.className = 'video-pill';
    pill.textContent = '视频 · 点击预览';
    previewBtn.append(video, overlay, pill);
  }

  const footer = document.createElement('div');
  footer.className = 'media-footer';
  const meta = document.createElement('div');
  meta.className = 'media-meta';
  const name = document.createElement('strong');
  name.textContent = m.fileName;
  name.title = m.fileName;
  const size = document.createElement('small');
  size.textContent = fileSize(m.fileSize);
  meta.append(name, size);
  const badges = buildMessageBadges(m);
  if (badges) meta.append(badges);
  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'media-dl';
  dlBtn.textContent = '下载';
  dlBtn.onclick = e => { e.stopPropagation(); enqueueDownload(m); };
  footer.append(meta, dlBtn);

  card.append(previewBtn, footer);
  return card;
}

function messageMetaKey(m) {
  return m.fileId ? `${m.fileName}|${m.folderId || 'default'}|${m.starred ? 1 : 0}|${(m.tags || []).join(',')}` : '';
}

function buildMessageNode(m) {
  const item = document.createElement('article');
  const mine = m.userId === me.id;
  item.className = 'message' + (mine ? ' mine' : '');
  item.dataset.id = m.id;
  item._metaKey = messageMetaKey(m);
  const body = document.createElement('div'); body.className = 'message-body';
  const meta = document.createElement('div'); meta.className = 'message-meta';
  const name = document.createElement('span'); name.textContent = m.name + (mine ? ' · 你' : '');
  const time = document.createElement('time');
  const date = new Date(m.createdAt);
  time.dateTime = date.toISOString();
  time.textContent = formatMessageTime(m.createdAt);
  time.title = date.toLocaleString();
  let bubble;
  if (m.fileId) {
    const kind = mediaKind(m.fileName);
    bubble = kind ? buildMediaCard(m, kind) : buildFileCard(m);
  } else {
    bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = m.text;
  }
  meta.append(name, time);
  body.append(meta, bubble);
  item.append(avatar(m), body);
  return item;
}

function refreshChatMessageNode(m) {
  if (!m || !messages.has(m.id)) return;
  messages.set(m.id, m);
  const old = messageNodes.get(m.id);
  if (old) {
    const next = buildMessageNode(m);
    old.replaceWith(next);
    messageNodes.set(m.id, next);
  }
}

function removeChatMessage(id, fileId) {
  let targetId = id;
  if (targetId == null && fileId) {
    for (const [mid, msg] of messages) if (msg.fileId === fileId) { targetId = mid; break; }
  }
  if (targetId == null) return;
  messages.delete(targetId);
  const node = messageNodes.get(targetId);
  if (node) { node.remove(); messageNodes.delete(targetId); }
  $('welcome').classList.toggle('compact', messages.size > 0);
}

function render() {
  const cutoff = Date.now() - 60 * 86400000;
  for (const [id, m] of messages) {
    if (m.createdAt < cutoff) {
      messages.delete(id);
      const node = messageNodes.get(id);
      if (node) { node.remove(); messageNodes.delete(id); }
    }
  }
  const container = $('messages');
  const sorted = [...messages.values()].sort((a, b) => a.id - b.id);
  let cursor = container.firstChild;
  for (const m of sorted) {
    let node = messageNodes.get(m.id);
    if (!node) {
      node = buildMessageNode(m);
      messageNodes.set(m.id, node);
    } else if (m.fileId && node._metaKey !== messageMetaKey(m)) {
      const next = buildMessageNode(m);
      node.replaceWith(next);
      node = next;
      messageNodes.set(m.id, node);
    }
    if (node !== cursor) container.insertBefore(node, cursor);
    else cursor = cursor.nextSibling;
  }
  $('welcome').classList.toggle('compact', messages.size > 0);
  $('load-more').hidden = !hasMore;
  if (lightboxCurrent) updateLightboxNav();
}

// --- Media Lightbox ---
let lightboxCurrent = null;
let lightboxList = [];
const lightbox = $('media-lightbox');
const lightboxMedia = $('lightbox-media');
const lightboxName = $('lightbox-name');
const lightboxMeta = $('lightbox-meta');
const lightboxPrev = $('lightbox-prev');
const lightboxNext = $('lightbox-next');

function chatMediaMessages() {
  return [...messages.values()]
    .filter(m => m.fileId && mediaKind(m.fileName))
    .sort((a, b) => a.id - b.id);
}

function updateLightboxNav() {
  if (!lightboxCurrent) return;
  const idx = lightboxList.findIndex(m => m.fileId === lightboxCurrent.fileId);
  if (idx < 0) { closeLightbox(); return; }
  lightboxPrev.hidden = idx <= 0;
  lightboxNext.hidden = idx >= lightboxList.length - 1;
}

function openLightboxWithMessage(m, contextList) {
  if (!m || !m.fileId) return;
  const kind = mediaKind(m.fileName);
  if (!kind) return;
  stopLightboxMedia();
  lightboxCurrent = m;
  lightboxList = Array.isArray(contextList) && contextList.length ? contextList : [m];
  lightboxName.textContent = m.fileName;
  lightboxMeta.textContent = `${fileSize(m.fileSize)} · ${fileManager.getFolderName(m.folderId)} · ${m.name} · ${formatMessageTime(m.createdAt)}`;
  const url = fileInlineUrl(m.fileId);
  if (kind === 'image') {
    const img = document.createElement('img');
    img.src = url;
    img.alt = m.fileName;
    lightboxMedia.replaceChildren(img);
  } else {
    const video = document.createElement('video');
    video.src = url;
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    lightboxMedia.replaceChildren(video);
  }
  lightbox.hidden = false;
  updateLightboxNav();
}

function stopLightboxMedia() {
  const video = lightboxMedia.querySelector?.('video');
  if (video) {
    try { video.pause(); } catch {}
    video.removeAttribute?.('src');
    try { video.load?.(); } catch {}
  }
  lightboxMedia.replaceChildren();
}

function closeLightbox() {
  if (!lightboxCurrent && lightbox.hidden) return;
  stopLightboxMedia();
  lightbox.hidden = true;
  lightboxCurrent = null;
  lightboxList = [];
}

function stepLightbox(delta) {
  if (!lightboxCurrent) return;
  const idx = lightboxList.findIndex(m => m.fileId === lightboxCurrent.fileId);
  const next = lightboxList[idx + delta];
  if (next) openLightboxWithMessage(next, lightboxList);
}

$('lightbox-close').onclick = closeLightbox;
$('lightbox-download').onclick = () => { if (lightboxCurrent) enqueueDownload(lightboxCurrent); };
lightboxPrev.onclick = e => { e.stopPropagation(); stepLightbox(-1); };
lightboxNext.onclick = e => { e.stopPropagation(); stepLightbox(1); };
$('lightbox-stage').addEventListener('click', e => {
  if (e.target === $('lightbox-stage') || e.target === lightboxMedia) closeLightbox();
});
window.addEventListener('keydown', e => {
  if (!lightboxCurrent) return;
  if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); stepLightbox(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); stepLightbox(1); }
});

// --- Unified Upload & Download Queue ---
const queuePanel = $('transfer-queue');
const queueSummary = $('queue-summary');
const queueList = $('queue-list');
const queueClearDoneBtn = $('queue-clear-done');
const queueCancelAllBtn = $('queue-cancel-all');
const queueCloseBtn = $('queue-close');

let nextTaskId = 0;
const tasks = [];
const taskNodes = new Map();
let activeUploadTask = null;
let activeDownloadTask = null;
let autoHideTimer = null;

function clearAutoHide() {
  if (autoHideTimer) { clearTimeout(autoHideTimer); autoHideTimer = null; }
}

function taskStatusText(task) {
  if (task.status === 'queued') return task.kind === 'upload' ? '等待上传' : '等待下载';
  if (task.status === 'active') {
    const speed = formatSpeed(task.speed);
    return speed ? `${speed} · ${task.percent}%` : `${task.percent}%`;
  }
  if (task.status === 'done') {
    const speed = formatSpeed(task.speed);
    return speed ? `已完成 · ${speed}` : '已完成 ✓';
  }
  if (task.status === 'canceled') return '已取消';
  return task.errorText || (task.kind === 'upload' ? '上传失败' : '下载失败');
}

function updateQueueSummary() {
  let uploading = 0, downloading = 0, waiting = 0, done = 0, failed = 0;
  for (const t of tasks) {
    if (t.status === 'active') { if (t.kind === 'upload') uploading++; else downloading++; }
    else if (t.status === 'queued') waiting++;
    else if (t.status === 'done') done++;
    else failed++;
  }
  const parts = [];
  if (uploading) {
    const upSpeed = formatSpeed(activeUploadTask?.speed);
    parts.push(upSpeed ? `上传中 ${uploading} (${upSpeed})` : `上传中 ${uploading}`);
  }
  if (downloading) {
    const dlSpeed = formatSpeed(activeDownloadTask?.speed);
    parts.push(dlSpeed ? `下载中 ${downloading} (${dlSpeed})` : `下载中 ${downloading}`);
  }
  if (waiting) parts.push(`等待 ${waiting}`);
  if (done) parts.push(`已完成 ${done}`);
  if (failed) parts.push(`未完成 ${failed}`);
  queueSummary.textContent = parts.length ? `传输队列 · ${parts.join(' · ')}` : '传输队列';
  return { uploading, downloading, waiting, done, failed };
}

function updateTaskProgressDom(task) {
  const refs = taskNodes.get(task.id);
  if (!refs) return;
  refs.status.textContent = taskStatusText(task);
  if (refs.meter) refs.meter.value = task.percent;
  updateQueueSummary();
}

function buildTaskNode(task) {
  const row = document.createElement('div');
  const badge = document.createElement('span');
  badge.className = `queue-badge ${task.kind}`;
  badge.textContent = task.kind === 'upload' ? '↑' : '↓';

  const main = document.createElement('div');
  main.className = 'queue-main';
  const top = document.createElement('div');
  top.className = 'queue-top';
  const name = document.createElement('span');
  name.className = 'queue-name';
  name.textContent = task.kind === 'upload' && task.folderName && task.folderId !== 'default'
    ? `${task.name} → ${task.folderName}`
    : task.name;
  name.title = task.name;
  const size = document.createElement('span');
  size.className = 'queue-size';
  size.textContent = fileSize(task.size);
  const status = document.createElement('span');
  status.className = 'queue-status';
  top.append(name, size, status);

  const meter = document.createElement('progress');
  meter.className = 'queue-progress';
  meter.max = 100;
  meter.value = task.percent;
  main.append(top, meter);

  const actions = document.createElement('div');
  actions.className = 'queue-actions';
  row.append(badge, main, actions);

  const refs = { row, status, meter, actions, renderedState: '' };
  taskNodes.set(task.id, refs);
  return refs;
}

function syncTaskNode(task) {
  const refs = taskNodes.get(task.id) || buildTaskNode(task);
  refs.row.className = `queue-item ${task.kind} ${task.status}`;
  refs.status.textContent = taskStatusText(task);
  refs.meter.hidden = task.status !== 'active';
  refs.meter.value = task.percent;
  if (refs.renderedState !== task.status) {
    refs.renderedState = task.status;
    const buttons = [];
    if (task.status === 'active') {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.textContent = '取消';
      btn.onclick = () => cancelTask(task);
      buttons.push(btn);
    } else if (task.status === 'queued') {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.textContent = '移除';
      btn.onclick = () => cancelTask(task);
      buttons.push(btn);
    } else if (task.status === 'error' || task.status === 'canceled') {
      const retry = document.createElement('button');
      retry.type = 'button'; retry.textContent = '重试';
      retry.onclick = () => retryTask(task);
      const remove = document.createElement('button');
      remove.type = 'button'; remove.textContent = '移除';
      remove.onclick = () => removeTask(task);
      buttons.push(retry, remove);
    }
    refs.actions.replaceChildren(...buttons);
  }
  return refs.row;
}

function renderQueue() {
  const aliveIds = new Set(tasks.map(t => t.id));
  for (const [id, refs] of taskNodes) {
    if (!aliveIds.has(id)) { refs.row.remove(); taskNodes.delete(id); }
  }
  if (!tasks.length) {
    queuePanel.hidden = true;
    clearAutoHide();
    return;
  }
  queuePanel.hidden = false;

  const { uploading, downloading, waiting, done, failed } = updateQueueSummary();

  const busy = uploading + downloading + waiting > 0;
  queueClearDoneBtn.hidden = done === 0 || (!busy && failed === 0);
  queueCancelAllBtn.hidden = !busy;
  queueCloseBtn.hidden = busy;

  let cursor = queueList.firstChild;
  for (const task of tasks) {
    const row = syncTaskNode(task);
    if (row !== cursor) queueList.insertBefore(row, cursor);
    else cursor = cursor.nextSibling;
  }
  scheduleQueueAutoHide();
}

function scheduleQueueAutoHide() {
  clearAutoHide();
  if (!tasks.length) return;
  if (tasks.some(t => t.status !== 'done')) return;
  autoHideTimer = setTimeout(() => {
    autoHideTimer = null;
    if (tasks.some(t => t.status !== 'done')) return;
    tasks.length = 0;
    renderQueue();
  }, 2200);
}

function removeTask(task) {
  const idx = tasks.indexOf(task);
  if (idx >= 0) tasks.splice(idx, 1);
  renderQueue();
}

function cancelTask(task) {
  if (task.status === 'queued') { removeTask(task); return; }
  if (task.status === 'active') task.cancelFn?.();
}

function retryTask(task) {
  clearAutoHide();
  task.status = 'queued';
  task.loaded = 0;
  task.percent = 0;
  task.speed = 0;
  task.errorText = '';
  task.cancelFn = null;
  renderQueue();
  if (task.kind === 'upload') pumpUploads();
  else pumpDownloads();
}

queueClearDoneBtn.onclick = () => {
  for (let i = tasks.length - 1; i >= 0; i--) if (tasks[i].status === 'done') tasks.splice(i, 1);
  renderQueue();
};
queueCancelAllBtn.onclick = () => {
  for (let i = tasks.length - 1; i >= 0; i--) if (tasks[i].status === 'queued') tasks.splice(i, 1);
  const active = [activeUploadTask, activeDownloadTask].filter(Boolean);
  renderQueue();
  for (const t of active) t.cancelFn?.();
};
queueCloseBtn.onclick = () => {
  if (tasks.some(t => t.status === 'active' || t.status === 'queued')) return;
  tasks.length = 0;
  renderQueue();
};

function runUploadTask(task) {
  return new Promise(resolve => {
    task.status = 'active';
    task.loaded = 0;
    task.percent = 0;
    task.speed = 0;
    task.errorText = '';
    const tracker = createSpeedTracker();
    const xhr = new XMLHttpRequest();
    let aborted = false;
    task.cancelFn = () => { aborted = true; xhr.abort(); };
    renderQueue();

    xhr.open('POST', '/api/files');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(task.name));
    if (task.folderId) xhr.setRequestHeader('X-Folder-Id', task.folderId);
    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      task.loaded = e.loaded;
      task.percent = e.total > 0 ? Math.min(100, Math.round(e.loaded / e.total * 100)) : 100;
      task.speed = tracker.sample(e.loaded);
      updateTaskProgressDom(task);
    };
    xhr.onload = () => {
      if (xhr.status === 201) {
        task.percent = 100;
        task.speed = tracker.finish(task.loaded || task.size);
        task.status = 'done';
        try {
          const m = JSON.parse(xhr.responseText);
          messages.set(m.id, m);
          render();
          if (activeView === 'chat') bottom();
          fileManager.upsertFile(m);
        } catch {}
      } else {
        task.speed = 0;
        task.status = 'error';
        try { task.errorText = JSON.parse(xhr.responseText).error || '上传失败'; }
        catch { task.errorText = '上传失败'; }
      }
    };
    xhr.onerror = () => { task.speed = 0; task.status = 'error'; task.errorText = '网络异常'; };
    xhr.onabort = () => { task.speed = 0; task.status = 'canceled'; task.errorText = ''; };
    xhr.onloadend = () => {
      task.cancelFn = null;
      if (aborted && task.status === 'active') { task.speed = 0; task.status = 'canceled'; }
      resolve();
    };
    xhr.send(task.file);
  });
}

async function pumpUploads() {
  if (activeUploadTask) return;
  while (true) {
    const next = tasks.find(t => t.kind === 'upload' && t.status === 'queued');
    if (!next) { renderQueue(); return; }
    activeUploadTask = next;
    await runUploadTask(next);
    activeUploadTask = null;
    renderQueue();
  }
}

function triggerBrowserSave(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function runDownloadTask(task) {
  task.status = 'active';
  task.loaded = 0;
  task.percent = 0;
  task.speed = 0;
  task.errorText = '';
  const tracker = createSpeedTracker();
  const controller = new AbortController();
  let aborted = false;
  task.cancelFn = () => { aborted = true; controller.abort(); };
  renderQueue();

  const chunks = [];
  try {
    const res = await fetch(fileDownloadUrl(task.fileId), { signal: controller.signal });
    if (!res.ok) {
      let msg = '下载失败';
      try { msg = (await res.json()).error || msg; } catch {}
      throw new Error(msg);
    }
    const headerLength = Number(res.headers.get('content-length'));
    const total = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : task.size;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      let lastPaint = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          task.loaded += value.byteLength;
          task.percent = total > 0 ? Math.min(100, Math.round(task.loaded / total * 100)) : 100;
          task.speed = tracker.sample(task.loaded);
          const now = Date.now();
          if (now - lastPaint >= 60 || task.percent === 100) {
            lastPaint = now;
            updateTaskProgressDom(task);
          }
        }
      }
      const blob = new Blob(chunks, { type: 'application/octet-stream' });
      chunks.length = 0;
      triggerBrowserSave(blob, task.name);
    } else {
      const blob = await res.blob();
      task.loaded = blob.size;
      task.percent = 100;
      task.speed = tracker.finish(blob.size);
      updateTaskProgressDom(task);
      triggerBrowserSave(blob, task.name);
    }
    task.percent = 100;
    task.speed = tracker.finish(task.loaded || task.size);
    task.status = 'done';
  } catch (err) {
    chunks.length = 0;
    task.speed = 0;
    if (aborted || err?.name === 'AbortError') {
      task.status = 'canceled';
      task.errorText = '';
    } else {
      task.status = 'error';
      task.errorText = err?.message || '下载失败';
    }
  } finally {
    task.cancelFn = null;
  }
}

async function pumpDownloads() {
  if (activeDownloadTask) return;
  while (true) {
    const next = tasks.find(t => t.kind === 'download' && t.status === 'queued');
    if (!next) { renderQueue(); return; }
    activeDownloadTask = next;
    await runDownloadTask(next);
    activeDownloadTask = null;
    renderQueue();
  }
}

function enqueueUploads(fileList, extraNotices = [], targetFolderId) {
  const files = [...(fileList || [])];
  const notices = [...extraNotices];
  const valid = [];
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) { notices.push(`「${file.name}」超过 800 MB，单个文件不能大于 800 MB`); continue; }
    if (new TextEncoder().encode(file.name).length > 255) { notices.push(`「${file.name}」文件名太长`); continue; }
    valid.push(file);
  }
  error(notices.join('；'));
  if (!valid.length) return;
  const folderId = targetFolderId || getCurrentUploadFolderId();
  const folderName = fileManager.getFolderName(folderId);
  clearAutoHide();
  for (const file of valid) {
    tasks.push({
      id: ++nextTaskId,
      kind: 'upload',
      name: file.name,
      size: file.size,
      file,
      folderId,
      folderName,
      status: 'queued',
      loaded: 0,
      percent: 0,
      speed: 0,
      errorText: '',
      cancelFn: null
    });
  }
  renderQueue();
  pumpUploads();
}

function enqueueDownload(m) {
  if (!m?.fileId) return;
  const existing = tasks.find(t => t.kind === 'download' && t.fileId === m.fileId && (t.status === 'active' || t.status === 'queued'));
  if (existing) { renderQueue(); return; }
  clearAutoHide();
  tasks.push({
    id: ++nextTaskId,
    kind: 'download',
    fileId: m.fileId,
    name: m.fileName,
    size: m.fileSize,
    status: 'queued',
    loaded: 0,
    percent: 0,
    speed: 0,
    errorText: '',
    cancelFn: null
  });
  renderQueue();
  pumpDownloads();
}

// --- Instantiate File Manager ---
const fileManager = createFileManager({
  $, api, fileSize, mediaKind, fileInlineUrl, formatMessageTime,
  enqueueUploads, enqueueDownload, openLightboxWithMessage,
  onFoldersChanged: folders => {
    renderFolderSelect(folders);
    for (const m of messages.values()) {
      if (m.fileId) refreshChatMessageNode(m);
    }
  },
  onFileMutated: updated => { refreshChatMessageNode(updated); },
  onFileDeleted: (id, fileId) => { removeChatMessage(id, fileId); },
  onFileCountChanged: count => {
    $('nav-files-count').textContent = String(count);
    $('mobile-files-count').textContent = String(count);
  }
});

// --- Online Members Popover ---
const onlineBtn = $('online');
const membersPopover = $('members-popover');
const membersTitle = $('members-title');
const membersList = $('members-list');
let onlineMembersData = [];

function renderOnlineMembers() {
  const count = onlineMembersData.length;
  membersTitle.textContent = `在线成员（${count}）`;
  if (!count) {
    const empty = document.createElement('div');
    empty.className = 'members-empty';
    empty.textContent = '暂无在线成员';
    membersList.replaceChildren(empty);
    return;
  }
  const sorted = [...onlineMembersData].sort((a, b) => {
    if (me && a.id === me.id) return -1;
    if (me && b.id === me.id) return 1;
    return (a.connectedAt || 0) - (b.connectedAt || 0);
  });
  const frag = document.createDocumentFragment();
  for (const member of sorted) {
    const row = document.createElement('div');
    row.className = 'member-row';
    const info = document.createElement('div');
    info.className = 'member-info';
    const nameLine = document.createElement('div');
    nameLine.className = 'member-name-line';
    const nameEl = document.createElement('strong');
    nameEl.textContent = member.name;
    nameLine.append(nameEl);
    if (me && member.id === me.id) {
      const meTag = document.createElement('span');
      meTag.className = 'member-me-tag';
      meTag.textContent = '你';
      nameLine.append(meTag);
    }
    const subParts = [];
    if (member.ip) subParts.push(member.ip);
    if (member.tabs > 1) subParts.push(`${member.tabs} 个连接`);
    const sub = document.createElement('div');
    sub.className = 'member-sub';
    sub.textContent = subParts.length ? subParts.join(' · ') : '在线';
    info.append(nameLine, sub);
    const dot = document.createElement('span');
    dot.className = 'member-dot';
    row.append(avatar(member), info, dot);
    frag.append(row);
  }
  membersList.replaceChildren(frag);
}

function setMembersOpen(open) {
  membersPopover.hidden = !open;
  onlineBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    renderOnlineMembers();
    api('/api/presence').then(data => {
      if (Array.isArray(data.members)) {
        onlineMembersData = data.members;
        onlineBtn.textContent = `${data.count} 人在线 ▾`;
        if (!membersPopover.hidden) renderOnlineMembers();
      }
    }).catch(() => {});
  }
}

onlineBtn.onclick = e => {
  e.stopPropagation();
  setMembersOpen(membersPopover.hidden);
};
$('members-close').onclick = e => { e.stopPropagation(); setMembersOpen(false); };
document.addEventListener('click', e => {
  if (!membersPopover.hidden && !membersPopover.contains(e.target) && e.target !== onlineBtn) {
    setMembersOpen(false);
  }
});
window.addEventListener('keydown', e => {
  if (!membersPopover.hidden && e.key === 'Escape') { e.preventDefault(); setMembersOpen(false); }
});

// --- Connection & Messaging ---
async function recent() {
  const known = historyLoaded && messages.size ? Math.max(...messages.keys()) : 0;
  const data = await api('/api/messages');
  const collected = [...data.messages]; let page = data;
  while (known && page.hasMore && page.messages[0]?.id > known) {
    page = await api('/api/messages?before=' + page.messages[0].id); collected.push(...page.messages);
  }
  const near = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 90;
  const first = !historyLoaded;
  if (first) hasMore = data.hasMore;
  historyLoaded = true;
  for (const [id, m] of messages) if (m.createdAt < Date.now() - 60 * 86400000) messages.delete(id);
  for (const m of collected) messages.set(m.id, m);
  render(); if (first || near) bottom();
}

async function start() {
  try {
    me = await api('/api/me');
    const details = document.createElement('div'); const name = document.createElement('strong'); name.textContent = me.name;
    const label = document.createElement('small'); label.textContent = '你的自动昵称'; details.append(name, label); $('identity').replaceChildren(avatar(me), details);
    input.disabled = false;
    $('file-input').disabled = false; $('image-input').disabled = false;
    $('attach').disabled = false; $('image').disabled = false;
    folderSelect.disabled = false; $('chat-new-folder').disabled = false;
    source = new EventSource('/api/events');
    source.addEventListener('ready', async e => {
      const nextVersion = JSON.parse(e.data).devVersion;
      if (devVersion && nextVersion && nextVersion !== devVersion) {
        try { sessionStorage.setItem('lan-chat-dev-draft', input.value); } catch {}
        location.reload(); return;
      }
      devVersion = nextVersion;
      $('status').textContent = '已连接'; $('status-dot').classList.add('live');
      try {
        await Promise.all([recent(), fileManager.load()]);
        error();
      } catch (e) { error(e.message); }
    });
    source.addEventListener('presence', e => {
      const data = JSON.parse(e.data);
      onlineMembersData = Array.isArray(data.members) ? data.members : [];
      onlineBtn.textContent = `${data.count} 人在线 ▾`;
      if (!membersPopover.hidden) renderOnlineMembers();
    });
    source.addEventListener('message', e => {
      const m = JSON.parse(e.data);
      const near = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 90;
      messages.set(m.id, m);
      render();
      if (m.fileId) fileManager.upsertFile(m);
      if (activeView === 'chat') {
        if (near || m.userId === me.id) bottom();
        else $('new-messages').hidden = false;
      }
    });
    source.addEventListener('folders_changed', e => {
      try {
        const data = JSON.parse(e.data);
        if (data.folders) fileManager.applyFolders(data.folders);
      } catch {}
    });
    source.addEventListener('file_updated', e => {
      try {
        const updated = JSON.parse(e.data);
        fileManager.upsertFile(updated);
        refreshChatMessageNode(updated);
      } catch {}
    });
    source.addEventListener('file_deleted', e => {
      try {
        const { id, fileId } = JSON.parse(e.data);
        fileManager.removeFile(fileId);
        removeChatMessage(id, fileId);
      } catch {}
    });
    source.addEventListener('files_changed', () => {
      fileManager.load().catch(() => {});
      recent().catch(() => {});
    });
    source.onerror = () => {
      $('status').textContent = '重连中';
      $('status-dot').classList.remove('live');
      onlineBtn.textContent = '— 人在线';
      onlineMembersData = [];
      if (!membersPopover.hidden) renderOnlineMembers();
    };
  } catch (e) { error('暂时无法连接，正在重试…'); setTimeout(start, 3000); }
}

$('load-more').onclick = async () => {
  if (loading || !messages.size) return; loading = true; $('load-more').disabled = true;
  const height = timeline.scrollHeight, top = timeline.scrollTop;
  try {
    const data = await api('/api/messages?before=' + Math.min(...messages.keys()));
    hasMore = data.hasMore;
    for (const m of data.messages) messages.set(m.id, m);
    render();
    timeline.scrollTop = top + timeline.scrollHeight - height;
  } catch (e) { error(e.message); } finally { loading = false; $('load-more').disabled = false; }
};

function resize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 150) + 'px'; $('length').textContent = input.value.length + ' / 4000'; $('send').disabled = sending || !input.value.trim(); }
input.addEventListener('input', resize);
input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); $('composer').requestSubmit(); } });
$('composer').onsubmit = async e => {
  e.preventDefault(); if (sending || !input.value.trim() || !me) return;
  sending = true; const draft = input.value; resize(); error();
  try { const m = await api('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: draft }) }); messages.set(m.id, m); render(); if (input.value === draft) input.value = ''; bottom(); }
  catch (e) { error('发送失败：' + e.message + '。消息已保留，请重试。'); }
  finally { sending = false; resize(); input.focus(); }
};

// --- File Pickers & Chat Quick Folder Creation ---
$('chat-new-folder').onclick = () => {
  fileManager.promptCreateFolder(created => {
    if (created?.id) folderSelect.value = created.id;
  });
};
$('attach').onclick = () => $('file-input').click();
$('image').onclick = () => $('image-input').click();
$('file-input').onchange = () => { const files = [...($('file-input').files || [])]; $('file-input').value = ''; enqueueUploads(files, [], folderSelect.value || 'default'); };
$('image-input').onchange = () => { const files = [...($('image-input').files || [])]; $('image-input').value = ''; enqueueUploads(files, [], folderSelect.value || 'default'); };

// --- Drag-and-Drop (External OS Files Only; Ignores Internal File-to-Folder Drags) ---
const dropOverlay = $('drop-overlay');
const dropTitle = $('drop-title');
let dragDepth = 0;
function hasDraggedFiles(dataTransfer) {
  if (!dataTransfer) return false;
  const types = [...(dataTransfer.types || [])];
  if (types.includes('application/x-lanchat-files')) return false;
  if (dataTransfer.items?.length) {
    for (const item of dataTransfer.items) if (item.kind === 'file') return true;
  }
  return types.includes('Files');
}
function extractDroppedFiles(dataTransfer) {
  const files = []; const directories = [];
  const items = [...(dataTransfer?.items || [])];
  if (items.length) {
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      if (entry?.isDirectory) { directories.push(entry.name || '文件夹'); continue; }
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (!files.length && !directories.length && dataTransfer?.files?.length) files.push(...dataTransfer.files);
    return { files, directories };
  }
  return { files: [...(dataTransfer?.files || [])], directories };
}
function showDropOverlay(show) {
  if (show) {
    const targetName = fileManager.getFolderName(getCurrentUploadFolderId());
    dropTitle.textContent = `松开即可上传到「${targetName}」`;
  }
  dropOverlay.hidden = !show;
  dropOverlay.setAttribute('aria-hidden', String(!show));
}
function resetDrag() { dragDepth = 0; showDropOverlay(false); }
window.addEventListener('dragenter', e => {
  if (!hasDraggedFiles(e.dataTransfer)) return;
  e.preventDefault();
  dragDepth++;
  showDropOverlay(true);
});
window.addEventListener('dragover', e => {
  if (!hasDraggedFiles(e.dataTransfer)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = me ? 'copy' : 'none';
  if (dropOverlay.hidden) showDropOverlay(true);
});
window.addEventListener('dragleave', e => {
  if (!dragDepth || !hasDraggedFiles(e.dataTransfer)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0 || e.relatedTarget === null) resetDrag();
});
window.addEventListener('drop', e => {
  const isFileDrop = hasDraggedFiles(e.dataTransfer);
  resetDrag();
  if (!isFileDrop) return;
  e.preventDefault();
  if (!me) { error('正在连接聊天室，请稍后再拖入文件'); return; }
  const { files, directories } = extractDroppedFiles(e.dataTransfer);
  const warnings = directories.length
    ? [`暂不支持直接上传文件夹（${directories.slice(0, 2).join('、')}${directories.length > 2 ? ' 等' : ''}），请拖入具体文件或压缩包`]
    : [];
  if (!files.length) { if (warnings.length) error(warnings.join('；')); return; }
  enqueueUploads(files, warnings, getCurrentUploadFolderId());
});
window.addEventListener('dragend', resetDrag);
window.addEventListener('blur', resetDrag);

$('new-messages').onclick = bottom;
timeline.addEventListener('scroll', () => { if (timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 90) $('new-messages').hidden = true; });
window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
resize(); start();
