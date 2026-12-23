const $ = id => document.getElementById(id);
let me, source, sending = false, hasMore = false, loading = false, historyLoaded = false;
let devVersion;
let upload;
const messages = new Map();
const timeline = $('timeline');
const input = $('input');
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
const colors = new Set(['blue','green','amber','rose','violet','teal']);
async function api(path, options) {
  const res = await fetch(path, options); const value = await res.json();
  if (!res.ok) throw new Error(value.error || '连接失败，请重试'); return value;
}
function avatar(user) { const el = document.createElement('span'); el.className = 'avatar ' + (colors.has(user.color) ? user.color : 'blue'); el.textContent = user.name.slice(2,3); return el; }
function error(text = '') { $('error').textContent = text; $('error').hidden = !text; }
function bottom() { timeline.scrollTop = timeline.scrollHeight; $('new-messages').hidden = true; }
function fileSize(bytes) { return bytes < 1000 ? bytes + ' B' : bytes < 1_000_000 ? (bytes / 1000).toFixed(1) + ' KB' : (bytes / 1_000_000).toFixed(1) + ' MB'; }
function render() {
  for (const [id,m] of messages) if (m.createdAt < Date.now()-7*86400000) messages.delete(id);
  const fragment = document.createDocumentFragment();
  for (const m of [...messages.values()].sort((a,b) => a.id-b.id)) {
    const item = document.createElement('article'); const mine = m.userId === me.id;
    item.className = 'message' + (mine ? ' mine' : ''); item.dataset.id = m.id;
    const body = document.createElement('div'); body.className = 'message-body';
    const meta = document.createElement('div'); meta.className = 'message-meta';
    const name = document.createElement('span'); name.textContent = m.name + (mine ? ' · 你' : '');
    const time = document.createElement('time'); const date = new Date(m.createdAt); time.dateTime = date.toISOString(); time.textContent = date.toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}); time.title = date.toLocaleString();
    let bubble;
    if (m.fileId) {
      bubble = document.createElement('a'); bubble.className = 'file-card';
      bubble.href = '/api/files/' + encodeURIComponent(m.fileId); bubble.setAttribute('download', m.fileName);
      const icon = document.createElement('span'); icon.className = 'file-icon'; icon.textContent = '↧';
      const details = document.createElement('span'); details.className = 'file-details';
      const fileName = document.createElement('strong'); fileName.textContent = m.fileName;
      const size = document.createElement('small'); size.textContent = fileSize(m.fileSize);
      details.append(fileName,size); bubble.append(icon,details);
    } else { bubble = document.createElement('div'); bubble.className = 'bubble'; bubble.textContent = m.text; }
    meta.append(name,time); body.append(meta,bubble); item.append(avatar(m),body); fragment.append(item);
  }
  $('messages').replaceChildren(fragment); $('welcome').classList.toggle('compact', messages.size > 0); $('load-more').hidden = !hasMore;
}
async function recent() {
  // Fill gaps after a disconnect, even when more than 100 messages arrived.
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
  for (const [id,m] of messages) if (m.createdAt < Date.now()-7*86400000) messages.delete(id);
  for (const m of collected) messages.set(m.id,m);
  render(); if (first || near) bottom();
}
async function start() {
  try {
    me = await api('/api/me');
    const details = document.createElement('div'); const name = document.createElement('strong'); name.textContent = me.name;
    const label = document.createElement('small'); label.textContent = '你的自动昵称'; details.append(name,label); $('identity').replaceChildren(avatar(me),details);
    input.disabled = false;
    $('file-input').disabled = false; $('image-input').disabled = false;
    $('attach').disabled = false; $('image').disabled = false;
    source = new EventSource('/api/events');
    source.addEventListener('ready', async e => {
      const nextVersion = JSON.parse(e.data).devVersion;
      if (devVersion && nextVersion && nextVersion !== devVersion) {
        try { sessionStorage.setItem('lan-chat-dev-draft', input.value); } catch {}
        location.reload(); return;
      }
      devVersion = nextVersion;
      $('status').textContent = '已连接'; $('status-dot').classList.add('live');
      try { await recent(); error(); } catch(e) { error(e.message); }
    });
    source.addEventListener('presence', e => { $('online').textContent = JSON.parse(e.data).count + ' 人在线'; });
    source.addEventListener('message', e => {
      const m = JSON.parse(e.data); const near = timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight<90;
      messages.set(m.id,m); render(); if (near || m.userId===me.id) bottom(); else $('new-messages').hidden = false;
    });
    source.onerror = () => { $('status').textContent = '重连中'; $('status-dot').classList.remove('live'); $('online').textContent = '— 人在线'; };
  } catch(e) { error('暂时无法连接，正在重试…'); setTimeout(start,3000); }
}
$('load-more').onclick = async () => {
  if(loading || !messages.size) return; loading=true; $('load-more').disabled=true;
  const height=timeline.scrollHeight, top=timeline.scrollTop;
  try { const data=await api('/api/messages?before='+Math.min(...messages.keys())); hasMore=data.hasMore; for(const m of data.messages) messages.set(m.id,m); render(); timeline.scrollTop=top+timeline.scrollHeight-height; } catch(e) {error(e.message);} finally {loading=false;$('load-more').disabled=false;}
};
function resize() { input.style.height='auto'; input.style.height=Math.min(input.scrollHeight,150)+'px'; $('length').textContent=input.value.length+' / 4000'; $('send').disabled=sending || !input.value.trim(); }
input.addEventListener('input',resize);
input.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();$('composer').requestSubmit();}});
$('composer').onsubmit=async e=>{
  e.preventDefault(); if(sending || !input.value.trim() || !me)return;
  sending=true; const draft=input.value; resize();error();
  try {const m=await api('/api/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:draft})});messages.set(m.id,m);render();if(input.value===draft)input.value='';bottom();}
  catch(e){error('发送失败：'+e.message+'。消息已保留，请重试。');}
  finally{sending=false;resize();input.focus();}
};
$('attach').onclick = () => $('file-input').click();
$('image').onclick = () => $('image-input').click();
const MAX_FILE_BYTES = 500_000_000;
const dropOverlay = $('drop-overlay');
let dragDepth = 0;
let uploadQueue = [];
let uploadTotal = 0;
let uploadActive = false;
let uploadCanceled = false;
let uploadSkipped = [];
let currentUploadName = '';
let currentUploadIndex = 0;
let currentUploadPercent = 0;
let lastUploadError = '';
function updateUploadLabel() {
  if (!uploadActive) return;
  const base = uploadTotal > 1
    ? `正在上传 ${currentUploadName}（${currentUploadIndex}/${uploadTotal}）`
    : `正在上传 ${currentUploadName}`;
  $('upload-label').textContent = `${base} · ${currentUploadPercent}%`;
}
$('cancel-upload').onclick = () => { uploadCanceled = true; uploadQueue = []; upload?.abort(); };
function setAttachBusy(busy) { $('attach').disabled = busy; $('image').disabled = busy; }
function uploadOne(file, index) {
  return new Promise(resolve => {
    currentUploadName = file.name;
    currentUploadIndex = index;
    currentUploadPercent = 0;
    lastUploadError = '';
    error(); $('upload-progress').hidden = false;
    $('upload-meter').value = 0; updateUploadLabel();
    const xhr = new XMLHttpRequest(); upload = xhr;
    xhr.open('POST', '/api/files'); xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.upload.onprogress = e => {
      if (e.lengthComputable) {
        currentUploadPercent = e.total > 0 ? Math.min(100, Math.round(e.loaded / e.total * 100)) : 100;
        $('upload-meter').value = currentUploadPercent;
        updateUploadLabel();
      }
    };
    let ok = false;
    xhr.onload = () => {
      if (xhr.status === 201) { ok = true; try { const m = JSON.parse(xhr.responseText); messages.set(m.id,m); render(); bottom(); } catch {} }
      else { try { lastUploadError = JSON.parse(xhr.responseText).error || '上传失败，请重试'; } catch { lastUploadError = '上传失败，请重试'; } }
    };
    xhr.onerror = () => { lastUploadError = '上传失败，请检查网络后重试'; };
    xhr.onabort = () => { lastUploadError = '上传已取消'; };
    xhr.onloadend = () => resolve(ok);
    xhr.send(file);
  });
}
async function uploadFiles(fileList, extraNotices = []) {
  const files = [...(fileList || [])];
  const notices = [...extraNotices];
  const valid = [];
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) { notices.push(`「${file.name}」超过 500 MB，单个文件不能大于 500 MB`); continue; }
    if (new TextEncoder().encode(file.name).length > 255) { notices.push(`「${file.name}」文件名太长`); continue; }
    valid.push(file);
  }
  if (!valid.length) {
    if (notices.length) error(notices.join('；'));
    return;
  }
  uploadQueue.push(...valid);
  uploadTotal += valid.length;
  uploadSkipped.push(...notices);
  if (uploadActive) {
    updateUploadLabel();
    return;
  }
  uploadActive = true; uploadCanceled = false; setAttachBusy(true);
  const failed = []; let done = 0; let index = 0; let singleError = '';
  while (uploadQueue.length && !uploadCanceled) {
    const file = uploadQueue.shift();
    index++;
    if (await uploadOne(file, index)) done++;
    else if (!uploadCanceled) { failed.push(file.name); singleError = lastUploadError; }
  }
  const skipped = uploadSkipped.splice(0);
  const totalAttempted = index;
  uploadQueue = []; uploadTotal = 0; upload = null; uploadActive = false;
  $('upload-progress').hidden = true; setAttachBusy(false);
  if (uploadCanceled) {
    error(`上传已取消${done ? `，已完成 ${done} 个` : ''}`);
    return;
  }
  const summary = [];
  if (failed.length) {
    summary.push(totalAttempted === 1 && singleError
      ? singleError
      : `${failed.length} 个文件上传失败：${failed.slice(0,3).join('、')}${failed.length > 3 ? ' 等' : ''}`);
  }
  if (skipped.length) summary.push(...skipped);
  error(summary.join('；'));
}
function hasDraggedFiles(dataTransfer) {
  if (!dataTransfer) return false;
  if (dataTransfer.items?.length) {
    for (const item of dataTransfer.items) if (item.kind === 'file') return true;
  }
  return [...(dataTransfer.types || [])].includes('Files');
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
    ? [`暂不支持直接上传文件夹（${directories.slice(0,2).join('、')}${directories.length > 2 ? ' 等' : ''}），请拖入具体文件或压缩包`]
    : [];
  if (!files.length) { if (warnings.length) error(warnings.join('；')); return; }
  uploadFiles(files, warnings);
});
window.addEventListener('dragend', resetDrag);
window.addEventListener('blur', resetDrag);
$('file-input').onchange = () => { const files = [...($('file-input').files || [])]; $('file-input').value = ''; uploadFiles(files); };
$('image-input').onchange = () => { const files = [...($('image-input').files || [])]; $('image-input').value = ''; uploadFiles(files); };
$('new-messages').onclick=bottom;
timeline.addEventListener('scroll',()=>{if(timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight<90)$('new-messages').hidden=true;});
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
resize(); start();
