const byId = id => document.getElementById(id);
const form = byId('edit-form');
const input = byId('image');
const promptInput = byId('prompt');
const state = byId('state');
const download = byId('download');
const dialog = byId('detail-dialog');
let selectedFile;
let auxiliaryFiles = [];
let originalUrl;
let current;
let busy = false;

function errorMessage(message) {
  byId('error').textContent = message;
  byId('error').hidden = !message;
}

function setStatus(label, type) {
  state.textContent = label;
  state.dataset.state = type;
}

function displayImage(id, url) {
  const view = byId(id);
  if (url) view.src = url;
  else view.removeAttribute('src');
  view.hidden = !url;
  byId(`${id}-hint`).hidden = Boolean(url);
}

function setBusy(value) {
  busy = value;
  for (const control of form.querySelectorAll('input,select,textarea,button')) control.disabled = value;
  byId('submit').textContent = value ? '生成中…' : '✦  生成图片';
}

function updateOutput(status) {
  current = status;
  byId('details-button').disabled = !status || status.state === 'running';
  if (status?.state === 'done') {
    const url = `/api/jobs/${status.id}/result.png`;
    displayImage('result', url);
    download.href = `${url}?download=1`;
    download.removeAttribute('aria-disabled');
    setStatus('生成完成', 'done');
  } else {
    displayImage('result', null);
    download.removeAttribute('href');
    download.setAttribute('aria-disabled', 'true');
    if (status?.state === 'error') {
      setStatus('生成失败', 'error');
      errorMessage(status.message);
    } else if (status?.state === 'running') {
      setStatus('正在生成', 'running');
      byId('result-hint').querySelector('small').textContent = '正在运行本地模型…';
    } else setStatus(selectedFile ? '可以生成' : '等待输入', 'ready');
  }
  if (status?.state !== 'running') byId('result-hint').querySelector('small').textContent = '结果将出现在这里';
}

function selectFile(file) {
  if (!file || busy) return;
  if (!/\.(png|jpe?g|webp)$/i.test(file.name) || file.size > 16 * 1024 * 1024) {
    errorMessage('请选择 16 MB 以内的 PNG、JPG 或 WebP 图片。');
    return;
  }
  errorMessage('');
  selectedFile = file;
  if (originalUrl) URL.revokeObjectURL(originalUrl);
  originalUrl = URL.createObjectURL(file);
  displayImage('original', originalUrl);
  byId('file-label').textContent = file.name;
  updateOutput(null);
}

function renderReferences() {
  byId('reference-count').textContent = `${auxiliaryFiles.length} / 2`;
  const list = byId('reference-list');
  list.replaceChildren();
  auxiliaryFiles.forEach((item, index) => {
    const row = document.createElement('li');
    const preview = document.createElement('img');
    preview.src = item.url;
    preview.alt = '';
    const label = document.createElement('span');
    label.textContent = `图 ${index + 2} · ${item.file.name}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'secondary';
    remove.textContent = '移除';
    remove.addEventListener('click', () => {
      if (busy) return;
      URL.revokeObjectURL(item.url);
      auxiliaryFiles = auxiliaryFiles.filter(file => file !== item);
      renderReferences();
    });
    row.append(preview, label, remove);
    list.append(row);
  });
}

byId('references').addEventListener('change', event => {
  const incoming = Array.from(event.target.files);
  event.target.value = '';
  if (busy || !incoming.length) return;
  if (auxiliaryFiles.length + incoming.length > 2) {
    errorMessage('最多可以添加两张辅助参考图。');
    return;
  }
  if (incoming.some(file => !/\.(png|jpe?g|webp)$/i.test(file.name) || file.size > 16 * 1024 * 1024)) {
    errorMessage('请选择 16 MB 以内的 PNG、JPG 或 WebP 图片。');
    return;
  }
  auxiliaryFiles.push(...incoming.map(file => ({file, url: URL.createObjectURL(file)})));
  errorMessage('');
  renderReferences();
});

input.addEventListener('change', () => selectFile(input.files[0]));
promptInput.addEventListener('input', () => byId('counter').textContent = `${promptInput.value.length} / 2000`);
const drop = byId('drop');
drop.addEventListener('dragover', event => { event.preventDefault(); if (!busy) drop.classList.add('drag'); });
drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
drop.addEventListener('drop', event => {
  event.preventDefault();
  drop.classList.remove('drag');
  selectFile(event.dataTransfer.files[0]);
});

function encode(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function readJSON(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? '本地服务返回错误');
  return body;
}

async function watch(id) {
  for (;;) {
    const status = await readJSON(`/api/jobs/${id}`);
    updateOutput(status);
    if (status.state !== 'running') return;
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  if (!selectedFile || !promptInput.value.trim()) {
    errorMessage('请先选一张参考图，并写下想做的修改。');
    return;
  }
  if (auxiliaryFiles.reduce((total, item) => total + item.file.size, selectedFile.size) > 32 * 1024 * 1024) {
    errorMessage('主图和辅助图合计最大支持 32 MB。');
    return;
  }
  errorMessage('');
  setBusy(true);
  try {
    const status = await readJSON('/api/jobs', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({image: await encode(selectedFile), references: await Promise.all(auxiliaryFiles.map(item => encode(item.file))), prompt: promptInput.value.trim(),
        size: byId('size').value, seed: byId('seed').value})
    });
    localStorage.setItem('flux-last-job', status.id);
    updateOutput(status);
    await watch(status.id);
  } catch (error) {
    errorMessage(error.message || '无法连接本地服务，请刷新后重试。');
  } finally { setBusy(false); }
});

byId('details-button').addEventListener('click', () => {
  if (!current) return;
  const fields = [['模型', 'FLUX.2 Klein 4B · GGUF Q4'], ['提示词', current.prompt],
    ['参考图片', `${current.reference_count ?? 1} 张（含主图）`],
    ['长边设置', `${current.size} px`], ['种子', current.seed], ['采样', 'Euler · 4 步']];
  if (current.dimensions) fields.push(['实际尺寸', `${current.dimensions} 像素`]);
  const metrics = current.metrics?.match(/\| ([\d.]+)s \| GPU baseline (\d+) MiB \| GPU peak (\d+) MiB/);
  if (metrics) fields.push(['生成耗时', `${metrics[1]} 秒`], ['整卡显存峰值', `${metrics[3]} MiB`]);
  if (current.message) fields.push(['状态', current.message]);
  const list = byId('detail-list');
  list.replaceChildren();
  for (const [label, value] of fields) {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    list.append(term, description);
  }
  byId('log-link').href = `/api/jobs/${current.id}/run.log`;
  byId('log-link').hidden = false;
  dialog.showModal();
});
byId('close-details').addEventListener('click', () => dialog.close());

async function restore() {
  const id = localStorage.getItem('flux-last-job');
  if (!/^[a-f0-9]{16}$/.test(id ?? '')) return;
  try {
    const status = await readJSON(`/api/jobs/${id}`);
    if (selectedFile || busy) return;
    displayImage('original', `/api/jobs/${id}/reference.png`);
    byId('file-label').textContent = '可选择新图片';
    updateOutput(status);
    if (status.state === 'running') {
      setBusy(true);
      try { await watch(id); }
      finally { setBusy(false); }
    }
  } catch { localStorage.removeItem('flux-last-job'); }
}
restore();
