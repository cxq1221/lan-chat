const { app, BrowserWindow, Tray, Menu, nativeImage, clipboard, shell, dialog } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { homedir } = require('node:os');

const smoke = process.argv.includes('--smoke-test');
let win, tray, service, room, mode = 'starting', quitting = false, failure = '', discovery;
app.setName('同频');

if (!smoke && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(async () => {
    if (smoke) {
      try { await require('./smoke.cjs').run(); app.exit(0); }
      catch (error) { console.error(error); app.exit(1); }
      return;
    }
    Menu.setApplicationMenu(null);
    discovery = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'discovery.mjs')).href);
    const ready = await initialize();
    if (!ready) {
      dialog.showErrorBox('同频启动失败', failure || '未能找到或启动聊天室');
      app.quit();
      return;
    }
    await createWindow();
  }).catch(error => { console.error(error); app.exit(1); });
}

async function initialize() {
  try {
    const [localRooms, discovered] = await Promise.all([
      discovery.discoverLocalRooms({ timeoutMs: 450 }),
      discovery.discoverLanRooms({ timeoutMs: 1400 })
    ]);
    for (const warning of discovered.warnings) console.warn('mDNS 发现警告：' + warning);
    const rooms = mergeRooms(localRooms, discovered.rooms);
    if (!rooms.length) {
      if (!await startLocalService()) return false;
      await resolveStartupRace();
      return !!room;
    }
    if (rooms.length === 1) attachRoom(rooms[0]);
    else if (!await chooseExistingRoom(rooms)) return false;
    return !!room;
  } catch (error) {
    failure = '发现聊天室失败：' + error.message;
    return false;
  }
}

function mergeRooms(localRooms, lanRooms) {
  const rooms = new Map();
  for (const candidate of [...localRooms, ...lanRooms]) {
    const existing = rooms.get(candidate.roomId);
    if (!existing) {
      rooms.set(candidate.roomId, { ...candidate, addresses: [...candidate.addresses] });
      continue;
    }
    existing.addresses = [...new Set([...existing.addresses, ...candidate.addresses])];
    if (candidate.source === 'local') Object.assign(existing, candidate, { addresses: existing.addresses });
  }
  return [...rooms.values()];
}

function attachRoom(candidate) {
  mode = 'client';
  room = {
    ...candidate,
    origin: new URL(candidate.origin).origin,
    addresses: candidate.addresses?.length ? [...new Set(candidate.addresses)] : [candidate.origin]
  };
  console.log(`已加入聊天室：${room.name} (${room.origin})`);
}

async function chooseExistingRoom(candidates) {
  const choices = candidates.slice(0, 8);
  const labels = choices.map(candidate => `${candidate.name} · ${candidate.host}:${candidate.port}`);
  const buttons = [...labels, '新建独立聊天室', '取消'];
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: '选择聊天室',
    message: '发现多个同频聊天室',
    detail: '请选择要加入的聊天室。已有聊天室会继续运行；只有选择“新建独立聊天室”才会在本机启动新服务。',
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1
  });
  if (response < choices.length) {
    attachRoom(choices[response]);
    return true;
  }
  if (response === choices.length) return startLocalService();
  return false;
}

async function startLocalService() {
  try {
    const { startChatServer } = await import(pathToFileURL(path.join(__dirname, '..', 'server.mjs')).href);
    const next = await startChatServer({
      port: 81,
      fallback: true,
      dataDir: path.join(app.getPath('userData'), 'server-data'),
      saveDir: process.env.SAVE_DIR || path.join(homedir(), 'Pictures', '手机传图')
    });
    if (service) await service.close();
    service = next;
    mode = 'server';
    room = {
      roomId: next.roomId,
      instanceId: next.instanceId,
      name: next.name,
      host: next.host,
      port: next.port,
      origin: `http://127.0.0.1:${next.port}`,
      addresses: discovery.lanAddresses(next.port),
      source: 'local'
    };
    console.log(`本机服务已启动：http://localhost:${next.port}`);
    failure = '';
    return true;
  } catch (error) {
    failure = '服务启动失败：' + error.message;
    return false;
  }
}

async function resolveStartupRace() {
  if (mode !== 'server' || !room) return;
  const discovered = await discovery.discoverLanRooms({
    timeoutMs: 900,
    probeTimeoutMs: 500,
    excludeInstanceId: room.instanceId
  });
  const lower = discovered.rooms
    .filter(candidate => candidate.roomId !== room.roomId && candidate.roomId < room.roomId)
    .sort((a, b) => a.roomId.localeCompare(b.roomId));
  if (!lower.length) return;
  const previous = service;
  service = null;
  attachRoom(lower[0]);
  await previous?.close();
  console.log('同时启动仲裁完成，已切换到已有聊天室');
}

async function createWindow() {
  if (!room) return;
  if (!win) {
    win = new BrowserWindow({
      width: 1120,
      height: 780,
      minWidth: 680,
      minHeight: 560,
      title: '同频 · 公共聊天室',
      backgroundColor: '#f3f6ef',
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
    });
    win.webContents.on('will-navigate', (event, url) => {
      try {
        if (new URL(url).origin !== room?.origin) event.preventDefault();
      } catch { event.preventDefault(); }
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.on('close', event => { if (!quitting) { event.preventDefault(); win.hide(); } });
    createTray();
  }
  refreshTray();
  await loadRoom();
}

async function loadRoom() {
  if (!win || !room) return;
  try {
    await win.loadURL(chatURL());
    win.show();
  } catch (error) {
    if (error.code !== 'ERR_ABORTED') console.error('加载聊天室失败', error);
  }
}

function chatURL() {
  const url = new URL(room.origin + '/');
  for (const address of room.addresses) url.searchParams.append('lan', address);
  url.searchParams.set('desktop', '1');
  url.searchParams.set('role', mode);
  url.searchParams.set('room', room.name);
  return url.href;
}

function shareURL() {
  return room?.addresses?.[0] || room?.origin;
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 22, height: 22 });
  tray = new Tray(icon);
  tray.on('click', showWindow);
  refreshTray();
}

function refreshTray() {
  if (!tray || !room) return;
  const addresses = room.addresses || [];
  const addressItems = addresses.map(address => ({ label: address, click: () => clipboard.writeText(address) }));
  const items = [
    { label: '显示聊天室', click: showWindow },
    { label: mode === 'client' ? `已加入：${room.name}` : `本机服务：localhost:${room.port}`, enabled: false },
    { label: '复制局域网地址', submenu: addressItems.length ? addressItems : [{ label: '尚未检测到局域网地址', enabled: false }] },
    { label: '在浏览器中打开', click: () => shareURL() && shell.openExternal(shareURL()) },
    { type: 'separator' }
  ];
  if (mode === 'client') items.push({ label: '新建独立聊天室', click: createIndependentRoom });
  items.push(
    { label: '从剪贴板连接聊天室', click: connectFromClipboard },
    { type: 'separator' },
    { label: mode === 'client' ? '退出客户端' : '退出并停止服务', click: () => app.quit() }
  );
  tray.setToolTip(mode === 'client' ? `同频 · 已加入 ${room.name}` : `同频 · 服务运行中 :${room.port}`);
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

async function createIndependentRoom() {
  if (mode === 'server') return showWindow();
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: '新建独立聊天室',
    message: '要在这台电脑启动新的聊天室吗？',
    detail: '当前客户端会切换到新聊天室，原聊天室和其中的数据仍会保留。',
    buttons: ['启动新聊天室', '取消'],
    defaultId: 1,
    cancelId: 1
  });
  if (response !== 0) return;
  if (!await startLocalService()) {
    dialog.showErrorBox('启动失败', failure);
    return;
  }
  await loadRoom();
  refreshTray();
}

async function connectFromClipboard() {
  const text = clipboard.readText().trim();
  const origin = discovery.normalizeBaseUrl(text);
  if (!origin) {
    dialog.showErrorBox('地址无效', '剪贴板中没有有效的 HTTP 聊天室地址。');
    return;
  }
  const parsed = new URL(origin);
  const source = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname) ? 'local' : 'lan';
  const next = await discovery.probeRoom(origin, { source, timeoutMs: 1200 });
  if (!next) {
    dialog.showErrorBox('无法连接', '该地址不是兼容的同频聊天室，或当前网络无法访问。');
    return;
  }
  if (mode === 'server' && next.roomId !== room?.roomId) {
    const { response } = await dialog.showMessageBox({
      type: 'question',
      title: '加入其他聊天室',
      message: '要停止本机服务并加入这个聊天室吗？',
      detail: `${next.name}\n${next.host}:${next.port}\n\n本机聊天室的数据会保留，但当前服务将停止。`,
      buttons: ['停止本机服务并加入', '取消'],
      defaultId: 1,
      cancelId: 1
    });
    if (response !== 0) return;
    const previous = service;
    service = null;
    attachRoom(next);
    await previous?.close();
  } else {
    attachRoom(next);
  }
  await loadRoom();
  refreshTray();
}

function showWindow() {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

app.on('activate', showWindow);
app.on('window-all-closed', () => {});
app.on('before-quit', event => {
  if (quitting || smoke) return;
  event.preventDefault();
  quitting = true;
  Promise.resolve(service?.close()).finally(() => {
    tray?.destroy();
    app.quit();
  });
});
