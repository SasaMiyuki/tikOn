import {storyAudio, storyCarousel, storyRequest as request} from '/story-player.js';

const byId = id => document.getElementById(id);
const form = byId('story-form');
const images = byId('images');
const history = byId('history');
const feed = byId('feed');
const musicMode = byId('music-mode');
const musicUpload = byId('music-upload');
const redoDialog = byId('story-redo');
const redoContent = byId('redo-content');
const redoMessage = byId('redo-message');
const redoOpen = byId('redo-open');
const redoVoice = byId('redo-voice');
const deletePage = byId('delete-page');
const pageMessage = byId('page-action-message');
const audio = storyAudio(byId('voice'), byId('music'), byId('voice-button'), byId('music-button'), byId('voice-playback'));
let models;
let carousel;
let openedId;
let watching = 0;
let redoStory;
let redoSelected = 0;
let redoKey;
let redoBusy = false;
let editingPage = false;

function readyCandidates(story) {
  return story.image_retry?.items.filter(item => item.state === 'ready') || [];
}

function imageUrl(story, page) {
  const version = story.pages[page - 1].image_revision;
  return `/api/stories/${story.id}/${page}/result.png${version ? '?v=' + version : ''}`;
}

function redoButton(label, handler, className = 'secondary') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.addEventListener('click', handler);
  return button;
}

function retryChooser(story) {
  const list = document.createElement('div');
  list.className = 'story-redo-list';
  const choices = [];
  const submit = redoButton('生成候选图', async () => {
    if (redoBusy) return;
    redoBusy = true;
    submit.disabled = true;
    try {
      const pages = choices.filter(choice => choice.check.checked)
        .map(({number, prompt}) => ({page: number, prompt: prompt.value.trim()}));
      if (pages.some(page => !page.prompt)) throw new Error('请填写选中页的改图提示词。');
      const latest = await request('/api/stories/redo-images', {id: story.id, pages, page_revision: story.page_revision});
      if (openedId === story.id) {
        render(latest);
        open(story.id).catch(error => showError(error.message));
      }
    } catch (error) {
      redoMessage.textContent = error.message;
      submit.disabled = false;
    } finally {
      redoBusy = false;
    }
  }, 'primary');
  story.pages.forEach((page, index) => {
    if (!page.image) return;
    const number = index + 1;
    const row = document.createElement('div');
    row.className = 'story-redo-pick';
    const label = document.createElement('label');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = index === redoSelected;
    const image = document.createElement('img');
    image.src = imageUrl(story, number);
    image.alt = '';
    label.append(check, image, `第 ${number} 页${page.title ? ' · ' + page.title : ''}`);
    const prompt = document.createElement('textarea');
    prompt.rows = 2;
    prompt.maxLength = 4096;
    prompt.value = page.edit || '';
    prompt.disabled = !check.checked;
    prompt.setAttribute('aria-label', `第 ${number} 页改图提示词`);
    check.addEventListener('change', () => {
      prompt.disabled = !check.checked;
      submit.disabled = !choices.some(choice => choice.check.checked);
    });
    choices.push({number, check, prompt});
    row.append(label, prompt);
    list.append(row);
  });
  submit.disabled = !choices.some(choice => choice.check.checked);
  list.append(submit);
  return list;
}

function comparison(story, item) {
  const number = item.page;
  const retryId = story.image_retry.id;
  const row = document.createElement('section');
  row.className = 'story-redo-result';
  const title = document.createElement('h2');
  title.textContent = `第 ${number} 页`;
  const compare = document.createElement('div');
  compare.className = 'story-redo-compare';
  for (const [label, source] of [
    ['当前图', imageUrl(story, number)],
    ['候选图', `/api/stories/${story.id}/${number}/candidate.png?v=${retryId}`],
  ]) {
    const figure = document.createElement('figure');
    const heading = document.createElement('figcaption');
    heading.textContent = label;
    const image = document.createElement('img');
    image.src = source;
    image.alt = `第 ${number} 页${label}`;
    figure.append(heading, image);
    compare.append(figure);
  }
  const buttons = document.createElement('div');
  buttons.className = 'story-redo-actions';
  async function decide(action) {
    if (redoBusy) return;
    redoBusy = true;
    for (const button of redoContent.querySelectorAll('button')) button.disabled = true;
    try {
      const latest = await request('/api/stories/decide-images', {
        id: story.id, retry_id: retryId, pages: [number], action, page_revision: story.page_revision,
      });
      const activeDialog = redoDialog.open && redoStory?.id === story.id;
      if (activeDialog && !readyCandidates(latest).length) redoDialog.close();
      if (openedId === story.id) render(latest);
      if (activeDialog && !redoDialog.open) redoOpen.focus();
    } catch (error) {
      redoMessage.textContent = error.message;
      for (const button of redoContent.querySelectorAll('button')) button.disabled = false;
    } finally {
      redoBusy = false;
    }
  }
  buttons.append(redoButton('替换这张', () => decide('apply'), 'secondary story-redo-apply'),
    redoButton('保留原图', () => decide('discard')));
  row.append(title, compare, buttons);
  return row;
}

function renderRedo(story) {
  redoStory = story;
  const retry = story.image_retry;
  const key = JSON.stringify(retry);
  if (key === redoKey) return;
  redoKey = key;
  const ready = readyCandidates(story);
  const failures = retry?.items.filter(item => item.state === 'error').map(item => `第 ${item.page} 页`) || [];
  if (retry?.state === 'running') {
    byId('redo-title').textContent = '正在生成候选图';
    const current = retry.items.find(item => item.state === 'running');
    redoMessage.textContent = current ? `正在生成第 ${current.page} 页…` : '候选图准备中…';
    redoContent.replaceChildren();
  } else if (ready.length) {
    byId('redo-title').textContent = '对比当前图和候选图';
    redoMessage.textContent = failures.length ? `${failures.join('、')}生成失败，已保留原图。` : '逐张决定是否替换。';
    const list = document.createElement('div');
    list.className = 'story-redo-list';
    list.append(...ready.map(item => comparison(story, item)));
    redoContent.replaceChildren(list);
  } else {
    byId('redo-title').textContent = '重生成图片';
    redoMessage.textContent = retry?.message || (failures.length ? `${failures.join('、')}生成失败，已保留原图。`
      : '选择要重生成的页面，可以修改每页的改图提示词。');
    redoContent.replaceChildren(retryChooser(story));
  }
}

function openRedo(story, page) {
  if (story.state !== 'done' || redoDialog.open) return;
  redoSelected = page;
  redoKey = null;
  renderRedo(story);
  redoDialog.showModal();
}

redoOpen.addEventListener('click', () => openRedo(...carousel.read()));

function pageNotice(message = '') {
  pageMessage.textContent = message;
  pageMessage.hidden = !message;
}

function setPage(story, index) {
  audio.setVoice(story, index);
  const ready = story.state === 'done';
  const busy = editingPage || story.voice_retry?.state === 'running' || story.image_retry?.state === 'running';
  redoVoice.hidden = deletePage.hidden = !ready;
  redoVoice.disabled = busy || !story.pages[index]?.narration?.trim();
  deletePage.disabled = busy || story.pages.length < 2 || readyCandidates(story).length > 0;
  deletePage.title = story.pages.length < 2 ? '作品至少保留一页'
    : readyCandidates(story).length ? '请先处理待确认的候选图' : '';
}

async function editPage(deleting) {
  const [story, index] = carousel.read();
  const page = index + 1;
  if (deleting && !confirm(`删除第 ${page} 页？图片、文案和对应旁白会一起移到本地回收目录。`)) return;
  editingPage = true;
  setPage(story, index);
  pageNotice();
  try {
    const endpoint = deleting ? 'delete-page' : 'redo-voice';
    const updated = await request('/api/stories/' + endpoint, {id: story.id, page, page_revision: story.page_revision});
    if (openedId !== story.id) return;
    render(updated);
    if (deleting) {
      pageNotice(`已删除第 ${page} 页及对应旁白。`);
      await refreshHistory(story.id);
    } else {
      await open(story.id);
    }
  } catch (error) {
    if (openedId === story.id) pageNotice(error.message);
  } finally {
    editingPage = false;
    if (carousel) setPage(...carousel.read());
  }
}

redoVoice.addEventListener('click', () => editPage(false));
deletePage.addEventListener('click', () => editPage(true));

function fileData(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function showError(message = '') {
  byId('error').textContent = message;
  byId('error').hidden = !message;
}

function render(story) {
  if (openedId !== story.id) pageNotice();
  const retry = story.voice_retry;
  if (retry?.state === 'running') pageNotice(`正在重生成第 ${retry.page} 页旁白…`);
  else if (retry?.state === 'done') pageNotice(`第 ${retry.page} 页旁白已更新。`);
  else if (retry?.state === 'error') pageNotice(`第 ${retry.page} 页旁白生成失败，原旁白已保留。${retry.message || ''}`);
  byId('progress').textContent = story.state === 'done' ? '作品已生成'
    : story.state === 'error' ? `生成中断 · ${story.message}` : story.stage;
  const pending = readyCandidates(story).length;
  redoOpen.hidden = story.state !== 'done' || !story.pages.some(page => page.image);
  redoOpen.textContent = story.image_retry?.state === 'running' ? '查看重生成进度' : pending ? `对比候选图（${pending}）` : '重生成图片';
  if (redoDialog.open && redoStory?.id === story.id) renderRedo(story);
  if (models) {
    const image = models.image[story.image_model || 'flux']?.label;
    const text = models.text[story.text_model || 'qwen3-instruct']?.label;
    const voice = models.voice[story.voice_model || 'fish-s2']?.label;
    const music = story.music_mode === 'upload' ? story.music_title
      : models.music[story.music_model || (story.music ? 'stable-audio-3-small-music' : '')]?.label;
    byId('used-models').textContent = [image, text, voice, music].filter(Boolean).join(' / ');
  }
  feed.hidden = !story.pages.length;
  audio.setMusic(story);
  if (openedId === story.id) {
    carousel.update(story);
    return;
  }
  openedId = story.id;
  carousel = storyCarousel(story, setPage, openRedo);
  feed.replaceChildren(carousel.element);
}

async function refreshHistory(selected) {
  const list = await request('/api/stories');
  history.replaceChildren(new Option('选择作品', ''), ...list.map(story =>
    new Option(story.pages[0]?.title || story.brief.slice(0, 30), story.id)));
  history.value = selected || '';
  return list;
}

async function open(id) {
  const token = ++watching;
  while (id && token === watching) {
    const story = await request('/api/stories/' + id);
    if (token !== watching) return;
    render(story);
    if (story.state !== 'running' && story.image_retry?.state !== 'running' && story.voice_retry?.state !== 'running') {
      await refreshHistory(id);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 1800));
  }
}

history.addEventListener('change', () => {
  if (!history.value) return;
  open(history.value).catch(error => showError(error.message));
});
images.addEventListener('change', () => {
  byId('files').textContent = Array.from(images.files, file => file.name).join('、') || '1–6 张，合计最多 32 MB。';
});
function syncMusicFields() {
  const generating = musicMode.value === 'generate';
  const uploading = musicMode.value === 'upload';
  byId('music-generate').hidden = !generating;
  byId('music-prompt-fields').hidden = !generating;
  byId('music-upload-fields').hidden = !uploading;
  byId('music-model').disabled = !generating;
  byId('music-prompt').disabled = !generating;
  byId('seconds').disabled = !generating;
  musicUpload.disabled = !uploading;
}

musicMode.addEventListener('change', syncMusicFields);
byId('voice-model').addEventListener('change', event => {
  byId('voice-language').hidden = event.target.value !== 'kokoro';
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  const files = Array.from(images.files);
  if (!files.length || files.length > 6 || files.some(file => file.size > 16 * 1024 ** 2)
      || files.reduce((sum, file) => sum + file.size, 0) > 32 * 1024 ** 2) {
    showError('请选择 1–6 张图片，单张最多 16 MB，合计最多 32 MB。');
    return;
  }
  const mode = musicMode.value;
  const musicFile = mode === 'upload' ? musicUpload.files[0] : null;
  if (mode === 'upload' && (!musicFile || !musicFile.size || musicFile.size > 24 * 1024 ** 2)) {
    showError('请选择一个有效的配乐文件，最多 24 MB。');
    return;
  }
  showError();
  byId('submit').disabled = true;
  try {
    const job = await request('/api/stories', {
      images: await Promise.all(files.map(fileData)), brief: byId('brief').value.trim(),
      image_instruction: byId('image-instruction').value.trim(), copy_style: byId('copy-style').value.trim(),
      voice_style: byId('voice-style').value.trim(),
      image_model: byId('image-model').value, text_model: byId('text-model').value,
      voice_model: byId('voice-model').value, voice_mode: byId('voice-mode').value,
      music_mode: mode, size: Number(byId('size').value),
      ...(mode === 'generate' && {music_model: byId('music-model').value, seconds: Number(byId('seconds').value),
        music_prompt: byId('music-prompt').value.trim()}),
      ...(musicFile && {music_upload: {name: musicFile.name, content: await fileData(musicFile)}}),
    });
    await refreshHistory(job.id);
    await open(job.id);
  } catch (error) {
    showError(error.message);
  } finally {
    byId('submit').disabled = false;
  }
});
async function loadModels() {
  models = await request('/api/story-models');
  for (const [kind, choices] of Object.entries(models)) {
    const select = byId(`${kind}-model`);
    const options = Object.entries(choices).map(([id, {label, missing}]) => {
      const option = new Option(missing.length ? `${label}（缺少文件）` : label, id);
      option.disabled = Boolean(missing.length);
      return option;
    });
    select.replaceChildren(...options);
    if (!select.value && kind !== 'music') {
      const labels = {image: '改图', text: '文案', voice: '旁白'};
      throw new Error(`没有可用的${labels[kind]}模型。`);
    }
  }
  syncMusicFields();
  byId('voice-language').hidden = byId('voice-model').value !== 'kokoro';
  byId('submit').disabled = false;
}

loadModels().catch(error => showError(error.message)).then(() => refreshHistory()).then(list => {
  if (list.length) {
    const requested = new URLSearchParams(location.search).get('story');
    const entry = list.find(story => story.id === requested) || list[0];
    history.value = entry.id;
    return open(entry.id);
  }
}).catch(error => showError(error.message));
