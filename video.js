const $ = (id) => document.getElementById(id);

const state = {
  mode: 't2v',
  models: [],
  remoteVideos: [],
  localVideos: [],
  videos: [],
  inputs: { images: [], videos: [], audio: [] },
  tasks: [],
  selecting: false,
  selected: new Set(),
  currentVideo: null,
  prevRunning: 0,
  busy: false,
  localDir: '',
  lastAutoMigratedAt: '',
  keepaliveEnabled: true,
  keepaliveInterval: 60,
};

function fmtBytes(bytes) {
  if (bytes == null) return '-';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function notice(msg, isError = false) {
  const el = $('v-message');
  el.textContent = msg;
  el.style.color = isError ? '#ffadb1' : 'var(--accent)';
  el.hidden = !msg;
}

function formError(msg) {
  const el = $('v-error');
  el.textContent = msg;
  el.hidden = !msg;
}

async function api(path, options = {}) {
  const res = await fetch(`/api/video${path}`, options);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

async function localApi(path, options = {}) {
  const res = await fetch(`/api/local-videos${path}`, options);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function videoMediaUrl(v) {
  if (v.source === 'local') {
    return `/api/local-videos/media?name=${encodeURIComponent(v.name)}`;
  }
  return `/api/video/media?path=${encodeURIComponent(v.rel_path)}`;
}

function syncModelOptions(preferredModelId = '') {
  const sel = $('v-model');
  const desc = $('v-model-desc');
  const compatible = state.models.filter((m) => (m.modes || []).includes(state.mode));
  const list = compatible.length ? compatible : state.models;
  const current = preferredModelId || sel.value;

  sel.replaceChildren(...list.map((m) => {
    const label = m.installed ? m.label : `${m.label}（未安装）`;
    const opt = new Option(label, m.id);
    opt.disabled = !m.installed;
    return opt;
  }));

  const match = list.find((m) => m.id === current && m.installed) || list.find((m) => m.installed) || list[0];
  if (match) {
    sel.value = match.id;
    updateModelHint();
  } else {
    desc.textContent = '未检测到可用模型';
  }
}

function updateModelHint() {
  const m = state.models.find((x) => x.id === $('v-model').value);
  const desc = $('v-model-desc');
  if (!m) {
    desc.textContent = '';
    return;
  }
  const weightName = (m.weights || '').split('/').pop();
  desc.textContent = `${m.description || ''}${weightName ? ` · 权重: ${weightName}` : ''}`;
  $('v-steps').placeholder = m.default_steps ? `默认 (${m.default_steps} 步)` : '默认';
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll('#mode-tabs .mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
  $('fl2va-box').hidden = mode !== 'fl2va';
  $('ref2va-box').hidden = mode !== 'ref2va';
  syncModelOptions();
}

function extractParamsFromVideo(video, { randomSeed = false } = {}) {
  const meta = video.metadata || {};
  const gen = meta.generation || {};
  const out = meta.output || {};
  const inputs = meta.inputs || {};
  const modeLower = (video.mode || 't2v').toLowerCase();
  const mode = ['t2v', 'fl2va', 'ref2va'].includes(modeLower) ? modeLower : 't2v';

  const hasTurbo = Array.isArray(gen.loras) ? gen.loras.some((l) => String(l.file || '').toLowerCase().includes('turbo')) : true;
  const inferredModel = mode === 'ref2va'
    ? 'minimax-h3-ref2va'
    : (hasTurbo ? 'minimax-h3-fl2va-turbo' : 'minimax-h3-fl2va');

  const payload = {
    mode,
    model: inferredModel,
    prompt: meta.requested_prompt || video.prompt || '',
    size: (out.width && out.height) ? `${out.width}x${out.height}` : (gen.width && gen.height ? `${gen.width}x${gen.height}` : '640x360'),
    seconds: out.duration_seconds ? Number(out.duration_seconds).toFixed(1) : '4',
    fps: gen.fps || 12,
    steps: gen.schedulers?.[0]?.steps || '',
    seed: randomSeed ? '' : (gen.seeds?.[0] ?? ''),
    gpu: 0,
    turbo: hasTurbo,
    audio: Boolean(gen.generated_audio),
  };

  if (mode === 'fl2va' && Array.isArray(inputs.images)) {
    payload.first_image = inputs.images[0] || '';
    payload.last_image = inputs.images[1] || '';
  } else if (mode === 'ref2va' && Array.isArray(inputs.images)) {
    payload.ref_images = inputs.images;
  }
  return payload;
}

function fillFormFromVideo(video) {
  const p = extractParamsFromVideo(video, { randomSeed: false });
  setMode(p.mode);
  if (p.model) syncModelOptions(p.model);
  $('v-prompt').value = p.prompt;
  $('v-counter').textContent = `${p.prompt.length} / 2000`;
  $('v-size').value = p.size;
  $('v-seconds').value = p.seconds;
  $('v-fps').value = p.fps;
  $('v-steps').value = p.steps;
  $('v-seed').value = p.seed;
  $('v-audio').checked = p.audio;
  if (p.mode === 'fl2va') {
    if (p.first_image) $('v-first').value = p.first_image;
    if (p.last_image) $('v-last').value = p.last_image;
  } else if (p.mode === 'ref2va' && Array.isArray(p.ref_images)) {
    const set = new Set(p.ref_images);
    Array.from($('v-refs').options).forEach((o) => { o.selected = set.has(o.value); });
  }
}

async function redoVideo(video) {
  const payload = extractParamsFromVideo(video, { randomSeed: true });
  if (!payload.prompt) {
    notice('该视频没有记录提示词，无法一键重做。', true);
    return;
  }
  try {
    const res = await api('/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    notice(`已提交重做任务（随机新种子 · ${res.task.id}）。`);
    fetchStatus();
  } catch (err) {
    notice(`重做失败：${err.message}`, true);
  }
}

function renderKeepaliveBtn(settings, ks) {
  if (settings && typeof settings.keepalive_enabled === 'boolean') {
    state.keepaliveEnabled = settings.keepalive_enabled;
  }
  if (settings && settings.keepalive_interval) {
    state.keepaliveInterval = settings.keepalive_interval;
  }
  const btn = $('btn-keepalive');
  if (!btn) return;
  btn.ariaPressed = String(state.keepaliveEnabled);
  btn.style.borderColor = state.keepaliveEnabled ? 'var(--accent)' : '';
  btn.style.color = state.keepaliveEnabled ? 'var(--accent)' : '';
  const countStr = ks?.count ? ` · #${ks.count}` : '';
  btn.textContent = state.keepaliveEnabled
    ? `♥ 保活中 (${state.keepaliveInterval}s${countStr})`
    : '保活已关';
  if (ks?.last_ping_at) {
    btn.title = ks.last_ok
      ? `后台定时查询远程 GPU 防断连 · 上次 ${ks.last_ping_at} (${ks.last_summary || 'OK'})`
      : `上次心跳失败 (${ks.last_ping_at}): ${ks.last_error || ''}`;
  }
}

function renderProgress(progress) {
  const card = $('v-progress-card');
  if (!progress) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  $('v-progress-stage').textContent = progress.stage_label || '正在生成…';
  const pct = typeof progress.percent === 'number' ? progress.percent : 0;
  $('v-progress-pct').textContent = `${pct}%`;
  $('v-progress-fill').style.width = `${Math.max(2, Math.min(100, pct))}%`;

  const parts = [];
  if (progress.total_steps) parts.push(`步数 ${progress.step ?? 0}/${progress.total_steps}`);
  if (progress.elapsed) parts.push(`已用 ${progress.elapsed}`);
  if (progress.eta) parts.push(`预计剩余 ${progress.eta}`);
  if (progress.speed) parts.push(progress.speed);
  $('v-progress-meta').textContent = parts.join(' · ') || '等待采样步数输出…';
}

function renderGpus(gpus) {
  const strip = $('gpu-strip');
  if (!gpus.length) {
    strip.innerHTML = '';
    return;
  }
  strip.replaceChildren(...gpus.map((g) => {
    const pct = g.mem_total_mb ? Math.round((g.mem_used_mb / g.mem_total_mb) * 100) : 0;
    const card = document.createElement('div');
    card.className = 'gpu-chip';
    const head = document.createElement('div');
    head.className = 'gpu-chip-head';
    const left = document.createElement('span');
    left.innerHTML = `<strong>GPU ${g.index}</strong> · ${g.name.replace('NVIDIA GeForce ', '')}`;
    const right = document.createElement('span');
    right.textContent = `${(g.mem_used_mb / 1024).toFixed(1)}/${(g.mem_total_mb / 1024).toFixed(0)} GB · ${g.util_pct}% · ${g.temp_c}°C`;
    head.append(left, right);
    const meter = document.createElement('div');
    meter.className = 'gpu-meter';
    const fill = document.createElement('div');
    fill.className = `gpu-meter-fill${pct > 85 ? ' warn' : ''}`;
    fill.style.width = `${pct}%`;
    meter.append(fill);
    card.append(head, meter);
    return card;
  }));
}

function renderTasks(tasks) {
  state.tasks = tasks;
  $('v-task-count').textContent = `${tasks.length} 个`;
  const list = $('v-task-list');
  if (!tasks.length) {
    list.innerHTML = '<div class="muted">暂无后台生成任务</div>';
    return;
  }
  list.replaceChildren(...tasks.slice(0, 6).map((t) => {
    const box = document.createElement('div');
    box.className = 'v-task';
    const head = document.createElement('div');
    head.className = 'v-task-head';
    const badge = document.createElement('span');
    badge.className = `v-badge ${t.status}`;
    badge.textContent = t.status;
    const meta = document.createElement('span');
    meta.className = 'muted';
    meta.textContent = `${t.mode} · ${t.created_at}`;
    head.append(badge, meta);

    const prompt = document.createElement('div');
    prompt.className = 'v-task-prompt';
    prompt.title = t.prompt;
    prompt.textContent = t.prompt;
    box.append(head, prompt);

    const logs = (t.logs || []).slice(-10).join('\n');
    if (logs) {
      const pre = document.createElement('div');
      pre.className = 'v-task-log';
      pre.textContent = logs;
      box.append(pre);
    }
    return box;
  }));
}

function visibleVideos() {
  const q = ($('v-search').value || '').trim().toLowerCase();
  const mf = ($('v-mode-filter').value || '').toLowerCase();
  const sf = ($('v-source-filter').value || 'all').toLowerCase();
  return state.videos.filter((v) => {
    if (sf !== 'all' && v.source !== sf) return false;
    if (mf && (v.mode || '').toLowerCase() !== mf) return false;
    if (!q) return true;
    return (v.name || '').toLowerCase().includes(q) || (v.prompt || '').toLowerCase().includes(q);
  });
}

function updateSelectionUi() {
  const selectedVideos = state.videos.filter((v) => state.selected.has(v.rel_path));
  const remoteSelectedCount = selectedVideos.filter((v) => v.source === 'remote').length;

  $('v-select').ariaPressed = String(state.selecting);
  $('v-select').textContent = state.selecting ? '退出多选' : '多选';
  $('v-all').hidden = !state.selecting;
  $('v-batch-migrate').hidden = !state.selecting;
  $('v-batch-migrate').disabled = remoteSelectedCount === 0;
  $('v-batch-migrate').textContent = remoteSelectedCount ? `迁移 ${remoteSelectedCount} 个到本地` : '迁移所选到本地';
  $('v-batch-delete').hidden = !state.selecting;
  $('v-batch-delete').disabled = state.selected.size === 0;
  $('v-batch-delete').textContent = state.selected.size ? `移除 ${state.selected.size} 个` : '移除所选';
}

async function migrateVideos(items) {
  if (!items.length) return;
  if (!confirm(`确定将 ${items.length} 个远程视频迁移到本地？\n（先完整下载并校验后，再自动删除远程视频和提示词）`)) return;
  notice(`正在迁移 ${items.length} 个视频到本地，请稍候…`);
  try {
    const res = await localApi('/migrate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items }),
    });
    state.selected.clear();
    await fetchVideos();
    let msg = `已迁移 ${res.migrated.length} 个到本地 (${res.dir})`;
    if (res.warnings?.length) msg += `；警告：${res.warnings.join(' | ')}`;
    if (res.failed?.length) msg += `；${res.failed.length} 个失败`;
    notice(msg, Boolean(res.failed?.length || res.warnings?.length));
  } catch (err) {
    notice(`迁移失败：${err.message}`, true);
  }
}

function renderVideos() {
  const items = visibleVideos();
  const grid = $('v-grid');
  $('v-empty').hidden = items.length > 0;
  $('v-select').disabled = items.length === 0;
  $('video-summary').textContent = `共 ${state.videos.length} 个视频（远程 ${state.remoteVideos.length} · 本地 ${state.localVideos.length}）`;

  grid.replaceChildren(...items.map((v) => {
    const key = v.rel_path;
    const mediaUrl = videoMediaUrl(v);
    const card = document.createElement('article');
    card.className = 'v-card';
    if (state.selected.has(key)) card.classList.add('selected');

    const checkWrap = document.createElement('label');
    checkWrap.className = 'v-card-check';
    checkWrap.hidden = !state.selecting;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = state.selected.has(key);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selected.add(key);
      else state.selected.delete(key);
      card.classList.toggle('selected', checkbox.checked);
      updateSelectionUi();
    });
    checkWrap.append(checkbox);

    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className = 'v-card-preview';
    const videoEl = document.createElement('video');
    videoEl.src = `${mediaUrl}#t=0.2`;
    videoEl.muted = true;
    videoEl.preload = 'metadata';
    videoEl.playsInline = true;
    previewBtn.append(videoEl);

    const srcBadge = document.createElement('span');
    srcBadge.className = `v-card-source ${v.source}`;
    srcBadge.textContent = v.source === 'local' ? '本地' : '远程';
    previewBtn.append(srcBadge);

    if (v.mode) {
      const m = document.createElement('span');
      m.className = 'v-card-mode';
      m.textContent = v.mode;
      previewBtn.append(m);
    }

    previewBtn.addEventListener('mouseenter', () => videoEl.play().catch(() => {}));
    previewBtn.addEventListener('mouseleave', () => {
      videoEl.pause();
      videoEl.currentTime = 0.2;
    });
    previewBtn.addEventListener('click', () => {
      if (state.selecting) {
        checkbox.checked = !checkbox.checked;
        checkbox.dispatchEvent(new Event('change'));
      } else {
        openDetailDialog(v);
      }
    });

    const body = document.createElement('div');
    body.className = 'v-card-body';

    const title = document.createElement('div');
    title.className = 'v-card-title';
    title.title = v.name;
    title.textContent = v.name;

    const prompt = document.createElement('div');
    prompt.className = 'v-card-prompt';
    prompt.textContent = v.metadata?.requested_prompt || v.prompt || (v.managed ? '（无提示词记录）' : '（未纳管视频）');

    const foot = document.createElement('div');
    foot.className = 'v-card-foot';
    const info = document.createElement('span');
    info.textContent = `${fmtBytes(v.size_bytes)} · ${v.mtime_str.slice(5, 16)}`;

    const actions = document.createElement('div');
    actions.className = 'v-card-actions';
    if (!state.selecting) {
      if (v.source === 'remote') {
        const migBtn = document.createElement('button');
        migBtn.type = 'button';
        migBtn.className = 'v-mini-btn';
        migBtn.textContent = '迁本地';
        migBtn.title = '下载到本地并删除远程文件';
        migBtn.addEventListener('click', () => migrateVideos([v]));
        actions.append(migBtn);
      }
      const redoBtn = document.createElement('button');
      redoBtn.type = 'button';
      redoBtn.className = 'v-mini-btn';
      redoBtn.textContent = '重做';
      redoBtn.disabled = state.busy;
      redoBtn.title = state.busy ? '当前有视频正在生成（仅支持串行）' : '按相同参数随机新种子重新生成';
      redoBtn.addEventListener('click', () => redoVideo(v));
      actions.append(redoBtn);
    }
    const dl = document.createElement('a');
    dl.className = 'v-mini-btn';
    dl.href = `${mediaUrl}&download=1`;
    dl.download = v.name;
    dl.textContent = '↓ MP4';
    actions.append(dl);

    foot.append(info, actions);
    body.append(title, prompt, foot);
    card.append(checkWrap, previewBtn, body);
    return card;
  }));

  updateSelectionUi();
}

function openDetailDialog(video) {
  state.currentVideo = video;
  const mediaUrl = videoMediaUrl(video);
  const meta = video.metadata || {};
  const gen = meta.generation || {};
  const out = meta.output || {};
  const timing = meta.timing || {};

  $('dlg-title').textContent = `${video.source === 'local' ? '[本地] ' : '[远程] '}${video.name}`;
  $('dlg-player').src = mediaUrl;
  $('dlg-download').href = `${mediaUrl}&download=1`;
  $('dlg-download').download = video.name;
  $('dlg-migrate').hidden = video.source !== 'remote';

  const rows = [
    ['存储位置', video.source === 'local' ? `本地 (${state.localDir || 'local_videos'}\\${video.name})` : `远程 (/mnt/data5/wd2024/${video.rel_path})`],
    ['提示词', meta.requested_prompt || video.prompt || '（无）'],
    ['模式 / ID', `${video.mode || '-'} ${video.id ? `· ${video.id}` : '(未纳管)'}`],
    ['文件大小', fmtBytes(video.size_bytes)],
    ['规格', `${out.width && out.height ? `${out.width}×${out.height}` : '-'} · ${out.duration_seconds ? `${Number(out.duration_seconds).toFixed(1)}s` : '-'} · ${gen.fps ? `${gen.fps} fps` : '-'}`],
    ['采样', `Steps: ${gen.schedulers?.[0]?.steps ?? '-'} · Seed: ${gen.seeds?.[0] ?? '-'} · 耗时: ${timing.execution_event_seconds ? `${Number(timing.execution_event_seconds).toFixed(1)}s` : '-'}`],
    ['时间', video.mtime_str],
  ];
  if (meta.local_migration?.migrated_at) {
    rows.push(['迁移时间', meta.local_migration.migrated_at]);
  }

  const dl = $('dlg-meta');
  dl.replaceChildren();
  for (const [k, val] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = val;
    dl.append(dt, dd);
  }
  $('video-dialog').showModal();
}

function closeDetailDialog() {
  const dlg = $('video-dialog');
  if (dlg.open) dlg.close();
  const p = $('dlg-player');
  p.pause();
  p.removeAttribute('src');
  p.load();
  state.currentVideo = null;
}

async function fetchStatus() {
  try {
    const data = await api('/status');
    $('remote-dot').classList.remove('offline');
    $('remote-label').textContent = '远程推理 · :8190';
    const comfy = data.comfy || {};
    const cs = $('comfy-status');
    cs.textContent = comfy.online
      ? `ComfyUI :8190 在线 (运行 ${comfy.queue?.running ?? 0} / 等待 ${comfy.queue?.pending ?? 0})`
      : 'ComfyUI :8190 离线';
    cs.dataset.state = comfy.online ? (comfy.queue?.running ? 'running' : 'done') : 'error';

    if (data.disk) {
      $('disk-status').textContent = `磁盘剩余 ${data.disk.free_gb} GB`;
    }
    renderProgress(data.progress || null);
    renderGpus(data.gpus || []);
    renderTasks(data.tasks || []);

    const runningTasks = (data.tasks || []).filter((t) => t.status === 'running').length;
    const comfyBusy = Boolean((comfy.queue?.running ?? 0) > 0 || (comfy.queue?.pending ?? 0) > 0);
    const isBusy = runningTasks > 0 || comfyBusy;
    if (state.busy !== isBusy) {
      state.busy = isBusy;
      updateBusyUi();
    } else {
      updateBusyUi();
    }

    if (state.prevRunning > 0 && runningTasks < state.prevRunning) {
      fetchVideos();
    }
    state.prevRunning = runningTasks;

    // Also poll local settings/auto-migrator state so auto-migrated videos appear automatically
    try {
      const localMeta = await localApi('/settings');
      if (localMeta.settings && typeof localMeta.settings.auto_migrate === 'boolean') {
        $('v-auto-migrate').checked = localMeta.settings.auto_migrate;
      }
      renderKeepaliveBtn(localMeta.settings, localMeta.keepalive_state);
      const migratedAt = localMeta.auto_state?.last_migrated_at || '';
      if (migratedAt && migratedAt !== state.lastAutoMigratedAt) {
        const hadPrev = Boolean(state.lastAutoMigratedAt);
        state.lastAutoMigratedAt = migratedAt;
        if (hadPrev) {
          await fetchVideos();
          const names = (localMeta.auto_state?.last_migrated || []).join(', ');
          if (names) notice(`已自动迁移到本地并清理远程：${names}`);
        }
      }
    } catch (_) {}
  } catch (err) {
    $('remote-dot').classList.add('offline');
    $('remote-label').textContent = '远程未连接';
    $('comfy-status').textContent = '后端 :8191 未连通';
    $('comfy-status').dataset.state = 'error';
  }
}

function updateBusyUi() {
  const submitBtn = $('v-submit');
  submitBtn.disabled = state.busy;
  submitBtn.innerHTML = state.busy
    ? '<span aria-hidden="true">⏳</span> 正在生成中（仅支持串行）…'
    : '<span aria-hidden="true">✦</span> 生成视频';
  const dlgRedo = $('dlg-redo');
  if (dlgRedo) dlgRedo.disabled = state.busy;
  document.querySelectorAll('.v-card .v-mini-btn').forEach((btn) => {
    if (btn.tagName === 'BUTTON' && btn.textContent === '重做') {
      btn.disabled = state.busy;
    }
  });
}

async function fetchVideos() {
  const [remoteRes, localRes] = await Promise.allSettled([
    api('/videos'),
    localApi(''),
  ]);

  if (remoteRes.status === 'fulfilled') {
    state.remoteVideos = (remoteRes.value.videos || []).map((v) => ({ ...v, source: 'remote' }));
  } else {
    state.remoteVideos = [];
  }

  if (localRes.status === 'fulfilled') {
    state.localDir = localRes.value.dir || '';
    state.localVideos = (localRes.value.videos || []).map((v) => ({ ...v, source: 'local' }));
    if (localRes.value.settings && typeof localRes.value.settings.auto_migrate === 'boolean') {
      $('v-auto-migrate').checked = localRes.value.settings.auto_migrate;
    }
    if (localRes.value.auto_state?.last_migrated_at && !state.lastAutoMigratedAt) {
      state.lastAutoMigratedAt = localRes.value.auto_state.last_migrated_at;
    }
  } else {
    state.localVideos = [];
  }

  state.videos = [...state.remoteVideos, ...state.localVideos].sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  renderVideos();

  if (remoteRes.status === 'rejected' && state.localVideos.length === 0) {
    $('video-summary').textContent = '无法连接远程视频后端，请确认隧道和远程 ./manage start 已启动。';
    notice(remoteRes.reason?.message || '远程未连接', true);
  }
}

async function fetchModels() {
  try {
    const data = await api('/models');
    state.models = data.models || [];
    syncModelOptions();
  } catch (_) {}
}

async function fetchInputs() {
  try {
    const data = await api('/inputs');
    state.inputs = data.inputs || { images: [], videos: [], audio: [] };
    const imgs = state.inputs.images || [];
    const buildOptions = (withEmpty) => {
      const nodes = withEmpty ? [new Option('-- 不选择 --', '')] : [];
      imgs.forEach((i) => nodes.push(new Option(i.rel_path, i.rel_path)));
      return nodes;
    };
    const prevFirst = $('v-first').value;
    const prevLast = $('v-last').value;
    $('v-first').replaceChildren(...buildOptions(true));
    $('v-last').replaceChildren(...buildOptions(true));
    if (prevFirst) $('v-first').value = prevFirst;
    if (prevLast) $('v-last').value = prevLast;
    $('v-refs').replaceChildren(...buildOptions(false));
  } catch (_) {}
}

async function uploadImage(file, targetId) {
  if (!file) return;
  try {
    notice(`正在上传 ${file.name} 到远程 input/ui_uploads/ …`);
    const res = await api(`/upload?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      body: file,
    });
    await fetchInputs();
    if (targetId === 'v-refs') {
      Array.from($('v-refs').options).forEach((o) => { if (o.value === res.rel_path) o.selected = true; });
    } else if (targetId) {
      $(targetId).value = res.rel_path;
    }
    notice(`上传成功：${res.rel_path}`);
  } catch (err) {
    notice(`上传失败：${err.message}`, true);
  }
}

document.querySelectorAll('#mode-tabs .mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => setMode(btn.dataset.mode));
});

$('v-model').addEventListener('change', updateModelHint);

$('v-auto-migrate').addEventListener('change', async () => {
  try {
    const enabled = $('v-auto-migrate').checked;
    await localApi('/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto_migrate: enabled }),
    });
    notice(enabled ? '已开启：生成完成后自动迁移到本地并清理远程。' : '已关闭自动迁移（视频将暂留在远程，可手动迁移）。');
  } catch (err) {
    notice(`保存设置失败：${err.message}`, true);
  }
});

$('v-prompt').addEventListener('input', () => {
  $('v-counter').textContent = `${$('v-prompt').value.length} / 2000`;
});

$('up-first').addEventListener('change', (e) => uploadImage(e.target.files[0], 'v-first'));
$('up-last').addEventListener('change', (e) => uploadImage(e.target.files[0], 'v-last'));
$('up-ref').addEventListener('change', (e) => uploadImage(e.target.files[0], 'v-refs'));

$('video-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  formError('');
  const payload = {
    mode: state.mode,
    model: $('v-model').value,
    prompt: $('v-prompt').value.trim(),
    size: $('v-size').value.trim(),
    seconds: $('v-seconds').value,
    fps: $('v-fps').value,
    steps: $('v-steps').value,
    seed: $('v-seed').value,
    name: $('v-name').value.trim(),
    gpu: $('v-gpu').value,
    audio: $('v-audio').checked,
  };
  if (state.mode === 'fl2va') {
    payload.first_image = $('v-first').value;
    payload.last_image = $('v-last').value;
  } else if (state.mode === 'ref2va') {
    payload.ref_images = Array.from($('v-refs').selectedOptions).map((o) => o.value);
  }

  $('v-submit').disabled = true;
  try {
    const res = await api('/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    notice(`已提交视频生成任务 (${res.task.id})。`);
    fetchStatus();
  } catch (err) {
    formError(err.message);
  } finally {
    $('v-submit').disabled = false;
  }
});

$('btn-keepalive').addEventListener('click', async () => {
  const next = !state.keepaliveEnabled;
  try {
    const res = await localApi('/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keepalive_enabled: next }),
    });
    renderKeepaliveBtn(res.settings, res.keepalive_state);
    if (next) {
      const ping = await localApi('/keepalive-ping', { method: 'POST' });
      renderKeepaliveBtn(res.settings, ping.keepalive_state);
      notice(`已开启后台定时保活（每 ${state.keepaliveInterval} 秒自动查询远程 GPU 状态，关掉网页也持续生效）。`);
    } else {
      notice('已关闭定时保活。');
    }
  } catch (err) {
    notice(`切换保活失败：${err.message}`, true);
  }
});

$('btn-interrupt').addEventListener('click', async () => {
  if (!confirm('确定中断当前 8190 ComfyUI 生成任务？')) return;
  try {
    await api('/comfy/interrupt', { method: 'POST' });
    notice('已发送中断指令。');
    fetchStatus();
  } catch (err) {
    notice(`中断失败：${err.message}`, true);
  }
});

$('btn-clear-queue').addEventListener('click', async () => {
  if (!confirm('确定清空 8190 等待队列？')) return;
  try {
    await api('/comfy/clear-queue', { method: 'POST' });
    notice('已清空等待队列。');
    fetchStatus();
  } catch (err) {
    notice(`清空失败：${err.message}`, true);
  }
});

$('btn-free').addEventListener('click', async () => {
  if (!confirm('确定卸载当前 8190 ComfyUI 缓存的模型以释放 GPU 0 显存？')) return;
  try {
    await api('/comfy/free', { method: 'POST' });
    notice('已释放当前 ComfyUI 显存缓存。');
    fetchStatus();
  } catch (err) {
    notice(`释放失败：${err.message}`, true);
  }
});

$('btn-refresh').addEventListener('click', () => {
  fetchStatus();
  fetchVideos();
  fetchInputs();
  notice('已刷新。');
});

$('v-search').addEventListener('input', renderVideos);
$('v-mode-filter').addEventListener('change', () => { state.selected.clear(); renderVideos(); });
$('v-source-filter').addEventListener('change', () => { state.selected.clear(); renderVideos(); });

$('v-select').addEventListener('click', () => {
  state.selecting = !state.selecting;
  state.selected.clear();
  renderVideos();
});

$('v-all').addEventListener('click', () => {
  visibleVideos().slice(0, 100).forEach((v) => state.selected.add(v.rel_path));
  renderVideos();
});

$('v-batch-migrate').addEventListener('click', async () => {
  const remoteItems = state.videos.filter((v) => state.selected.has(v.rel_path) && v.source === 'remote');
  await migrateVideos(remoteItems);
});

$('v-batch-delete').addEventListener('click', async () => {
  if (!state.selected.size) return;
  const selectedVideos = state.videos.filter((v) => state.selected.has(v.rel_path));
  const remoteItems = selectedVideos.filter((v) => v.source === 'remote').map((v) => ({ id: v.id, rel_path: v.rel_path }));
  const localNames = selectedVideos.filter((v) => v.source === 'local').map((v) => v.name);
  if (!confirm(`确定安全删除选中的 ${selectedVideos.length} 个视频（远程 ${remoteItems.length}、本地 ${localNames.length}）及其提示词详情？`)) return;
  $('v-batch-delete').disabled = true;
  try {
    let deletedCount = 0;
    let failedCount = 0;
    if (remoteItems.length) {
      const r = await api('/videos/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: remoteItems }),
      });
      deletedCount += r.deleted?.length || 0;
      failedCount += r.failed?.length || 0;
    }
    if (localNames.length) {
      const l = await localApi('/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ names: localNames }),
      });
      deletedCount += l.deleted?.length || 0;
      failedCount += l.failed?.length || 0;
    }
    state.selected.clear();
    await fetchVideos();
    notice(`已安全删除 ${deletedCount} 个视频${failedCount ? `（${failedCount} 个失败）` : ''}。`);
  } catch (err) {
    notice(`批量删除失败：${err.message}`, true);
    updateSelectionUi();
  }
});

$('dlg-close').addEventListener('click', closeDetailDialog);
$('video-dialog').addEventListener('cancel', closeDetailDialog);

$('dlg-migrate').addEventListener('click', async () => {
  if (!state.currentVideo || state.currentVideo.source !== 'remote') return;
  const v = state.currentVideo;
  closeDetailDialog();
  await migrateVideos([v]);
});

$('dlg-redo').addEventListener('click', () => {
  if (!state.currentVideo) return;
  const v = state.currentVideo;
  closeDetailDialog();
  redoVideo(v);
});

$('dlg-reuse').addEventListener('click', () => {
  if (!state.currentVideo) return;
  fillFormFromVideo(state.currentVideo);
  closeDetailDialog();
  notice('已将参数载入左侧表单，修改后即可重新生成。');
});

$('dlg-delete').addEventListener('click', async () => {
  const v = state.currentVideo;
  if (!v) return;
  const locText = v.source === 'local' ? '本地' : '远程';
  if (!confirm(`确定安全删除${locText}视频 ${v.name} 及其提示词详情文件？`)) return;
  try {
    if (v.source === 'local') {
      await localApi('/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: v.name }),
      });
    } else {
      await api('/videos/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: v.id, rel_path: v.rel_path }),
      });
    }
    closeDetailDialog();
    await fetchVideos();
    notice(`已安全删除${locText}视频：${v.name}`);
  } catch (err) {
    notice(`删除失败：${err.message}`, true);
  }
});

fetchStatus();
fetchModels();
fetchVideos();
fetchInputs();
setInterval(fetchStatus, 3000);
