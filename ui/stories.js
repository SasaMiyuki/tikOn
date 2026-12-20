import {storyAudio, storyCarousel, storyRequest as request} from '/story-player.js';

const byId = id => document.getElementById(id);
const form = byId('story-form');
const images = byId('images');
const history = byId('history');
const feed = byId('feed');
const musicMode = byId('music-mode');
const musicUpload = byId('music-upload');
const audio = storyAudio(byId('voice'), byId('music'), byId('voice-button'), byId('music-button'), byId('voice-playback'));
let models;
let carousel;
let openedId;
let watching = 0;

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
  byId('progress').textContent = story.state === 'done' ? '作品已生成'
    : story.state === 'error' ? `生成中断 · ${story.message}` : story.stage;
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
  carousel = storyCarousel(story, audio.setVoice);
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
    if (story.state !== 'running') {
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
