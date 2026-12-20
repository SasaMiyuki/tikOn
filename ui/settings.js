import {storyRequest} from '/story-player.js';

const list = document.getElementById('model-list');
const notice = document.getElementById('model-notice');
const directory = document.getElementById('model-directory');
let starting = false;
let timer;

function size(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${(bytes / 1e3).toFixed(1)} KB`;
}

function modelCard(model, active, openDetails) {
  const article = document.createElement('article');
  article.className = 'model-settings-card panel';
  const heading = document.createElement('h2');
  heading.textContent = model.label;
  const missing = model.files.filter(file => file.state === 'missing');
  const blocked = model.files.some(file => ['different', 'custom_missing'].includes(file.state));
  const fullSize = model.files.reduce((total, file) => total + file.size, 0);
  const downloadSize = missing.reduce((total, file) => total + file.size, 0);
  const capability = document.createElement('p');
  capability.textContent = model.type;
  const description = document.createElement('p');
  description.textContent = `${size(fullSize)} · ${blocked ? '检查本地文件' :
    missing.length ? `待下载 ${size(downloadSize)}` : '模型文件齐全'}`;
  const runtime = document.createElement('p');
  runtime.textContent = model.runtime_missing.length ? `缺少运行环境文件：${model.runtime_missing.join('、')}` : '';
  runtime.hidden = !runtime.textContent;
  const details = document.createElement('details');
  details.dataset.model = model.id;
  details.open = openDetails.has(model.id);
  const title = document.createElement('summary');
  title.textContent = '模型文件和位置';
  const files = document.createElement('ul');
  const states = {present: '已找到', missing: '待下载', custom_missing: '自定义文件缺失', different: '文件大小不匹配'};
  for (const file of model.files) {
    const row = document.createElement('li');
    const name = document.createElement('strong');
    name.textContent = `${file.name} · ${states[file.state]}`;
    const path = document.createElement('small');
    path.textContent = file.path;
    row.append(name, path);
    files.append(row);
  }
  details.append(title, files);
  const actions = document.createElement('div');
  actions.className = 'model-settings-actions';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.dataset.download = model.id;
  button.textContent = model.job?.state === 'running' ? '下载中' :
    missing.length ? (model.job?.state === 'error' ? '重试下载' : '下载模型') : '已下载';
  button.disabled = starting || Boolean(active) || !missing.length || blocked;
  button.addEventListener('click', async () => {
    if (starting) return;
    starting = true;
    button.disabled = true;
    notice.textContent = '';
    try {
      await storyRequest('/api/model-downloads', {id: model.id});
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      starting = false;
      await refresh();
    }
  });
  const source = document.createElement('a');
  source.href = model.source;
  source.target = '_blank';
  source.rel = 'noopener noreferrer';
  source.textContent = '模型来源';
  actions.append(button, source);
  article.append(heading, capability, description, runtime, details);
  if (model.job?.state === 'running') {
    const progress = document.createElement('progress');
    progress.setAttribute('aria-label', model.label + '下载进度');
    progress.max = model.job.total;
    progress.value = model.job.received;
    const status = document.createElement('p');
    status.textContent = model.job.file ? `${model.job.file} · ${size(model.job.received)} / ${size(model.job.total)}` : '准备下载…';
    article.append(progress, status);
  } else if (model.job?.state === 'error') {
    const error = document.createElement('p');
    error.className = 'model-settings-error';
    error.textContent = model.job.message;
    article.append(error);
  }
  article.append(actions);
  return article;
}

async function refresh() {
  clearTimeout(timer);
  try {
    const {models, active, model_directory: modelDirectory} = await storyRequest('/api/model-downloads');
    directory.textContent = modelDirectory;
    const expanded = new Set([...list.querySelectorAll('details[open]')].map(details => details.dataset.model));
    const focused = document.activeElement?.dataset?.download;
    list.replaceChildren(...models.map(model => modelCard(model, active, expanded)));
    if (focused) list.querySelector(`[data-download="${CSS.escape(focused)}"]`)?.focus();
    if (notice.textContent === '正在读取模型清单…') notice.textContent = '';
    if (active) timer = setTimeout(refresh, 1200);
  } catch (error) {
    notice.textContent = error.message;
    timer = setTimeout(refresh, 2500);
  }
}

refresh();
