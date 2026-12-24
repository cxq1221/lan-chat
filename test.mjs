import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

test('identities, live delivery, presence, pagination, retention and restart persistence', {timeout:20000}, async () => {
  const dir = mkdtempSync(join(tmpdir(),'lan-chat-test-'));
  let child, base; const connections=[];
  async function start() {
    child=spawn(process.execPath,['server.mjs'],{cwd:import.meta.dirname,env:{...process.env,PORT:'0',DATA_DIR:dir,MIN_FREE_DISK_GB:'0'},stdio:['ignore','pipe','pipe']});
    base=await new Promise((resolve,reject)=>{child.stdout.on('data',chunk=>{const match=chunk.toString().match(/http:\/\/localhost:\d+/);if(match)resolve(match[0]);});child.once('error',reject);child.once('exit',code=>reject(new Error('Server exited '+code)));});
  }
  async function stop(){if(child?.exitCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await exited;}}
  async function identity(cookie){const res=await fetch(base+'/api/me',{headers:cookie?{Cookie:cookie}:{}});return {user:await res.json(),cookie:res.headers.get('set-cookie')?.split(';')[0]||cookie};}
  async function stream(cookie){
    const controller=new AbortController();connections.push(controller);
    const response=await fetch(base+'/api/events',{headers:{Cookie:cookie},signal:controller.signal});
    const events=[];const reader=response.body.getReader();let buffer='';
    (async()=>{try{while(true){const {value,done}=await reader.read();if(done)break;buffer+=new TextDecoder().decode(value);let end;while((end=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);const type=/event: (.*)/.exec(frame)?.[1],raw=/data: (.*)/.exec(frame)?.[1];if(type&&raw)events.push({type,data:JSON.parse(raw)});}}}catch{}})();
    return {events,controller};
  }
  async function until(fn){for(let n=0;n<100;n++){if(fn())return;await new Promise(r=>setTimeout(r,20));}assert.fail('Timed out waiting for live event');}
  async function post(cookie,text,extra={}) {return fetch(base+'/api/messages',{method:'POST',headers:{Cookie:cookie,'Content-Type':'application/json',...extra},body:JSON.stringify({text})});}
  try {
    await start();const a=await identity(), b=await identity();
    assert.notEqual(a.user.id,b.user.id);assert.deepEqual((await identity(a.cookie)).user,a.user);
    const sa=await stream(a.cookie), sb=await stream(b.cookie), sa2=await stream(a.cookie);
    await until(()=>sa.events.some(e=>e.type==='presence'&&e.data.count===2&&e.data.members?.find(m=>m.id===a.user.id)?.tabs===2));
    const latestPresence = sa.events.filter(e=>e.type==='presence').at(-1).data;
    assert.equal(latestPresence.count,2);
    assert.equal(latestPresence.members.length,2);
    assert.equal(latestPresence.members.find(m=>m.id===a.user.id)?.tabs,2);
    const presenceApi = await (await fetch(base+'/api/presence')).json();
    assert.equal(presenceApi.count,2);
    assert.equal(presenceApi.members.length,2);
    const msg=await (await post(a.cookie,'你好\n<script>alert(1)</script>')).json();
    await until(()=>sb.events.some(e=>e.type==='message'&&e.data.id===msg.id));
    assert.equal(msg.userId,a.user.id);assert.equal(msg.text,'你好\n<script>alert(1)</script>');
    const payload=Buffer.from([0,1,2,255,10,20]);
    const fileResponse=await fetch(base+'/api/files',{method:'POST',headers:{Cookie:a.cookie,Origin:base,'Content-Type':'application/octet-stream','X-File-Name':encodeURIComponent('任意文件.sh')},body:payload});
    assert.equal(fileResponse.status,201);
    const fileMessage=await fileResponse.json();
    assert.equal(fileMessage.fileName,'任意文件.sh');assert.equal(fileMessage.fileSize,payload.length);
    await until(()=>sb.events.some(e=>e.type==='message'&&e.data.fileId===fileMessage.fileId));
    const download=await fetch(base+'/api/files/'+fileMessage.fileId);
    assert.equal(download.status,200);assert.equal(download.headers.get('content-type'),'application/octet-stream');
    assert.match(download.headers.get('content-disposition'),/attachment/);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()),payload);
    // Empty (0-byte) file and multi-chunk binary file upload
    const emptyRes=await fetch(base+'/api/files',{method:'POST',headers:{Cookie:a.cookie,Origin:base,'Content-Type':'application/octet-stream','X-File-Name':encodeURIComponent('empty.dat')},body:Buffer.alloc(0)});
    assert.equal(emptyRes.status,201);
    const emptyMsg=await emptyRes.json();
    assert.equal(emptyMsg.fileSize,0);
    assert.equal((await (await fetch(base+'/api/files/'+emptyMsg.fileId)).arrayBuffer()).byteLength,0);
    const multiChunk=Buffer.alloc(256*1024,0xab);
    const multiRes=await fetch(base+'/api/files',{method:'POST',headers:{Cookie:a.cookie,Origin:base,'Content-Type':'application/octet-stream; charset=binary','X-File-Name':encodeURIComponent('无后缀文件')},body:multiChunk});
    assert.equal(multiRes.status,201);
    const multiMsg=await multiRes.json();
    assert.equal(multiMsg.fileSize,multiChunk.length);
    assert.deepEqual(Buffer.from(await (await fetch(base+'/api/files/'+multiMsg.fileId)).arrayBuffer()),multiChunk);
    const html=await (await fetch(base+'/')).text();
    assert.match(html,/id="drop-overlay"/);
    assert.match(html,/id="transfer-queue"/);
    assert.match(html,/id="media-lightbox"/);
    assert.match(html,/id="files-view"/);
    assert.match(html,/id="members-popover"/);
    assert.match(html,/id="image-input"[^>]*accept="image\/\*"/);
    const js=await (await fetch(base+'/app.js')).text();
    assert.match(js,/addEventListener\('drop'/);
    assert.match(js,/formatSpeed/);
    const filesJs=await (await fetch(base+'/files.js')).text();
    assert.match(filesJs,/createFileManager/);
    assert.equal((await fetch(base+'/api/files/00000000-0000-4000-8000-000000000000')).status,404);
    const tooLargeStatus=await new Promise((resolve,reject)=>{
      const socket=connect(Number(new URL(base).port),'127.0.0.1');let response='';
      socket.once('error',reject);socket.on('data',chunk=>{response+=chunk;const code=/^HTTP\/1\.1 (\d+)/.exec(response)?.[1];if(code){resolve(Number(code));socket.destroy();}});
      socket.once('connect',()=>socket.write('POST /api/files HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nX-File-Name: oversized.bin\r\nContent-Length: 838860801\r\nConnection: close\r\n\r\n'));
    });
    assert.equal(tooLargeStatus,413);
    assert.equal((await post(a.cookie,'  ')).status,400);
    assert.equal((await post(a.cookie,'x'.repeat(4001))).status,400);
    assert.equal((await post(a.cookie,'blocked',{Origin:'http://unrelated.invalid'})).status,403);
    for(let n=0;n<105;n++)assert.equal((await post(a.cookie,'分页消息 '+n)).status,201);
    const page=await (await fetch(base+'/api/messages')).json();assert.equal(page.messages.length,100);assert.equal(page.hasMore,true);
    const older=await (await fetch(base+'/api/messages?before='+page.messages[0].id)).json();assert.equal(older.messages.length,9);assert.equal(older.hasMore,false);assert.equal(new Set([...page.messages,...older.messages].map(m=>m.id)).size,109);
    sb.controller.abort();await until(()=>sa.events.filter(e=>e.type==='presence').at(-1)?.data.count===1);
    for(const c of connections)c.abort();await stop();
    const db=new DatabaseSync(join(dir,'chat.sqlite'));
    db.prepare('INSERT INTO messages (userId,text,createdAt) VALUES (?,?,?)').run(a.user.id,'expired',Date.now()-61*86400000);
    db.prepare('UPDATE messages SET createdAt=? WHERE id=?').run(Date.now()-61*86400000,fileMessage.id);
    db.close();
    await start();assert.deepEqual((await identity(a.cookie)).user,a.user);
    const retained=await(await fetch(base+'/api/messages')).json();assert.equal(retained.messages.length,100);assert.equal(retained.messages.at(-1).text,'分页消息 104');
    const check=new DatabaseSync(join(dir,'chat.sqlite'));assert.equal(check.prepare('SELECT count(*) AS n FROM messages WHERE text=?').get('expired').n,0);check.close();
    assert.equal(existsSync(join(dir,'files',fileMessage.fileId)),false);
    assert.equal((await fetch(base+'/api/files/'+fileMessage.fileId)).status,404);
  } finally {for(const c of connections)c.abort();await stop();rmSync(dir,{recursive:true,force:true});}
});

test('inline media range streaming, folders, file management and batch operations', {timeout:20000}, async () => {
  const dir = mkdtempSync(join(tmpdir(),'lan-chat-fm-'));
  let child, base;
  async function start() {
    child=spawn(process.execPath,['server.mjs'],{cwd:import.meta.dirname,env:{...process.env,PORT:'0',DATA_DIR:dir,MIN_FREE_DISK_GB:'0'},stdio:['ignore','pipe','pipe']});
    base=await new Promise((resolve,reject)=>{child.stdout.on('data',chunk=>{const match=chunk.toString().match(/http:\/\/localhost:\d+/);if(match)resolve(match[0]);});child.once('error',reject);child.once('exit',code=>reject(new Error('Server exited '+code)));});
  }
  async function stop(){if(child?.exitCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await exited;}}
  try {
    await start();
    const meRes = await fetch(base+'/api/me');
    const cookie = meRes.headers.get('set-cookie').split(';')[0];
    const jsonHeaders = { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' };

    // 1. Default folder exists and cannot be deleted
    const initFolders = (await (await fetch(base+'/api/folders')).json()).folders;
    assert.equal(initFolders.length, 1);
    assert.equal(initFolders[0].id, 'default');
    assert.equal(initFolders[0].isDefault, true);
    assert.equal((await fetch(base+'/api/folders/default', { method: 'DELETE', headers: { Cookie: cookie, Origin: base } })).status, 400);

    // 2. Pre-create folder, reject duplicate, rename folder
    const createRes = await fetch(base+'/api/folders', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ name: '设计稿' }) });
    assert.equal(createRes.status, 201);
    const folder = await createRes.json();
    assert.equal(folder.name, '设计稿');
    assert.equal((await fetch(base+'/api/folders', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ name: '设计稿' }) })).status, 409);
    const renFolderRes = await fetch(base+'/api/folders/'+folder.id, { method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ name: '视觉素材' }) });
    assert.equal(renFolderRes.status, 200);
    assert.equal((await renFolderRes.json()).name, '视觉素材');

    // 3. Upload image into custom folder, video into default, svg for XSS check
    const pngData = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1,2,3,4]);
    const imgUp = await fetch(base+'/api/files', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('banner.png'), 'X-Folder-Id': folder.id },
      body: pngData
    });
    assert.equal(imgUp.status, 201);
    const imgMsg = await imgUp.json();
    assert.equal(imgMsg.folderId, folder.id);

    const videoData = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
    const vidUp = await fetch(base+'/api/files', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('clip.mp4') },
      body: videoData
    });
    assert.equal(vidUp.status, 201);
    const vidMsg = await vidUp.json();
    assert.equal(vidMsg.folderId, 'default');

    const svgUp = await fetch(base+'/api/files', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('xss.svg'), 'X-Folder-Id': 'nonexistent' },
      body: Buffer.from('<svg></svg>')
    });
    assert.equal(svgUp.status, 201);
    const svgMsg = await svgUp.json();
    assert.equal(svgMsg.folderId, 'default');

    // 4. Inline media & Range streaming + SVG attachment enforcement
    const imgInline = await fetch(base+'/api/files/'+imgMsg.fileId+'?inline=1');
    assert.equal(imgInline.status, 200);
    assert.equal(imgInline.headers.get('content-type'), 'image/png');
    assert.match(imgInline.headers.get('content-disposition'), /^inline/);

    const vidRange = await fetch(base+'/api/files/'+vidMsg.fileId+'?inline=1', { headers: { Range: 'bytes=10-19' } });
    assert.equal(vidRange.status, 206);
    assert.equal(vidRange.headers.get('content-type'), 'video/mp4');
    assert.equal(vidRange.headers.get('content-range'), `bytes 10-19/${videoData.length}`);
    assert.equal(await vidRange.text(), 'abcdefghij');

    const badRange = await fetch(base+'/api/files/'+vidMsg.fileId+'?inline=1', { headers: { Range: 'bytes=999-1000' } });
    assert.equal(badRange.status, 416);

    const svgInline = await fetch(base+'/api/files/'+svgMsg.fileId+'?inline=1');
    assert.equal(svgInline.status, 200);
    assert.equal(svgInline.headers.get('content-type'), 'application/octet-stream');
    assert.match(svgInline.headers.get('content-disposition'), /^attachment/);

    // 5. Rename, star, tag, and move single file
    const patchRes = await fetch(base+'/api/files/'+imgMsg.fileId, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ fileName: 'hero.png', starred: true, tags: ['重要', '重要', '首页'], folderId: 'default' })
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.fileName, 'hero.png');
    assert.equal(patched.starred, true);
    assert.deepEqual(patched.tags, ['重要', '首页']);
    assert.equal(patched.folderId, 'default');

    // 6. Batch move, tag, star, delete
    const batchMove = await fetch(base+'/api/files/batch', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ action: 'move', fileIds: [imgMsg.fileId, vidMsg.fileId], folderId: folder.id })
    });
    assert.equal(batchMove.status, 200);
    assert.equal((await batchMove.json()).affected, 2);

    const batchTag = await fetch(base+'/api/files/batch', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ action: 'tag', fileIds: [imgMsg.fileId, vidMsg.fileId], tag: '待评审' })
    });
    assert.equal(batchTag.status, 200);

    const listed = await (await fetch(base+'/api/files')).json();
    assert.equal(listed.files.length, 3);
    const listedVid = listed.files.find(f => f.fileId === vidMsg.fileId);
    assert.equal(listedVid.folderId, folder.id);
    assert.deepEqual(listedVid.tags, ['待评审']);

    // 7. Deleting custom folder moves its files safely back to default
    const delFolder = await fetch(base+'/api/folders/'+folder.id, { method: 'DELETE', headers: { Cookie: cookie, Origin: base } });
    assert.equal(delFolder.status, 200);
    assert.equal((await delFolder.json()).movedCount, 2);
    const afterFolderDel = await (await fetch(base+'/api/files')).json();
    assert.equal(afterFolderDel.folders.length, 1);
    assert.ok(afterFolderDel.files.every(f => f.folderId === 'default'));

    // 8. Delete single file + batch delete
    const delOne = await fetch(base+'/api/files/'+svgMsg.fileId, { method: 'DELETE', headers: { Cookie: cookie, Origin: base } });
    assert.equal(delOne.status, 200);
    assert.equal((await fetch(base+'/api/files/'+svgMsg.fileId)).status, 404);

    const batchDel = await fetch(base+'/api/files/batch', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ action: 'delete', fileIds: [imgMsg.fileId, vidMsg.fileId] })
    });
    assert.equal(batchDel.status, 200);
    assert.equal((await (await fetch(base+'/api/files')).json()).files.length, 0);
  } finally {await stop();rmSync(dir,{recursive:true,force:true});}
});

test('60-day retention and low-disk (<80GB) oldest-batch auto cleanup', {timeout:20000}, async () => {
  const { startChatServer } = await import('./server.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'lan-chat-disk-'));
  let simulatedFree = 100 * 1024 ** 3; // 100 GB initially
  let service;
  try {
    service = await startChatServer({
      port: 0,
      dataDir: dir,
      minFreeDiskBytes: 80 * 1024 ** 3,
      diskCleanupBatchSize: 2,
      getFreeDiskBytes: () => simulatedFree
    });
    const base = `http://127.0.0.1:${service.port}`;
    const health = await (await fetch(base + '/api/health')).json();
    assert.equal(health.storage.retentionDays, 60);
    assert.equal(health.storage.minFreeDiskBytes, 80 * 1024 ** 3);

    const meRes = await fetch(base + '/api/me');
    const cookie = meRes.headers.get('set-cookie').split(';')[0];
    const uploaded = [];
    for (let i = 1; i <= 5; i++) {
      const res = await fetch(base + '/api/files', {
        method: 'POST',
        headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/octet-stream', 'X-File-Name': `file-${i}.bin` },
        body: Buffer.alloc(1024, i)
      });
      assert.equal(res.status, 201);
      uploaded.push(await res.json());
    }

    // Backdate file-1 to 61 days ago (expired) and file-2 to 30 days ago (retained)
    const db = new DatabaseSync(join(dir, 'chat.sqlite'));
    db.prepare('UPDATE messages SET createdAt=? WHERE id=?').run(Date.now() - 61 * 86400_000, uploaded[0].id);
    db.prepare('UPDATE messages SET createdAt=? WHERE id=?').run(Date.now() - 30 * 86400_000, uploaded[1].id);
    db.prepare('UPDATE messages SET createdAt=? WHERE id=?').run(Date.now() - 20 * 86400_000, uploaded[2].id);
    db.prepare('UPDATE messages SET createdAt=? WHERE id=?').run(Date.now() - 10 * 86400_000, uploaded[3].id);
    db.close();

    service.clean();
    assert.equal((await fetch(base + '/api/files/' + uploaded[0].fileId)).status, 404, '61-day file should be purged');
    assert.equal((await fetch(base + '/api/files/' + uploaded[1].fileId)).status, 200, '30-day file should be kept');

    // Simulate remaining disk space dropping below 80 GB -> should delete oldest batch (file-2 & file-3), then stop once space recovers
    let calls = 0;
    const origFree = simulatedFree;
    void origFree;
    await service.close();
    service = await startChatServer({
      port: 0,
      dataDir: dir,
      minFreeDiskBytes: 80 * 1024 ** 3,
      diskCleanupBatchSize: 2,
      getFreeDiskBytes: () => (calls++ === 0 ? 75 * 1024 ** 3 : 82 * 1024 ** 3)
    });
    const base2 = `http://127.0.0.1:${service.port}`;
    // Startup clean() already ran with calls=0 (75GB -> deletes batch of 2 oldest: file-2 & file-3, then calls=1 -> 82GB -> stops)
    assert.equal((await fetch(base2 + '/api/files/' + uploaded[1].fileId)).status, 404, 'oldest file-2 should be evicted');
    assert.equal((await fetch(base2 + '/api/files/' + uploaded[2].fileId)).status, 404, 'second oldest file-3 should be evicted');
    assert.equal((await fetch(base2 + '/api/files/' + uploaded[3].fileId)).status, 200, 'newer file-4 should remain');
    assert.equal((await fetch(base2 + '/api/files/' + uploaded[4].fileId)).status, 200, 'newest file-5 should remain');
    const remaining = (await (await fetch(base2 + '/api/files')).json()).files;
    assert.equal(remaining.length, 2);
  } finally {
    await service?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
