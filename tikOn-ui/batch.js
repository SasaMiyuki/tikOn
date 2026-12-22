import { showImageDetail, showReferenceDetail } from '/image-detail.js';

const $ = id => document.getElementById(id);
const prompts = $('batch-prompts');
const form = $('batch-form');
const mainFile = $('batch-main');
const refFiles = $('batch-refs');
const model = $('image-model');
const modelHelp = {
  flux: '上传主图，可再添加两张辅助参考图。',
  krea2: '直接按提示词生成图片。',
  zimage: '上传一张图进行重绘，留空时按提示词出图。',
  'krea2-zimage': 'Krea 2 先按提示词生成底图，Z-Image 再重绘。生成后可对比两张图。'
};
const statusLabels = {queued: '排队中', running: '生成中', done: '已完成', error: '失败'};
let previewUrls = [];
let busy = false;
let groups = [];
let modelInfo = {};

function selectedMainImages() {
  return ['flux', 'zimage'].includes(model.value) ? Array.from(mainFile.files) : [];
}

function updateModel() {
  for (const option of model.options) {
    if (modelInfo[option.value]) option.textContent = modelInfo[option.value].label;
  }
  const mode = model.value;
  const customSize = mode === 'krea2-zimage';
  $('combo-dimensions').hidden = !customSize;
  $('batch-size-field').hidden = customSize;
  $('batch-width').disabled = $('batch-height').disabled = !customSize;
  const hasInput = mode === 'flux' || mode === 'zimage';
  mainFile.required = mode === 'flux';
  $('main-image-fields').hidden = !hasInput;
  $('aux-image-fields').hidden = mode !== 'flux';
  $('main-image-label').textContent = mode === 'flux' ? '主图' : '重绘原图（可选）';
  $('strength-fields').hidden = mode !== 'krea2-zimage' && !(mode === 'zimage' && mainFile.files.length);
  const missing = modelInfo[mode]?.missing.length;
  $('model-help').textContent = modelHelp[mode] + (missing ? ' 模型文件还在准备。' : '');
  updateReferences();
  numberRows();
}

model.addEventListener('change', () => {
  localStorage.setItem('workbench-image-model', model.value);
  errorMessage('');
  updateModel();
  request('/api/image-models').then(data => {
    modelInfo = data;
    updateModel();
  }).catch(() => {});
});
$('strength').addEventListener('input', () => {
  $('strength-value').value = $('strength').value;
});

function submitLabel() {
  const count = Math.max(prompts.children.length, selectedMainImages().length);
  return count > 1 ? `✦ 按顺序生成 ${count} 张` : '✦ 生成图片';
}

function create(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function errorMessage(message) {
  $('error').textContent = message;
  $('error').hidden = !message;
}

function setBusy(value) {
  busy = value;
  $('batch-fields').disabled = value;
  $('batch-submit').textContent = value ? '正在生成…' : submitLabel();
}

function numberRows() {
  Array.from(prompts.children).forEach((row, index) => {
    row.querySelector('.batch-n').textContent = String(index + 1).padStart(2, '0');
    row.querySelector('textarea').setAttribute('aria-label', `提示词 ${index + 1}`);
    row.querySelector('.batch-up').disabled = index === 0;
    row.querySelector('.batch-down').disabled = index === prompts.children.length - 1;
  });
  $('batch-add').disabled = prompts.children.length >= 12 || selectedMainImages().length > 1;
  if (!busy) $('batch-submit').textContent = submitLabel();
}

function addPrompt({title = '', prompt = ''} = {}) {
  if (prompts.children.length >= 12) return;
  const row = create('li', '', 'batch-entry');
  const header = create('div', '', 'batch-entry-head');
  const nameField = create('input');
  nameField.placeholder = '标题（可选）';
  nameField.setAttribute('aria-label', '提示词标题');
  nameField.maxLength = 60;
  nameField.value = title;
  const button = (label, name, action, css = '') => {
    const element = create('button', label, `secondary ${css}`);
    element.type = 'button';
    element.title = name;
    element.setAttribute('aria-label', name);
    element.addEventListener('click', () => { action(); numberRows(); });
    return element;
  };
  header.append(create('span', '', 'batch-n'), nameField,
    button('↑', '上移', () => row.previousElementSibling?.before(row), 'batch-up'),
    button('↓', '下移', () => row.nextElementSibling?.after(row), 'batch-down'),
    button('移除', '移除这条提示词', () => row.remove()));
  const input = create('textarea');
  input.maxLength = 2000;
  input.placeholder = '例如：保留图 1 的角色，让她坐着并抬头。';
  input.value = prompt;
  input.rows = 2;
  row.append(header, input);
  prompts.append(row);
  numberRows();
}

function readPrompts() {
  return Array.from(prompts.children).map(row => ({title: row.querySelector('input').value.trim(),
    prompt: row.querySelector('textarea').value.trim()}));
}

async function request(url, value) {
  const options = value === undefined ? undefined : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(value)};
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '本地工作台没有完成请求。');
  return data;
}

$('batch-add').addEventListener('click', () => addPrompt());

function loadGroup(id) {
  const group = groups.find(entry => entry.id === id);
  if (!group) return;
  prompts.replaceChildren();
  for (const entry of group.prompts) addPrompt(entry);
}

$('active-group').addEventListener('change', event => loadGroup(event.target.value));

function updateReferences() {
  for (const url of previewUrls) URL.revokeObjectURL(url);
  previewUrls = [];
  const photos = $('batch-references');
  photos.replaceChildren();
  const mains = selectedMainImages();
  const files = [...mains, ...(model.value === 'flux' ? Array.from(refFiles.files) : [])];
  for (const [index, file] of files.entries()) {
    if (!file) continue;
    const card = create('figure');
    const title = index < mains.length ? `主图 ${index + 1}` : `辅助图 ${index - mains.length + 1}`;
    const button = create('button', '', 'reference-preview');
    button.type = 'button';
    button.setAttribute('aria-label', `查看${title}`);
    const image = create('img');
    image.alt = file.name;
    image.src = URL.createObjectURL(file);
    previewUrls.push(image.src);
    button.addEventListener('click', () => showReferenceDetail(title, image.src, file));
    button.append(image);
    card.append(button, create('figcaption', title));
    photos.append(card);
  }
}

mainFile.addEventListener('change', updateModel);
refFiles.addEventListener('change', () => {
  errorMessage('');
  if (refFiles.files.length > 2) {
    refFiles.value = '';
    errorMessage('最多可以添加两张辅助参考图。');
  }
  updateReferences();
});

function encode(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function display(batch) {
  $('batch-progress').hidden = false;
  const finished = batch.items.filter(item => item.state === 'done' || item.state === 'error').length;
  const failed = batch.items.filter(item => item.state === 'error').length;
  $('batch-meter').value = finished;
  $('batch-meter').max = batch.items.length;
  $('batch-status').dataset.state = batch.state === 'error' || failed ? 'error' : batch.state;
  $('batch-status').textContent = batch.state === 'running' ? `${finished} / ${batch.items.length} · 生成中`
    : batch.state === 'error' ? '批次已停止' : `${finished - failed} 张完成${failed ? ` · ${failed} 条失败` : ''}`;
  const queue = $('batch-queue');
  queue.replaceChildren();
  for (const [index, item] of batch.items.entries()) {
    const row = create('li', `${index + 1}. ${item.title} · ${statusLabels[item.state]}`);
    row.dataset.state = item.state;
    if (item.state === 'running' && item.stage) row.append(` · ${item.stage}`);
    if (item.state === 'error') {
      if (item.message) row.append(` · ${item.message}`);
      const log = create('a', ' 查看日志');
      log.href = `/api/jobs/${item.id}/run.log`;
      log.target = '_blank';
      log.rel = 'noopener';
      row.append(log);
    }
    queue.append(row);
  }
  $('batch-empty').hidden = true;
  const gallery = $('open-gallery');
  gallery.hidden = batch.state === 'running' || !batch.items.some(item => item.state === 'done');
  gallery.href = `/gallery?batch=${batch.id}`;
  const image = $('single-result');
  const download = $('single-download');
  const single = batch.items.length === 1 && batch.items[0].state === 'done';
  $('single-comparison').hidden = !single;
  $('single-details').hidden = !single;
  $('single-details').onclick = $('single-image-detail').onclick = null;
  $('single-reference-detail').onclick = null;
  download.hidden = !single;
  if (single) {
    const item = batch.items[0];
    const url = `/api/jobs/${item.id}/result.png`;
    if (image.getAttribute('src') !== url) image.src = url;
    const compare = item.has_stage1 || batch.reference_count;
    $('single-reference-figure').hidden = !compare;
    $('single-comparison').classList.toggle('text-result', !compare);
    if (compare) {
      const reference = item.has_stage1 ? `/api/jobs/${item.id}/stage1.png` : `/api/batches/${batch.id}/reference.png`;
      const caption = item.has_stage1 ? 'Krea 2 底图' : '参考原图';
      $('single-reference-caption').textContent = caption;
      if ($('single-reference').getAttribute('src') !== reference) $('single-reference').src = reference;
      $('single-reference-detail').onclick = () => {
        if (item.has_stage1) {
          showImageDetail({...item, title: caption, model_label: modelInfo.krea2?.label ?? 'Krea 2 Turbo NSFW',
            strength: undefined, duration_seconds: undefined}, reference);
        } else showReferenceDetail(caption, reference);
      };
    } else $('single-reference').removeAttribute('src');
    download.href = `${url}?download=1`;
    $('single-details').onclick = $('single-image-detail').onclick = () => showImageDetail(item, url);
  }
  if (batch.message) errorMessage(batch.message);
}

async function watch(id) {
  while (true) {
    const batch = await request(`/api/batches/${id}`);
    display(batch);
    if (batch.state !== 'running') return;
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  const mode = model.value;
  const mains = selectedMainImages();
  const multiple = mains.length > 1;
  const refs = mode === 'flux' ? Array.from(refFiles.files) : [];
  const entries = readPrompts();
  if ((mode === 'flux' && !mains.length) || !entries.length || entries.some(entry => !entry.prompt)) {
    errorMessage(mode === 'flux' ? '请选择主图，并填写每条提示词。' : '请填写每条提示词。');
    return;
  }
  if (mains.length > 12 || (multiple && entries.length !== 1)) {
    errorMessage(mains.length > 12 ? '每批最多可上传 12 张主图。' : '多张主图共用一条提示词，请保留一条。');
    return;
  }
  const images = mains.length ? [...mains, ...refs] : [];
  if (images.some(file => file.size > 16 * 1024 * 1024) || images.reduce((sum, item) => sum + item.size, 0) > 32 * 1024 * 1024) {
    errorMessage('单张图片最多 16 MB，所有图片合计最多 32 MB。');
    return;
  }
  setBusy(true);
  errorMessage('');
  try {
    const [encodedMains, references] = await Promise.all([Promise.all(mains.map(encode)), Promise.all(refs.map(encode))]);
    const batch = await request('/api/batches', {image: multiple ? null : (encodedMains[0] ?? null),
      images: multiple ? encodedMains : [], references,
      model: mode, strength: $('strength').value, prompts: entries, size: $('batch-size').value, seed: $('batch-seed').value,
      ...(mode === 'krea2-zimage' ? {width: Number($('batch-width').value), height: Number($('batch-height').value)} : {})});
    localStorage.setItem('flux-last-batch', batch.id);
    await watch(batch.id);
  } catch (error) { errorMessage(error.message); }
  finally { setBusy(false); }
});

async function restore() {
  const previous = localStorage.getItem('workbench-image-model');
  if (Object.hasOwn(modelHelp, previous)) model.value = previous;
  updateModel();
  setBusy(true);
  try {
    [groups, modelInfo] = await Promise.all([request('/api/groups'), request('/api/image-models')]);
    updateModel();
    const picker = $('active-group');
    for (const group of groups) picker.append(new Option(`${group.name} · ${group.prompts.length} 条`, group.id));
    const requested = new URLSearchParams(location.search).get('group');
    if (groups.some(group => group.id === requested)) {
      picker.value = requested;
      loadGroup(requested);
    } else addPrompt();
    const id = localStorage.getItem('flux-last-batch');
    if (/^[a-f0-9]{16}$/.test(id ?? '')) await watch(id);
  } catch (error) {
    if (!prompts.children.length) addPrompt();
    errorMessage(error.message);
  } finally { setBusy(false); }
}

restore();
