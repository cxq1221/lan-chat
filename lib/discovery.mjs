import Bonjour from 'bonjour-service';
import { isIP } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';

export const PRODUCT = 'lan-chat';
export const PROTOCOL = 1;
export const SERVICE_TYPE = 'lanchat';
const UUID = /^[a-f0-9-]{36}$/;

export function lanAddresses(port) {
  const addresses = [];
  for (const nets of Object.values(networkInterfaces())) {
    for (const net of nets || []) {
      if (net.family === 'IPv4' && !net.internal) addresses.push(`http://${net.address}:${port}`);
    }
  }
  return [...new Set(addresses)];
}

export function isPrivateHost(host) {
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  const family = isIP(host);
  if (family === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 10 || a === 127
      || (a === 192 && b === 168)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127);
  }
  if (family === 6) {
    const value = host.toLowerCase();
    return value.startsWith('fe8') || value.startsWith('fe9') || value.startsWith('fea')
      || value.startsWith('feb') || value.startsWith('fc') || value.startsWith('fd');
  }
  return false;
}

export function normalizeBaseUrl(value) {
  let text = String(value || '').trim();
  if (!text) return null;
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(text)) text = 'http://' + text;
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' || !url.hostname) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function hostUrl(host, port) {
  return `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

async function getJSON(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'error',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function probeRoom(baseUrl, options = {}) {
  const origin = normalizeBaseUrl(baseUrl);
  if (!origin) return null;
  const parsed = new URL(origin);
  if (options.source === 'lan' && !isPrivateHost(parsed.hostname)) return null;
  const data = await getJSON(origin + '/api/health', options.timeoutMs || 700);
  if (!data || data.product !== PRODUCT || data.protocol !== PROTOCOL) return null;
  if (!UUID.test(String(data.roomId || '')) || !UUID.test(String(data.instanceId || ''))) return null;
  const port = Number(data.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 80) : `同频 · ${hostname()}`;
  return {
    roomId: data.roomId,
    instanceId: data.instanceId,
    name,
    host: typeof data.host === 'string' ? data.host.slice(0, 120) : hostname(),
    port,
    origin,
    addresses: options.source === 'local' ? lanAddresses(port) : [origin],
    source: options.source || 'lan'
  };
}

export async function discoverLocalRooms(options = {}) {
  const ports = [...new Set(options.ports || [81, 8787])];
  const rooms = await Promise.all(ports.map(port =>
    probeRoom(`http://127.0.0.1:${port}`, { timeoutMs: options.timeoutMs || 500, source: 'local' })
  ));
  return rooms.filter(Boolean);
}

export async function discoverLanRooms(options = {}) {
  const warnings = [];
  let bonjour;
  let browser;
  try {
    bonjour = new Bonjour({}, error => warnings.push(String(error?.message || error)));
    browser = bonjour.find({ type: SERVICE_TYPE, protocol: 'tcp' });
  } catch (error) {
    warnings.push(String(error?.message || error));
    try { bonjour?.destroy(); } catch {}
    return { rooms: [], warnings };
  }

  await new Promise(resolve => setTimeout(resolve, options.timeoutMs || 1400));
  try {
    const advertised = browser.services || [];
    const candidates = new Map();
    for (const service of advertised) {
      const txt = service.txt || {};
      if (txt.product !== PRODUCT || String(txt.protocol) !== String(PROTOCOL)) continue;
      if (options.excludeInstanceId && txt.instanceId === options.excludeInstanceId) continue;
      const roomId = String(txt.roomId || '');
      if (!UUID.test(roomId) || candidates.has(roomId)) continue;
      const addresses = [...new Set((service.addresses || []).filter(address => isPrivateHost(address)))];
      if (!addresses.length) continue;
      candidates.set(roomId, { service, addresses, txt });
    }

    const probes = [...candidates.values()].map(async ({ service, addresses, txt }) => {
      for (const address of addresses.slice(0, 4)) {
        const room = await probeRoom(hostUrl(address, service.port), {
          timeoutMs: options.probeTimeoutMs || 650,
          source: 'lan'
        });
        if (!room || room.roomId !== txt.roomId) continue;
        room.addresses = [...new Set([
          ...addresses.map(address => hostUrl(address, service.port)),
          ...room.addresses
        ])];
        if (typeof txt.name === 'string' && txt.name.trim()) room.name = txt.name.trim().slice(0, 80);
        return room;
      }
      return null;
    });
    const rooms = (await Promise.all(probes)).filter(Boolean);
    return { rooms, warnings };
  } finally {
    try { browser?.stop(); } catch {}
    try {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 300);
        try { bonjour.destroy(() => { clearTimeout(timer); resolve(); }); }
        catch { clearTimeout(timer); resolve(); }
      });
    } catch {}
  }
}

export async function publishRoom(options) {
  const bonjour = new Bonjour({}, error => console.warn('mDNS 广播错误：' + (error?.message || error)));
  // bonjour-service publishes its own A/AAAA records. Reusing the system
  // hostname makes macOS mDNSResponder treat the app as a hostname conflict
  // and rename joey.local to joey-2.local, joey-3.local, and so on.
  const serviceHost = `lanchat-${options.roomId.replaceAll('-', '').slice(0, 16)}.local`;
  const service = bonjour.publish({
    name: `同频 · ${options.host} · ${options.roomId.slice(0, 4)}`,
    type: SERVICE_TYPE,
    protocol: 'tcp',
    host: serviceHost,
    port: options.port,
    probe: false,
    txt: {
      product: PRODUCT,
      protocol: String(PROTOCOL),
      roomId: options.roomId,
      instanceId: options.instanceId,
      host: options.host,
      name: options.name,
      version: options.version || ''
    }
  });
  let stopped;
  return {
    service,
    stop() {
      if (stopped) return stopped;
      stopped = new Promise(resolve => {
        const timer = setTimeout(resolve, 500);
        try {
          bonjour.unpublishAll(() => {
            try { bonjour.destroy(() => { clearTimeout(timer); resolve(); }); }
            catch { clearTimeout(timer); resolve(); }
          });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
      return stopped;
    }
  };
}
