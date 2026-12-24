const PRESET_TAGS = ['重要', '常用', '素材', '待处理', '归档'];
const DOC_RE = /\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|rtf|pages|numbers|key|json|ya?ml|xml|log)$/i;
const ARCHIVE_RE = /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|dmg|iso|apk|ipa|exe|pkg)$/i;

export function fileCategory(fileName, mediaKind) {
  const kind = mediaKind(fileName);
  if (kind === 'image') return 'image';
  if (kind === 'video') return 'video';
  if (DOC_RE.test(fileName || '')) return 'doc';
  if (ARCHIVE_RE.test(fileName || '')) return 'archive';
  return 'other';
}

function categoryGlyph(cat) {
  if (cat === 'doc') return '📄';
  if (cat === 'archive') return '📦';
  if (cat === 'image') return '🖼';
  if (cat === 'video') return '🎬';
  return '📎';
}

export function createFileManager(deps) {
  const {
    $, api, fileSize, mediaKind, fileInlineUrl, formatMessageTime,
    enqueueUploads, enqueueDownload, openLightboxWithMessage,
    onFoldersChanged, onFileMutated, onFileDeleted, onFileCountChanged
  } = deps;

  let folders = [{ id: 'default', name: '默认文件夹', isDefault: true, fileCount: 0, totalSize: 0 }];
  let files = [];
  let storageInfo = null;
  let scope = 'all'; // 'all' | 'starred' | folderId
  let typeFilter = 'all';
  let tagFilter = '';
  let searchText = '';
  let sortBy = 'newest';
  let viewMode = 'list';
  const selectedIds = new Set();

  // DOM refs
  const folderListEl = $('fm-folder-list');
  const tagListEl = $('fm-tag-list');
  const fileListEl = $('fm-file-list');
  const emptyEl = $('fm-empty');
  const titleEl = $('fm-current-title');
  const statsEl = $('fm-current-stats');
  const batchBarEl = $('fm-batch-bar');
  const batchCountEl = $('fm-batch-count');
  const searchInput = $('fm-search');
  const sortSelect = $('fm-sort');
  const viewListBtn = $('fm-view-list');
  const viewGridBtn = $('fm-view-grid');
  const typeTabsEl = $('fm-type-tabs');
  const uploadHereBtn = $('fm-upload-here');
  const uploadImageBtn = $('fm-upload-image');
  const uploadInput = $('fm-file-input');
  const uploadImageInput = $('fm-image-input');
  const newFolderBtn = $('fm-new-folder');

  // Modal DOM refs
  const modal = $('app-modal');
  const modalTitle = $('modal-title');
  const modalBody = $('modal-body');
  const modalError = $('modal-error');
  const modalConfirm = $('modal-confirm');
  const modalCancel = $('modal-cancel');
  let modalCloser = null;

  function closeModal() {
    modal.hidden = true;
    modalBody.replaceChildren();
    modalError.textContent = '';
    modalError.hidden = true;
    modalConfirm.classList.remove('danger');
    modalConfirm.disabled = false;
    modalCloser = null;
  }

  modalCancel.onclick = () => closeModal();
  modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });
  window.addEventListener('keydown', e => {
    if (!modal.hidden && e.key === 'Escape') { e.preventDefault(); closeModal(); }
  });

  function openModal({ title, confirmText = '确定', danger = false, renderBody, onConfirm }) {
    modalTitle.textContent = title;
    modalConfirm.textContent = confirmText;
    modalConfirm.classList.toggle('danger', Boolean(danger));
    modalError.textContent = '';
    modalError.hidden = true;
    modalBody.replaceChildren();
    const state = renderBody(modalBody) || {};
    modal.hidden = false;
    const submit = async () => {
      modalError.textContent = '';
      modalError.hidden = true;
      modalConfirm.disabled = true;
      try {
        const ok = await onConfirm(state);
        if (ok !== false) closeModal();
        else modalConfirm.disabled = false;
      } catch (err) {
        modalError.textContent = err?.message || '操作失败，请重试';
        modalError.hidden = false;
        modalConfirm.disabled = false;
      }
    };
    modalConfirm.onclick = submit;
    modalCloser = submit;
    state.onEnter = submit;
    if (state.focusEl) setTimeout(() => { state.focusEl.focus(); state.focusEl.select?.(); }, 10);
  }

  function getFolderName(folderId) {
    const f = folders.find(item => item.id === (folderId || 'default'));
    return f ? f.name : '默认文件夹';
  }

  function getActiveFolderForUpload(fallbackFolderId = 'default') {
    if (scope !== 'all' && scope !== 'starred' && folders.some(f => f.id === scope)) {
      return scope;
    }
    return folders.some(f => f.id === fallbackFolderId) ? fallbackFolderId : 'default';
  }

  function filteredFiles() {
    const q = searchText.trim().toLowerCase();
    return files
      .filter(f => {
        if (scope === 'starred' && !f.starred) return false;
        if (scope !== 'all' && scope !== 'starred' && (f.folderId || 'default') !== scope) return false;
        if (typeFilter !== 'all' && fileCategory(f.fileName, mediaKind) !== typeFilter) return false;
        if (tagFilter && !(f.tags || []).includes(tagFilter)) return false;
        if (q) {
          const nameHit = (f.fileName || '').toLowerCase().includes(q);
          const tagHit = (f.tags || []).some(t => t.toLowerCase().includes(q));
          const userHit = (f.name || '').toLowerCase().includes(q);
          if (!nameHit && !tagHit && !userHit) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (sortBy === 'oldest') return a.createdAt - b.createdAt || a.id - b.id;
        if (sortBy === 'name') return (a.fileName || '').localeCompare(b.fileName || '', 'zh-CN');
        if (sortBy === 'largest') return (b.fileSize || 0) - (a.fileSize || 0);
        if (sortBy === 'smallest') return (a.fileSize || 0) - (b.fileSize || 0);
        return b.createdAt - a.createdAt || b.id - a.id;
      });
  }

  function pruneSelection() {
    const alive = new Set(files.map(f => f.fileId));
    for (const id of [...selectedIds]) if (!alive.has(id)) selectedIds.delete(id);
  }

  function allTagsWithCounts() {
    const map = new Map();
    for (const f of files) {
      for (const t of (f.tags || [])) map.set(t, (map.get(t) || 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'));
  }

  function promptCreateFolder(onCreated) {
    openModal({
      title: '新建文件夹分组',
      confirmText: '创建',
      renderBody(body) {
        const label = document.createElement('label');
        label.className = 'modal-label';
        label.textContent = '文件夹名称';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'modal-input';
        input.maxLength = 60;
        input.placeholder = '例如：设计稿、会议纪要、待评审';
        const hint = document.createElement('p');
        hint.className = 'modal-hint';
        hint.textContent = '提前创建好分组后，可在对话上传时直接选择目标文件夹，或随时将已有文件移入。';
        body.append(label, input, hint);
        const state = { input, focusEl: input };
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); state.onEnter?.(); } });
        return state;
      },
      async onConfirm({ input }) {
        const name = input.value.trim();
        if (!name) throw new Error('请输入文件夹名称');
        const created = await api('/api/folders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name })
        });
        await loadFoldersOnly();
        onCreated?.(created);
      }
    });
  }

  function promptRenameFolder(folder) {
    openModal({
      title: '重命名文件夹',
      confirmText: '保存',
      renderBody(body) {
        const label = document.createElement('label');
        label.className = 'modal-label';
        label.textContent = '新的文件夹名称';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'modal-input';
        input.maxLength = 60;
        input.value = folder.name;
        body.append(label, input);
        const state = { input, focusEl: input };
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); state.onEnter?.(); } });
        return state;
      },
      async onConfirm({ input }) {
        const name = input.value.trim();
        if (!name) throw new Error('请输入文件夹名称');
        if (name === folder.name) return true;
        await api('/api/folders/' + encodeURIComponent(folder.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name })
        });
        await loadFoldersOnly();
      }
    });
  }

  function promptDeleteFolder(folder) {
    if (folder.isDefault) return;
    openModal({
      title: '删除文件夹',
      confirmText: '确认删除',
      danger: true,
      renderBody(body) {
        const p = document.createElement('p');
        p.className = 'modal-text';
        p.textContent = `确定要删除文件夹「${folder.name}」吗？${folder.fileCount ? `其中的 ${folder.fileCount} 个文件不会被删除，会自动移回「${getFolderName('default')}」。` : ''}`;
        body.append(p);
        return {};
      },
      async onConfirm() {
        await api('/api/folders/' + encodeURIComponent(folder.id), { method: 'DELETE' });
        if (scope === folder.id) scope = 'all';
        await load();
      }
    });
  }

  function promptRenameFile(file) {
    openModal({
      title: '重命名文件',
      confirmText: '保存',
      renderBody(body) {
        const label = document.createElement('label');
        label.className = 'modal-label';
        label.textContent = '新的文件名';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'modal-input';
        input.maxLength = 200;
        input.value = file.fileName;
        body.append(label, input);
        const state = { input, focusEl: input };
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); state.onEnter?.(); } });
        setTimeout(() => {
          const dot = input.value.lastIndexOf('.');
          if (dot > 0) input.setSelectionRange(0, dot);
        }, 20);
        return state;
      },
      async onConfirm({ input }) {
        const nextName = input.value.trim();
        if (!nextName) throw new Error('请输入文件名');
        if (nextName === file.fileName) return true;
        const updated = await api('/api/files/' + encodeURIComponent(file.fileId), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileName: nextName })
        });
        upsertFile(updated);
        onFileMutated?.(updated);
      }
    });
  }

  function promptMoveFiles(targetFiles) {
    const list = Array.isArray(targetFiles) ? targetFiles : [targetFiles];
    if (!list.length) return;
    const initialFolder = list.length === 1 ? (list[0].folderId || 'default') : 'default';
    openModal({
      title: list.length === 1 ? `移动「${list[0].fileName}」` : `批量移动 ${list.length} 个文件`,
      confirmText: '移动',
      renderBody(body) {
        const label = document.createElement('label');
        label.className = 'modal-label';
        label.textContent = '选择目标文件夹';
        const select = document.createElement('select');
        select.className = 'modal-select';
        for (const f of folders) {
          const opt = document.createElement('option');
          opt.value = f.id;
          opt.textContent = `${f.name}（${f.fileCount}）`;
          if (f.id === initialFolder) opt.selected = true;
          select.append(opt);
        }
        const quickRow = document.createElement('div');
        quickRow.className = 'modal-inline-row';
        const quickInput = document.createElement('input');
        quickInput.type = 'text';
        quickInput.className = 'modal-input';
        quickInput.placeholder = '或直接输入新文件夹名并点新建…';
        quickInput.maxLength = 60;
        const quickBtn = document.createElement('button');
        quickBtn.type = 'button';
        quickBtn.className = 'modal-secondary';
        quickBtn.textContent = '+ 新建';
        quickBtn.onclick = async () => {
          const name = quickInput.value.trim();
          if (!name) return;
          quickBtn.disabled = true;
          try {
            const created = await api('/api/folders', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name })
            });
            await loadFoldersOnly();
            const opt = document.createElement('option');
            opt.value = created.id;
            opt.textContent = `${created.name}（0）`;
            select.append(opt);
            select.value = created.id;
            quickInput.value = '';
          } catch (err) {
            modalError.textContent = err?.message || '新建失败';
            modalError.hidden = false;
          } finally {
            quickBtn.disabled = false;
          }
        };
        quickRow.append(quickInput, quickBtn);
        body.append(label, select, quickRow);
        return { select, focusEl: select };
      },
      async onConfirm({ select }) {
        const folderId = select.value;
        await moveFileIds(list.map(f => f.fileId), folderId);
      }
    });
  }

  async function moveFileIds(fileIds, folderId) {
    if (!fileIds.length) return;
    if (fileIds.length === 1) {
      const updated = await api('/api/files/' + encodeURIComponent(fileIds[0]), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId })
      });
      upsertFile(updated);
      onFileMutated?.(updated);
      await loadFoldersOnly();
      return;
    }
    await api('/api/files/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'move', fileIds, folderId })
    });
    selectedIds.clear();
    await load();
  }

  function promptEditTags(file) {
    const current = new Set(file.tags || []);
    const existingAll = new Set([...PRESET_TAGS, ...allTagsWithCounts().map(([t]) => t)]);
    openModal({
      title: `标记「${file.fileName}」`,
      confirmText: '保存标记',
      renderBody(body) {
        const selectedBox = document.createElement('div');
        selectedBox.className = 'modal-chips';
        const presetLabel = document.createElement('div');
        presetLabel.className = 'modal-label';
        presetLabel.textContent = '常用/已有标记（点击切换）';
        const presetBox = document.createElement('div');
        presetBox.className = 'modal-chips';

        const addRow = document.createElement('div');
        addRow.className = 'modal-inline-row';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'modal-input';
        input.maxLength = 24;
        input.placeholder = '输入自定义标记后按回车添加…';
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'modal-secondary';
        addBtn.textContent = '添加';

        function paintChips() {
          const selEls = [...current].map(tag => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'chip active';
            btn.textContent = `${tag} ×`;
            btn.onclick = () => { current.delete(tag); paintChips(); };
            return btn;
          });
          if (!selEls.length) {
            const empty = document.createElement('span');
            empty.className = 'modal-hint';
            empty.textContent = '暂无标记';
            selEls.push(empty);
          }
          selectedBox.replaceChildren(...selEls);

          const preEls = [...existingAll].map(tag => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'chip' + (current.has(tag) ? ' active' : '');
            btn.textContent = tag;
            btn.onclick = () => {
              if (current.has(tag)) current.delete(tag);
              else if (current.size < 10) current.add(tag);
              paintChips();
            };
            return btn;
          });
          presetBox.replaceChildren(...preEls);
        }

        function addCustom() {
          const val = input.value.trim().slice(0, 24);
          if (!val) return;
          if (current.size >= 10) {
            modalError.textContent = '单个文件最多添加 10 个标记';
            modalError.hidden = false;
            return;
          }
          current.add(val);
          existingAll.add(val);
          input.value = '';
          paintChips();
        }
        addBtn.onclick = addCustom;
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } });
        addRow.append(input, addBtn);
        paintChips();
        body.append(selectedBox, presetLabel, presetBox, addRow);
        return { focusEl: input };
      },
      async onConfirm() {
        const updated = await api('/api/files/' + encodeURIComponent(file.fileId), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tags: [...current] })
        });
        upsertFile(updated);
        onFileMutated?.(updated);
      }
    });
  }

  function promptBatchTag(fileIds) {
    if (!fileIds.length) return;
    openModal({
      title: `为选中的 ${fileIds.length} 个文件添加标记`,
      confirmText: '添加标记',
      renderBody(body) {
        const presetBox = document.createElement('div');
        presetBox.className = 'modal-chips';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'modal-input';
        input.maxLength = 24;
        input.placeholder = '输入或点选一个标记…';
        const suggestions = new Set([...PRESET_TAGS, ...allTagsWithCounts().map(([t]) => t)]);
        for (const tag of suggestions) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'chip';
          btn.textContent = tag;
          btn.onclick = () => { input.value = tag; input.focus(); };
          presetBox.append(btn);
        }
        body.append(presetBox, input);
        const state = { input, focusEl: input };
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); state.onEnter?.(); } });
        return state;
      },
      async onConfirm({ input }) {
        const tag = input.value.trim();
        if (!tag) throw new Error('请输入标记名称');
        await api('/api/files/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'tag', fileIds, tag })
        });
        selectedIds.clear();
        await load();
      }
    });
  }

  function promptDeleteFiles(targetFiles) {
    const list = Array.isArray(targetFiles) ? targetFiles : [targetFiles];
    if (!list.length) return;
    openModal({
      title: list.length === 1 ? '删除文件' : `批量删除 ${list.length} 个文件`,
      confirmText: '确认删除',
      danger: true,
      renderBody(body) {
        const p = document.createElement('p');
        p.className = 'modal-text';
        p.textContent = list.length === 1
          ? `确定要永久删除「${list[0].fileName}」吗？删除后聊天记录与文件库都会移除该文件，且无法恢复。`
          : `确定要永久删除选中的 ${list.length} 个文件吗？删除后聊天记录与文件库都会移除这些文件，且无法恢复。`;
        body.append(p);
        return {};
      },
      async onConfirm() {
        if (list.length === 1) {
          await api('/api/files/' + encodeURIComponent(list[0].fileId), { method: 'DELETE' });
          removeFile(list[0].fileId);
          onFileDeleted?.(list[0].id, list[0].fileId);
          await loadFoldersOnly();
        } else {
          const ids = list.map(f => f.fileId);
          await api('/api/files/batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'delete', fileIds: ids })
          });
          for (const f of list) {
            selectedIds.delete(f.fileId);
            onFileDeleted?.(f.id, f.fileId);
          }
          await load();
        }
      }
    });
  }

  async function toggleStar(file) {
    const updated = await api('/api/files/' + encodeURIComponent(file.fileId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ starred: !file.starred })
    });
    upsertFile(updated);
    onFileMutated?.(updated);
  }

  function renderFolders() {
    const starredCount = files.filter(f => f.starred).length;
    const totalCount = files.length;
    const frag = document.createDocumentFragment();

    const makeSpecial = (id, icon, label, count) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'fm-folder-row' + (scope === id && !tagFilter ? ' active' : '');
      const left = document.createElement('span');
      left.className = 'fm-folder-name';
      left.textContent = `${icon} ${label}`;
      const badge = document.createElement('span');
      badge.className = 'fm-folder-count';
      badge.textContent = String(count);
      row.append(left, badge);
      row.onclick = () => { scope = id; tagFilter = ''; selectedIds.clear(); renderAll(); };
      return row;
    };

    frag.append(
      makeSpecial('all', '▤', '全部文件', totalCount),
      makeSpecial('starred', '★', '已星标', starredCount)
    );

    const divider = document.createElement('div');
    divider.className = 'fm-section-label';
    divider.textContent = '文件夹分组';
    frag.append(divider);

    for (const folder of folders) {
      const wrap = document.createElement('div');
      wrap.className = 'fm-folder-item' + (scope === folder.id && !tagFilter ? ' active' : '');
      wrap.dataset.folderId = folder.id;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fm-folder-main';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'fm-folder-name';
      nameSpan.textContent = `📁 ${folder.name}`;
      nameSpan.title = `${folder.name}（${folder.fileCount} 个文件，${fileSize(folder.totalSize)}）`;
      const countSpan = document.createElement('span');
      countSpan.className = 'fm-folder-count';
      countSpan.textContent = String(folder.fileCount);
      btn.append(nameSpan, countSpan);
      btn.onclick = () => { scope = folder.id; tagFilter = ''; selectedIds.clear(); renderAll(); };

      const ops = document.createElement('div');
      ops.className = 'fm-folder-ops';
      const ren = document.createElement('button');
      ren.type = 'button';
      ren.title = '重命名文件夹';
      ren.setAttribute('aria-label', `重命名 ${folder.name}`);
      ren.textContent = '✎';
      ren.onclick = e => { e.stopPropagation(); promptRenameFolder(folder); };
      ops.append(ren);
      if (!folder.isDefault) {
        const del = document.createElement('button');
        del.type = 'button';
        del.title = '删除文件夹';
        del.setAttribute('aria-label', `删除 ${folder.name}`);
        del.textContent = '×';
        del.onclick = e => { e.stopPropagation(); promptDeleteFolder(folder); };
        ops.append(del);
      }

      // Allow dragging files from file list onto folder to move
      wrap.addEventListener('dragover', e => {
        if (![...(e.dataTransfer?.types || [])].includes('application/x-lanchat-files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        wrap.classList.add('drop-target');
      });
      wrap.addEventListener('dragleave', () => wrap.classList.remove('drop-target'));
      wrap.addEventListener('drop', async e => {
        wrap.classList.remove('drop-target');
        const raw = e.dataTransfer?.getData('application/x-lanchat-files');
        if (!raw) return;
        e.preventDefault();
        e.stopPropagation();
        try {
          const ids = JSON.parse(raw);
          if (Array.isArray(ids) && ids.length) await moveFileIds(ids, folder.id);
        } catch {}
      });

      wrap.append(btn, ops);
      frag.append(wrap);
    }

    folderListEl.replaceChildren(frag);
  }

  function renderTags() {
    const tagEntries = allTagsWithCounts();
    if (!tagEntries.length) {
      tagListEl.replaceChildren();
      $('fm-tags-wrap').hidden = true;
      return;
    }
    $('fm-tags-wrap').hidden = false;
    const frag = document.createDocumentFragment();
    for (const [tag, count] of tagEntries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fm-tag-pill' + (tagFilter === tag ? ' active' : '');
      btn.textContent = `#${tag} ${count}`;
      btn.onclick = () => {
        tagFilter = tagFilter === tag ? '' : tag;
        selectedIds.clear();
        renderAll();
      };
      frag.append(btn);
    }
    tagListEl.replaceChildren(frag);
  }

  function renderFiles() {
    pruneSelection();
    const list = filteredFiles();
    const totalBytes = list.reduce((sum, f) => sum + (f.fileSize || 0), 0);

    if (tagFilter) {
      titleEl.textContent = `标记：#${tagFilter}`;
    } else if (scope === 'all') {
      titleEl.textContent = '全部文件';
    } else if (scope === 'starred') {
      titleEl.textContent = '已星标文件';
    } else {
      titleEl.textContent = getFolderName(scope);
    }
    const freeText = Number.isFinite(storageInfo?.freeBytes)
      ? ` · 磁盘剩余 ${(storageInfo.freeBytes / (1024 ** 3)).toFixed(1)} GB`
      : '';
    statsEl.textContent = `${list.length} 个文件 · ${fileSize(totalBytes)}${freeText}`;

    const targetFolderName = getFolderName(getActiveFolderForUpload());
    uploadHereBtn.textContent = `＋ 上传到「${targetFolderName}」`;

    // Batch bar
    const visibleSelected = list.filter(f => selectedIds.has(f.fileId));
    batchBarEl.hidden = visibleSelected.length === 0;
    batchCountEl.textContent = `已选 ${visibleSelected.length} 个`;

    fileListEl.className = 'fm-file-list ' + (viewMode === 'grid' ? 'grid' : 'list');
    viewListBtn.classList.toggle('active', viewMode === 'list');
    viewGridBtn.classList.toggle('active', viewMode === 'grid');

    if (!list.length) {
      fileListEl.replaceChildren();
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;

    const mediaList = list.filter(f => mediaKind(f.fileName));
    const frag = document.createDocumentFragment();
    for (const file of list) {
      const kind = mediaKind(file.fileName);
      const cat = fileCategory(file.fileName, mediaKind);
      const checked = selectedIds.has(file.fileId);

      const item = document.createElement('div');
      item.className = 'fm-item' + (checked ? ' selected' : '');
      item.draggable = true;
      item.addEventListener('dragstart', e => {
        const dragIds = selectedIds.has(file.fileId) ? [...selectedIds] : [file.fileId];
        e.dataTransfer.setData('application/x-lanchat-files', JSON.stringify(dragIds));
        e.dataTransfer.effectAllowed = 'move';
        item.classList.add('dragging');
      });
      item.addEventListener('dragend', () => item.classList.remove('dragging'));

      // Checkbox
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'fm-check';
      cb.checked = checked;
      cb.setAttribute('aria-label', `选择 ${file.fileName}`);
      cb.onchange = () => {
        if (cb.checked) selectedIds.add(file.fileId);
        else selectedIds.delete(file.fileId);
        renderFiles();
      };

      // Thumb
      const thumb = document.createElement('button');
      thumb.type = 'button';
      thumb.className = 'fm-thumb ' + (kind || cat);
      if (kind === 'image') {
        const img = document.createElement('img');
        img.src = fileInlineUrl(file.fileId);
        img.alt = file.fileName;
        img.loading = 'lazy';
        img.decoding = 'async';
        thumb.append(img);
        thumb.title = '点击预览大图';
        thumb.onclick = () => openLightboxWithMessage(file, mediaList);
      } else if (kind === 'video') {
        const video = document.createElement('video');
        video.src = fileInlineUrl(file.fileId);
        video.preload = 'metadata';
        video.muted = true;
        video.playsInline = true;
        const play = document.createElement('span');
        play.className = 'fm-thumb-play';
        play.textContent = '▶';
        thumb.append(video, play);
        thumb.title = '点击预览视频';
        thumb.onclick = () => openLightboxWithMessage(file, mediaList);
      } else {
        thumb.textContent = categoryGlyph(cat);
        thumb.title = '点击下载';
        thumb.onclick = () => enqueueDownload(file);
      }

      // Main details
      const info = document.createElement('div');
      info.className = 'fm-info';

      const nameRow = document.createElement('div');
      nameRow.className = 'fm-name-row';
      const nameEl = document.createElement('strong');
      nameEl.className = 'fm-name';
      nameEl.textContent = file.fileName;
      nameEl.title = file.fileName;
      nameEl.ondblclick = () => promptRenameFile(file);
      if (kind) {
        nameEl.classList.add('previewable');
        nameEl.onclick = () => openLightboxWithMessage(file, mediaList);
      }

      const starBtn = document.createElement('button');
      starBtn.type = 'button';
      starBtn.className = 'fm-star' + (file.starred ? ' active' : '');
      starBtn.textContent = file.starred ? '★' : '☆';
      starBtn.title = file.starred ? '取消星标' : '星标收藏';
      starBtn.onclick = () => toggleStar(file);

      nameRow.append(nameEl, starBtn);

      const metaRow = document.createElement('div');
      metaRow.className = 'fm-meta';
      const folderChip = document.createElement('button');
      folderChip.type = 'button';
      folderChip.className = 'fm-folder-chip';
      folderChip.textContent = `📁 ${getFolderName(file.folderId)}`;
      folderChip.title = '点击移动到其他文件夹';
      folderChip.onclick = () => promptMoveFiles(file);

      const metaText = document.createElement('span');
      metaText.textContent = `${fileSize(file.fileSize)} · ${file.name} · ${formatMessageTime(file.createdAt)}`;
      metaRow.append(folderChip, metaText);

      const tagsRow = document.createElement('div');
      tagsRow.className = 'fm-item-tags';
      for (const t of (file.tags || [])) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'fm-tag-chip';
        chip.textContent = `#${t}`;
        chip.title = `按 #${t} 筛选`;
        chip.onclick = () => { tagFilter = tagFilter === t ? '' : t; renderAll(); };
        tagsRow.append(chip);
      }
      const addTagBtn = document.createElement('button');
      addTagBtn.type = 'button';
      addTagBtn.className = 'fm-tag-add';
      addTagBtn.textContent = file.tags?.length ? '+ 标记' : '+ 添加标记';
      addTagBtn.onclick = () => promptEditTags(file);
      tagsRow.append(addTagBtn);

      info.append(nameRow, metaRow, tagsRow);

      // Row Actions
      const actions = document.createElement('div');
      actions.className = 'fm-actions';
      if (kind) {
        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.textContent = '预览';
        prevBtn.onclick = () => openLightboxWithMessage(file, mediaList);
        actions.append(prevBtn);
      }
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.textContent = '下载';
      dlBtn.onclick = () => enqueueDownload(file);

      const moveBtn = document.createElement('button');
      moveBtn.type = 'button';
      moveBtn.textContent = '移动';
      moveBtn.onclick = () => promptMoveFiles(file);

      const renBtn = document.createElement('button');
      renBtn.type = 'button';
      renBtn.textContent = '重命名';
      renBtn.onclick = () => promptRenameFile(file);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger';
      delBtn.textContent = '删除';
      delBtn.onclick = () => promptDeleteFiles(file);

      actions.append(dlBtn, moveBtn, renBtn, delBtn);
      item.append(cb, thumb, info, actions);
      frag.append(item);
    }
    fileListEl.replaceChildren(frag);
  }

  function renderAll() {
    renderFolders();
    renderTags();
    renderFiles();
    onFileCountChanged?.(files.length);
  }

  function applyFolders(nextFolders) {
    if (!Array.isArray(nextFolders) || !nextFolders.length) return;
    folders = nextFolders;
    if (scope !== 'all' && scope !== 'starred' && !folders.some(f => f.id === scope)) scope = 'all';
    onFoldersChanged?.(folders);
    renderAll();
  }

  function upsertFile(msg) {
    if (!msg?.fileId) return;
    const idx = files.findIndex(f => f.fileId === msg.fileId);
    if (idx >= 0) files[idx] = { ...files[idx], ...msg };
    else files.unshift(msg);
    renderAll();
  }

  function removeFile(fileId) {
    const idx = files.findIndex(f => f.fileId === fileId);
    if (idx >= 0) files.splice(idx, 1);
    selectedIds.delete(fileId);
    renderAll();
  }

  async function loadFoldersOnly() {
    const data = await api('/api/folders');
    applyFolders(data.folders || []);
  }

  async function load() {
    const data = await api('/api/files');
    files = Array.isArray(data.files) ? data.files : [];
    if (data.storage) storageInfo = data.storage;
    applyFolders(data.folders || folders);
  }

  // Wire toolbar controls
  newFolderBtn.onclick = () => promptCreateFolder(created => {
    if (created?.id) { scope = created.id; tagFilter = ''; renderAll(); }
  });
  uploadHereBtn.onclick = () => uploadInput.click();
  uploadImageBtn.onclick = () => uploadImageInput.click();
  uploadInput.onchange = () => {
    const picked = [...(uploadInput.files || [])];
    uploadInput.value = '';
    if (picked.length) enqueueUploads(picked, [], getActiveFolderForUpload());
  };
  uploadImageInput.onchange = () => {
    const picked = [...(uploadImageInput.files || [])];
    uploadImageInput.value = '';
    if (picked.length) enqueueUploads(picked, [], getActiveFolderForUpload());
  };
  searchInput.addEventListener('input', () => { searchText = searchInput.value; renderFiles(); });
  sortSelect.addEventListener('change', () => { sortBy = sortSelect.value; renderFiles(); });
  viewListBtn.onclick = () => { viewMode = 'list'; renderFiles(); };
  viewGridBtn.onclick = () => { viewMode = 'grid'; renderFiles(); };

  for (const btn of typeTabsEl.querySelectorAll('button[data-type]')) {
    btn.onclick = () => {
      typeFilter = btn.dataset.type;
      for (const b of typeTabsEl.querySelectorAll('button[data-type]')) b.classList.toggle('active', b === btn);
      renderFiles();
    };
  }

  // Batch bar actions
  $('fm-batch-all').onclick = () => {
    for (const f of filteredFiles()) selectedIds.add(f.fileId);
    renderFiles();
  };
  $('fm-batch-clear').onclick = () => { selectedIds.clear(); renderFiles(); };
  $('fm-batch-download').onclick = () => {
    const picked = filteredFiles().filter(f => selectedIds.has(f.fileId));
    for (const f of picked) enqueueDownload(f);
  };
  $('fm-batch-move').onclick = () => {
    const picked = filteredFiles().filter(f => selectedIds.has(f.fileId));
    promptMoveFiles(picked);
  };
  $('fm-batch-star').onclick = async () => {
    const picked = filteredFiles().filter(f => selectedIds.has(f.fileId));
    if (!picked.length) return;
    const allStarred = picked.every(f => f.starred);
    await api('/api/files/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: allStarred ? 'unstar' : 'star', fileIds: picked.map(f => f.fileId) })
    });
    selectedIds.clear();
    await load();
  };
  $('fm-batch-tag').onclick = () => {
    const picked = filteredFiles().filter(f => selectedIds.has(f.fileId));
    promptBatchTag(picked.map(f => f.fileId));
  };
  $('fm-batch-delete').onclick = () => {
    const picked = filteredFiles().filter(f => selectedIds.has(f.fileId));
    promptDeleteFiles(picked);
  };

  return {
    load,
    loadFoldersOnly,
    applyFolders,
    upsertFile,
    removeFile,
    getFolders: () => folders,
    getFolderName,
    getActiveFolderForUpload,
    promptCreateFolder,
    isModalOpen: () => !modal.hidden
  };
}
