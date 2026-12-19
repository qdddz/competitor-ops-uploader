const $ = (id) => document.getElementById(id);

const state = {
  authEnabled: false,
  authenticated: false,
  listStatus: 'active',
  items: [],
  videoFile: null,
  coverFile: null,
  videoObjectUrl: null,
  coverObjectUrl: null,
};

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showEl(el, visible) {
  el.classList.toggle('hidden', !visible);
}

function setAlert(el, message) {
  if (!message) {
    el.textContent = '';
    showEl(el, false);
  } else {
    el.textContent = message;
    showEl(el, true);
  }
}

let listToastTimer;
function showListToast(message) {
  const el = $('list-toast');
  clearTimeout(listToastTimer);
  setAlert(el, message);
  if (message) {
    listToastTimer = setTimeout(() => setAlert(el, ''), 8000);
  }
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: {
      ...(options.body && typeof options.body === 'string' ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.authEnabled) {
    state.authenticated = false;
    renderAuthGate();
  }
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (HTTP ${res.status})`);
  }
  return data;
}

function renderAuthGate() {
  const noticeEl = $('auth-notice');
  const logoutBtn = $('logout-btn');
  const statusBar = $('status-bar');
  const loginView = $('login-view');
  const workspaceView = $('workspace-view');

  if (!state.authEnabled) {
    noticeEl.textContent = '未设置 ADMIN_PASSWORD，当前为内网免密直连（建议生产环境开启）';
    showEl(noticeEl, true);
    showEl(logoutBtn, false);
    showEl(loginView, false);
    showEl(workspaceView, true);
    showEl(statusBar, true);
    return;
  }

  showEl(noticeEl, false);
  if (state.authenticated) {
    showEl(logoutBtn, true);
    showEl(loginView, false);
    showEl(workspaceView, true);
    showEl(statusBar, true);
  } else {
    showEl(logoutBtn, false);
    showEl(loginView, true);
    showEl(workspaceView, false);
    showEl(statusBar, false);
  }
}

async function checkAuthAndBoot() {
  try {
    const me = await apiJson('./api/auth/me');
    state.authEnabled = Boolean(me.authEnabled);
    state.authenticated = Boolean(me.authenticated);
    renderAuthGate();
    if (!state.authEnabled || state.authenticated) {
      await Promise.all([checkConnectivity(), loadCompetitors()]);
    }
  } catch (err) {
    console.error(err);
  }
}

function applyChip(chipId, detailId, ok, detail) {
  const chip = $(chipId);
  chip.classList.remove('ok', 'fail');
  chip.classList.add(ok ? 'ok' : 'fail');
  $(detailId).textContent = detail;
}

async function checkConnectivity() {
  const btn = $('check-status-btn');
  btn.disabled = true;
  btn.textContent = '检测中...';
  try {
    const status = await apiJson('./api/status');
    applyChip(
      'status-db',
      'status-db-detail',
      status.db.ok,
      status.db.ok ? `已连接 (${status.db.latencyMs}ms)` : `失败: ${status.db.error || '不可达'}`,
    );
    applyChip(
      'status-fm',
      'status-fm-detail',
      status.fileManager.ok,
      status.fileManager.ok
        ? `正常 (${status.fileManager.latencyMs}ms, ${status.fileManager.uploadMode === 'presigned' ? '预签名直传' : status.fileManager.uploadMode || '就绪'})`
        : `失败: ${status.fileManager.error || '异常'}`,
    );
    applyChip(
      'status-media',
      'status-media-detail',
      status.media.ok,
      status.media.ok ? 'ffmpeg / ffprobe 就绪' : `不可用: ${status.media.error || '缺失'}`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : '检测失败';
    applyChip('status-db', 'status-db-detail', false, msg);
    applyChip('status-fm', 'status-fm-detail', false, msg);
    applyChip('status-media', 'status-media-detail', false, msg);
  } finally {
    btn.disabled = false;
    btn.textContent = '检测连通性';
  }
}

function setVideoFile(file) {
  if (state.videoObjectUrl) {
    URL.revokeObjectURL(state.videoObjectUrl);
    state.videoObjectUrl = null;
  }
  state.videoFile = file || null;
  setAlert($('video-client-warning'), '');

  if (!file) {
    $('video-local-player').removeAttribute('src');
    showEl($('video-empty'), true);
    showEl($('video-preview-box'), false);
    return;
  }

  const url = URL.createObjectURL(file);
  state.videoObjectUrl = url;
  const player = $('video-local-player');
  player.src = url;
  $('video-file-meta').textContent = `${file.name} · ${formatBytes(file.size)}`;
  showEl($('video-empty'), false);
  showEl($('video-preview-box'), true);

  if (file.size > 50_000_000) {
    setAlert($('video-client-warning'), `当前文件 ${formatBytes(file.size)}，已超过 50 MB 上限，无法上传。`);
  }

  player.onloadedmetadata = () => {
    const sec = player.duration;
    if (Number.isFinite(sec)) {
      $('video-file-meta').textContent = `${file.name} · ${formatBytes(file.size)} · ${sec.toFixed(2)}s`;
      if (sec > 120) {
        setAlert($('video-client-warning'), `视频本地检测时长为 ${sec.toFixed(2)} 秒，超过 120 秒上限，服务端将拦截。`);
      }
    }
  };
}

function setCoverFile(file) {
  if (state.coverObjectUrl) {
    URL.revokeObjectURL(state.coverObjectUrl);
    state.coverObjectUrl = null;
  }
  state.coverFile = file || null;

  if (!file) {
    $('cover-local-img').removeAttribute('src');
    showEl($('cover-empty'), true);
    showEl($('cover-preview-box'), false);
    return;
  }

  const url = URL.createObjectURL(file);
  state.coverObjectUrl = url;
  $('cover-local-img').src = url;
  $('cover-file-meta').textContent = `${file.name} · ${formatBytes(file.size)}`;
  showEl($('cover-empty'), false);
  showEl($('cover-preview-box'), true);
}

function wireDropzone(zoneEl, inputEl, onSelect) {
  zoneEl.addEventListener('click', (e) => {
    if (e.target.closest('button') || e.target.closest('video')) return;
    inputEl.click();
  });
  zoneEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      inputEl.click();
    }
  });
  zoneEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    zoneEl.classList.add('dragover');
  });
  zoneEl.addEventListener('dragleave', () => zoneEl.classList.remove('dragover'));
  zoneEl.addEventListener('drop', (e) => {
    e.preventDefault();
    zoneEl.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) onSelect(file);
  });
  inputEl.addEventListener('change', () => {
    const file = inputEl.files?.[0];
    if (file) onSelect(file);
  });
}

function uploadWithProgress(formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', './api/competitors');
    xhr.withCredentials = true;

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };

    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        // ignore invalid json
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        if (xhr.status === 401 && state.authEnabled) {
          state.authenticated = false;
          renderAuthGate();
        }
        reject(new Error(data.error || `上传失败 (HTTP ${xhr.status})`));
      }
    };

    xhr.onerror = () => reject(new Error('网络错误，上传连接被中断'));
    xhr.send(formData);
  });
}

async function handleUploadSubmit(event) {
  event.preventDefault();
  setAlert($('upload-error'), '');
  showEl($('upload-receipt'), false);

  if (!state.videoFile) {
    setAlert($('upload-error'), '请先选择要上传的 MP4 视频文件');
    return;
  }

  const form = $('upload-form');
  const formData = new FormData(form);
  formData.set('video', state.videoFile);
  if (state.coverFile) {
    formData.set('cover', state.coverFile);
  } else {
    formData.delete('cover');
  }

  const submitBtn = $('submit-upload-btn');
  const progressWrap = $('upload-progress-wrap');
  const progressBar = $('upload-progress-bar');
  const progressPct = $('upload-progress-pct');
  const progressLabel = $('upload-progress-label');

  submitBtn.disabled = true;
  showEl(progressWrap, true);
  progressBar.style.width = '0%';
  progressPct.textContent = '0%';
  progressLabel.textContent = '正在上传文件...';

  try {
    const result = await uploadWithProgress(formData, (pct) => {
      progressBar.style.width = `${pct}%`;
      progressPct.textContent = `${pct}%`;
      progressLabel.textContent = pct >= 100 ? '文件已到达服务端，正在进行 ffprobe 校验、OBS 上传与写库...' : '正在上传文件...';
    });

    const { item, probe } = result;
    const receipt = $('upload-receipt');
    receipt.innerHTML = `
      <div class="receipt-title">上传并入库成功</div>
      <div class="receipt-grid">
        <div><strong>记录 ID：</strong><span class="mono">${escapeHtml(item.id)}</span></div>
        <div><strong>时长 / 大小：</strong>${probe.durationSeconds}s (${probe.durationMs}ms) · ${formatBytes(probe.sizeBytes)}</div>
        <div><strong>视频对象键：</strong><span class="mono">${escapeHtml(item.videoObjectKey)}</span></div>
        <div><strong>封面对象键：</strong><span class="mono">${escapeHtml(item.coverObjectKey)}</span>${probe.coverGenerated ? '（自动截帧）' : ''}</div>
        <div class="span-2"><strong>SHA-256：</strong><span class="mono">${escapeHtml(item.videoSha256)}</span></div>
      </div>
    `;
    showEl(receipt, true);

    form.reset();
    $('f-sort-order').value = '100';
    setVideoFile(null);
    setCoverFile(null);
    await loadCompetitors();
  } catch (err) {
    setAlert($('upload-error'), err instanceof Error ? err.message : '上传失败');
  } finally {
    submitBtn.disabled = false;
    showEl(progressWrap, false);
  }
}

async function loadCompetitors() {
  setAlert($('list-error'), '');
  setAlert($('preview-warning'), '');

  const q = $('search-input').value.trim();
  const platform = $('filter-platform').value;
  const params = new URLSearchParams();
  params.set('status', state.listStatus);
  if (q) params.set('q', q);
  if (platform) params.set('platform', platform);

  try {
    const queryStr = params.toString();
    const data = await apiJson(`./api/competitors${queryStr ? `?${queryStr}` : ''}`);
    state.items = data.items || [];
    $('list-count').textContent = String(state.items.length);

    if (data.previewStatus && !data.previewStatus.ok) {
      setAlert(
        $('preview-warning'),
        `预览播放链接换取失败（列表元数据与管理操作不受影响）：${data.previewStatus.error || 'FileManager 暂不可达'}`,
      );
    }

    renderCompetitorList();
  } catch (err) {
    setAlert($('list-error'), err instanceof Error ? err.message : '加载竞品列表失败');
  }
}

function renderCompetitorList() {
  const container = $('competitor-list');
  if (state.items.length === 0) {
    const emptyText =
      state.listStatus === 'archived'
        ? '暂无已下架的平台公共预制竞品记录'
        : '暂无匹配的平台公共预制竞品记录';
    container.innerHTML = `<div class="empty-state">${emptyText}</div>`;
    return;
  }

  container.innerHTML = state.items
    .map((item) => {
      const isArchived = Boolean(item.deletedAt);
      const thumb = item.coverPreviewUrl
        ? `<img src="${escapeHtml(item.coverPreviewUrl)}" alt="${escapeHtml(item.title)}" loading="lazy" />`
        : `<div class="thumb-placeholder">暂无封面预览</div>`;

      const brandModel = [item.brandName, item.modelName].filter(Boolean).join(' / ');
      const durationBadge = item.durationSeconds ? `<span class="thumb-duration">${item.durationSeconds}s</span>` : '';
      const previewBtn = item.videoPreviewUrl
        ? `<button type="button" class="btn btn-secondary btn-sm" data-action="preview">预览</button>`
        : '';

      const actionsHtml = isArchived
        ? `
          ${previewBtn}
          <button type="button" class="btn btn-success-outline btn-sm" data-action="restore">恢复上架</button>
          <button type="button" class="btn btn-danger btn-sm" data-action="hard-delete">彻底删除</button>
        `
        : `
          ${previewBtn}
          <button type="button" class="btn btn-ghost btn-sm" data-action="edit">编辑</button>
          <button type="button" class="btn btn-warn-outline btn-sm" data-action="reset">重置拆解</button>
          <button type="button" class="btn btn-secondary btn-sm" data-action="delete">下架</button>
          <button type="button" class="btn btn-danger btn-sm" data-action="hard-delete">彻底删除</button>
        `;

      return `
        <article class="competitor-row${isArchived ? ' competitor-row-archived' : ''}" data-id="${escapeHtml(item.id)}">
          <div class="thumb-box" data-action="preview" title="点击预览播放">
            ${thumb}
            ${durationBadge}
          </div>
          <div class="row-main">
            <div class="row-title-line">
              <span class="row-title">${escapeHtml(item.title)}</span>
              ${isArchived ? '<span class="badge badge-archived">已下架</span>' : ''}
              <span class="badge badge-platform">${escapeHtml(item.platform || 'preset')}</span>
              ${brandModel ? `<span class="badge badge-neutral">${escapeHtml(brandModel)}</span>` : ''}
            </div>
            <div class="row-sub">
              <span>ID: <code class="mono">${escapeHtml(item.id)}</code></span>
              <span>外部ID: <code class="mono">${escapeHtml(item.externalVideoId || '-')}</code></span>
              <span>热度: <strong>${item.heatValue ?? '-'}</strong></span>
              <span>浏览: <strong>${item.views ?? '-'}</strong></span>
              <span>发布日期: ${escapeHtml(item.publishedOn || '-')}</span>
              <span>排序: ${item.sortOrder}</span>
              <span>大小: ${item.videoSizeBytes ? formatBytes(item.videoSizeBytes) : '-'}</span>
              ${isArchived ? `<span>下架时间: ${escapeHtml(item.deletedAt)}</span>` : ''}
            </div>
            ${item.reason ? `<div class="row-reason">${escapeHtml(item.reason)}</div>` : ''}
          </div>
          <div class="row-actions">
            ${actionsHtml}
          </div>
        </article>
      `;
    })
    .join('');
}

function openPreviewModal(item) {
  $('preview-modal-title').textContent = item.title;
  const player = $('preview-modal-video');
  if (item.videoPreviewUrl) {
    player.src = item.videoPreviewUrl;
    showEl(player, true);
  } else {
    player.removeAttribute('src');
    showEl(player, false);
  }

  $('preview-modal-meta').innerHTML = `
    <div><strong>记录 ID：</strong><span class="mono">${escapeHtml(item.id)}</span></div>
    <div><strong>平台 / 外部ID：</strong>${escapeHtml(item.platform || '-')} / <span class="mono">${escapeHtml(item.externalVideoId || '-')}</span></div>
    <div><strong>品牌 / 型号：</strong>${escapeHtml([item.brandName, item.modelName].filter(Boolean).join(' / ') || '-')}</div>
    <div><strong>时长 / 大小：</strong>${item.durationSeconds ?? '-'}s · ${item.videoSizeBytes ? formatBytes(item.videoSizeBytes) : '-'}</div>
    <div class="span-2"><strong>视频对象键：</strong><span class="mono">${escapeHtml(item.videoObjectKey || '-')}</span></div>
    <div class="span-2"><strong>封面对象键：</strong><span class="mono">${escapeHtml(item.coverObjectKey || '-')}</span></div>
    <div class="span-2"><strong>SHA-256：</strong><span class="mono">${escapeHtml(item.videoSha256 || '-')}</span></div>
    ${!item.videoPreviewUrl ? `<div class="span-2 alert alert-warn">暂未获取到 FileManager 临时播放地址，无法直接点播</div>` : ''}
  `;
  $('preview-modal').showModal();
}

function openEditModal(item) {
  setAlert($('edit-error'), '');
  $('edit-id').value = item.id;
  $('edit-title').value = item.title || '';
  $('edit-platform').value = item.platform || 'douyin';
  $('edit-external-id').value = item.externalVideoId || '';
  $('edit-brand').value = item.brandName || '';
  $('edit-model').value = item.modelName || '';
  $('edit-source-url').value = item.sourceUrl || '';
  $('edit-published-on').value = item.publishedOn || '';
  $('edit-sort-order').value = String(item.sortOrder ?? 100);
  $('edit-heat').value = item.heatValue === null || item.heatValue === undefined ? '' : String(item.heatValue);
  $('edit-views').value = item.views === null || item.views === undefined ? '' : String(item.views);
  $('edit-reason').value = item.reason || '';
  $('edit-modal').showModal();
}

function openDeleteModal(item) {
  setAlert($('delete-error'), '');
  $('delete-id').value = item.id;
  $('delete-confirm-text').textContent = `即将下架「${item.title}」（ID: ${item.id}）。`;
  $('delete-modal').showModal();
}

function openResetModal(item) {
  setAlert($('reset-error'), '');
  $('reset-id').value = item.id;
  $('reset-confirm-text').textContent = `即将重置「${item.title}」（当前 ID: ${item.id}）的拆解状态。`;
  $('reset-modal').showModal();
}

function openHardDeleteModal(item) {
  setAlert($('hard-delete-error'), '');
  $('hard-delete-id').value = item.id;
  $('hard-delete-confirm-text').textContent = `即将彻底物理删除「${item.title}」（ID: ${item.id}）。`;
  $('hard-delete-modal').showModal();
}

async function handleRestoreItem(item) {
  setAlert($('list-error'), '');
  try {
    await apiJson(`./api/competitors/${encodeURIComponent(item.id)}/restore`, { method: 'POST' });
    showListToast(`已恢复上架「${item.title}」（ID: ${item.id}）`);
    await loadCompetitors();
  } catch (err) {
    setAlert($('list-error'), err instanceof Error ? err.message : '恢复上架失败');
  }
}

function closeModal(id) {
  const modal = $(id);
  if (id === 'preview-modal') {
    const player = $('preview-modal-video');
    player.pause();
    player.removeAttribute('src');
  }
  modal.close();
}

function bindEvents() {
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert($('login-error'), '');
    const btn = $('login-submit-btn');
    btn.disabled = true;
    try {
      await apiJson('./api/login', {
        method: 'POST',
        body: JSON.stringify({ password: $('login-password').value }),
      });
      $('login-password').value = '';
      state.authenticated = true;
      renderAuthGate();
      await Promise.all([checkConnectivity(), loadCompetitors()]);
    } catch (err) {
      setAlert($('login-error'), err instanceof Error ? err.message : '登录失败');
    } finally {
      btn.disabled = false;
    }
  });

  $('logout-btn').addEventListener('click', async () => {
    await apiJson('./api/logout', { method: 'POST' }).catch(() => undefined);
    state.authenticated = false;
    renderAuthGate();
  });

  $('check-status-btn').addEventListener('click', checkConnectivity);

  wireDropzone($('video-dropzone'), $('video-input'), setVideoFile);
  wireDropzone($('cover-dropzone'), $('cover-input'), setCoverFile);
  $('clear-video-btn').addEventListener('click', () => {
    $('video-input').value = '';
    setVideoFile(null);
  });
  $('clear-cover-btn').addEventListener('click', () => {
    $('cover-input').value = '';
    setCoverFile(null);
  });

  $('reset-form-btn').addEventListener('click', () => {
    setVideoFile(null);
    setCoverFile(null);
    setAlert($('upload-error'), '');
    showEl($('upload-receipt'), false);
    setTimeout(() => {
      $('f-sort-order').value = '100';
    }, 0);
  });

  $('upload-form').addEventListener('submit', handleUploadSubmit);

  $('status-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-status]');
    if (!tab) return;
    const nextStatus = tab.dataset.status;
    if (!nextStatus || nextStatus === state.listStatus) return;
    state.listStatus = nextStatus;
    $('status-tabs')
      .querySelectorAll('[data-status]')
      .forEach((btn) => btn.classList.toggle('active', btn.dataset.status === nextStatus));
    loadCompetitors();
  });

  let searchTimer;
  $('search-input').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadCompetitors, 250);
  });
  $('filter-platform').addEventListener('change', loadCompetitors);
  $('refresh-list-btn').addEventListener('click', loadCompetitors);

  $('competitor-list').addEventListener('click', (e) => {
    const actionEl = e.target.closest('[data-action]');
    const rowEl = e.target.closest('.competitor-row');
    if (!actionEl || !rowEl) return;
    const item = state.items.find((it) => it.id === rowEl.dataset.id);
    if (!item) return;

    const action = actionEl.dataset.action;
    if (action === 'preview') openPreviewModal(item);
    if (action === 'edit') openEditModal(item);
    if (action === 'reset') openResetModal(item);
    if (action === 'delete') openDeleteModal(item);
    if (action === 'restore') void handleRestoreItem(item);
    if (action === 'hard-delete') openHardDeleteModal(item);
  });

  $('edit-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert($('edit-error'), '');
    const id = $('edit-id').value;
    const btn = $('save-edit-btn');
    btn.disabled = true;
    try {
      await apiJson(`./api/competitors/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          title: $('edit-title').value,
          platform: $('edit-platform').value,
          external_video_id: $('edit-external-id').value,
          brand_name: $('edit-brand').value,
          model_name: $('edit-model').value,
          source_url: $('edit-source-url').value,
          published_on: $('edit-published-on').value,
          sort_order: $('edit-sort-order').value,
          heat_value: $('edit-heat').value,
          views: $('edit-views').value,
          reason: $('edit-reason').value,
        }),
      });
      closeModal('edit-modal');
      await loadCompetitors();
    } catch (err) {
      setAlert($('edit-error'), err instanceof Error ? err.message : '保存失败');
    } finally {
      btn.disabled = false;
    }
  });

  $('confirm-delete-btn').addEventListener('click', async () => {
    setAlert($('delete-error'), '');
    const id = $('delete-id').value;
    const btn = $('confirm-delete-btn');
    btn.disabled = true;
    try {
      await apiJson(`./api/competitors/${encodeURIComponent(id)}`, { method: 'DELETE' });
      closeModal('delete-modal');
      showListToast(`已下架记录（ID: ${id}），可在「已下架」筛选中恢复或彻底删除`);
      await loadCompetitors();
    } catch (err) {
      setAlert($('delete-error'), err instanceof Error ? err.message : '下架失败');
    } finally {
      btn.disabled = false;
    }
  });

  $('confirm-reset-btn').addEventListener('click', async () => {
    setAlert($('reset-error'), '');
    const id = $('reset-id').value;
    const btn = $('confirm-reset-btn');
    btn.disabled = true;
    try {
      const result = await apiJson(`./api/competitors/${encodeURIComponent(id)}/reset-analysis`, {
        method: 'POST',
      });
      closeModal('reset-modal');
      showListToast(`${result.message}（旧 ID: ${result.previousId} → 新 ID: ${result.item.id}）`);
      await loadCompetitors();
    } catch (err) {
      setAlert($('reset-error'), err instanceof Error ? err.message : '重置拆解失败');
    } finally {
      btn.disabled = false;
    }
  });

  $('confirm-hard-delete-btn').addEventListener('click', async () => {
    setAlert($('hard-delete-error'), '');
    const id = $('hard-delete-id').value;
    const btn = $('confirm-hard-delete-btn');
    btn.disabled = true;
    try {
      await apiJson(`./api/competitors/${encodeURIComponent(id)}/permanent`, { method: 'DELETE' });
      closeModal('hard-delete-modal');
      showListToast(`已彻底物理删除数据库记录（ID: ${id}）`);
      await loadCompetitors();
    } catch (err) {
      setAlert($('hard-delete-error'), err instanceof Error ? err.message : '彻底删除失败');
    } finally {
      btn.disabled = false;
    }
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  $('preview-modal').addEventListener('close', () => {
    const player = $('preview-modal-video');
    player.pause();
    player.removeAttribute('src');
  });
}

bindEvents();
checkAuthAndBoot();
