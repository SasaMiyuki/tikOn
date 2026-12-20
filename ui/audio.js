const $ = id => document.getElementById(id);
const form = $('audio-form');
const text = $('text');
const model = $('audio-model');
const speed = $('speed');
const speak = $('speak');
const state = $('audio-state');
const player = $('player');
const download = $('audio-download');
let busy = false;

function applyModel() {
  const fish = model.value === 'fish-s2';
  $('kokoro-controls').hidden = fish;
  $('fish-tags').hidden = !fish;
  if (fish) text.removeAttribute('lang');
  else text.lang = 'ja';
}

function showError(message) {
  $('error').hidden = !message;
  $('error').textContent = message;
}

function setBusy(value) {
  busy = value;
  for (const control of [text, model, speed, speak, ...$('fish-tags').querySelectorAll('button')]) control.disabled = value;
  speak.textContent = value ? '正在生成…' : '♪  生成配音';
}

function display(status) {
  state.dataset.state = status.state;
  state.textContent = {running: '正在生成', done: '生成完成', error: '生成失败'}[status.state];
  const isDone = status.state === 'done';
  $('audio-placeholder').hidden = isDone;
  $('audio-placeholder').querySelector('p').textContent = status.state === 'running' ? '正在合成配音…' : '生成后可在这里试听';
  $('audio-ready').hidden = !isDone;
  $('audio-log').hidden = status.state !== 'error';
  if (!isDone) {
    player.removeAttribute('src');
    player.load();
    download.removeAttribute('href');
    download.setAttribute('aria-disabled', 'true');
    if (status.state === 'error') {
      $('audio-log').href = `/api/audio/${status.id}/run.log`;
      showError(status.message);
    }
    return;
  }
  const url = `/api/audio/${status.id}/result.wav`;
  player.src = url;
  download.href = `${url}?download=1`;
  download.removeAttribute('aria-disabled');
  $('spoken-text').textContent = status.text;
  if (status.model === 'fish-s2') $('spoken-text').removeAttribute('lang');
  else $('spoken-text').lang = 'ja';
  const fields = [['模型', status.model_label ?? 'Kokoro 82M'], ['音色', status.voice],
    ['音频时长', `${status.duration_seconds.toFixed(2)} 秒`], ['生成耗时', `${status.elapsed_seconds.toFixed(1)} 秒`],
    ['格式', `${status.format} · ${status.sample_rate / 1000} kHz · ${status.channels === 1 ? '单声道' : status.channels + ' 声道'}`]];
  if (status.speed != null) fields.splice(2, 0, ['语速', `${status.speed.toFixed(2)}×`]);
  if (status.backend) fields.push(['推理设备', status.backend]);
  const list = $('audio-detail');
  list.replaceChildren();
  for (const [label, value] of fields) {
    const term = document.createElement('dt');
    const entry = document.createElement('dd');
    term.textContent = label;
    entry.textContent = value;
    list.append(term, entry);
  }
}

async function readJson(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '本地服务返回错误');
  return data;
}

async function watch(id) {
  for (;;) {
    const status = await readJson(`/api/audio/${id}`);
    if (status.state !== 'running') { display(status); return; }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

text.addEventListener('input', () => $('audio-count').textContent = `${text.value.length} / 600`);
model.addEventListener('change', () => {
  localStorage.setItem('workbench-audio-model', model.value);
  applyModel();
});
$('fish-tags').addEventListener('click', event => {
  const tag = event.target.closest('button[data-tag]')?.dataset.tag;
  if (!tag || busy) return;
  const start = text.selectionStart;
  const end = text.selectionEnd;
  const prefix = start && !/\s/.test(text.value[start - 1]) ? ' ' : '';
  const insert = prefix + tag + ' ';
  if (text.value.length - (end - start) + insert.length > text.maxLength) {
    showError('台词和语气标记合计最多 600 个字符。');
    return;
  }
  text.setRangeText(insert, start, end, 'end');
  text.dispatchEvent(new Event('input'));
  text.focus();
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  if (!text.value.trim()) { showError('请先输入台词。'); return; }
  showError('');
  setBusy(true);
  try {
    const job = await readJson('/api/audio', {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({model: model.value, text: text.value.trim(), speed: speed.value})});
    localStorage.setItem('kokoro-last-job', job.id);
    display(job);
    await watch(job.id);
  } catch (error) {
    state.textContent = '生成失败';
    state.dataset.state = 'error';
    showError(error.message);
  } finally { setBusy(false); }
});

async function restore() {
  if (localStorage.getItem('workbench-audio-model') === 'fish-s2') model.value = 'fish-s2';
  applyModel();
  const id = localStorage.getItem('kokoro-last-job');
  if (!/^[a-f0-9]{16}$/.test(id ?? '')) return;
  try {
    const status = await readJson(`/api/audio/${id}`);
    if (busy) return;
    display(status);
    if (status.state === 'running') {
      setBusy(true);
      try { await watch(id); }
      finally { setBusy(false); }
    }
  } catch { localStorage.removeItem('kokoro-last-job'); }
}
restore();
