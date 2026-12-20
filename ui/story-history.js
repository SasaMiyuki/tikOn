import {storyRequest} from '/story-player.js';

const grid = document.getElementById('story-history-grid');
const summary = document.getElementById('story-history-summary');
const dialog = document.getElementById('story-detail');
const detailTitle = document.getElementById('story-detail-title');
const detailContent = document.getElementById('story-detail-content');
const selectButton = document.getElementById('story-select');
const selectAll = document.getElementById('story-all');
const deleteSelected = document.getElementById('story-delete-selected');
const notice = document.getElementById('story-library-notice');
const MAX_SELECTION = 100;
const dateFormat = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'medium', timeStyle: 'short'});
const labels = {done: '已完成', running: '生成中', error: '未完成'};
let models = {};
let stories = [];
let selecting = false;
let deleting = false;
const selected = new Set();

function message(text = '') {
  notice.textContent = text;
  notice.hidden = !text;
}

function updateSelection() {
  const canSelect = stories.some(story => story.state !== 'running');
  selectButton.disabled = deleting || (!selecting && !canSelect);
  selectButton.textContent = selecting ? '退出多选' : '多选';
  selectButton.setAttribute('aria-pressed', String(selecting));
  selectAll.hidden = deleteSelected.hidden = !selecting;
  selectAll.disabled = deleting || !canSelect;
  deleteSelected.disabled = deleting || !selected.size;
  deleteSelected.textContent = selected.size ? `删除所选（${selected.size}）` : '删除所选';
}

function renderLibrary() {
  grid.replaceChildren(...[...stories].sort((a, b) => (b.pinned_at || 0) - (a.pinned_at || 0)).map(card));
  updateCount();
  updateSelection();
}

function removeStories(ids) {
  const removed = new Set(ids);
  stories = stories.filter(story => !removed.has(story.id));
  for (const id of removed) selected.delete(id);
}

function pinButton(story) {
  const button = document.createElement('button');
  button.className = 'secondary story-pin';
  button.type = 'button';
  button.dataset.story = story.id;
  button.textContent = story.pinned_at ? '已钉住' : '钉住';
  button.setAttribute('aria-label', `${story.pinned_at ? '取消钉住' : '钉住'}「${titleOf(story)}」`);
  button.setAttribute('aria-pressed', String(Boolean(story.pinned_at)));
  button.addEventListener('click', async () => {
    button.disabled = true;
    message();
    try {
      const result = await storyRequest('/api/stories/pin', {id: story.id, pinned: !story.pinned_at});
      story.pinned_at = result.pinned_at;
      renderLibrary();
      grid.querySelector(`.story-pin[data-story="${CSS.escape(story.id)}"]`)?.focus();
      message(story.pinned_at ? '作品已钉在顶部。' : '已取消钉住。');
    } catch (error) {
      button.disabled = false;
      message(error.message);
    }
  });
  return button;
}

function download(path, label) {
  const link = document.createElement('a');
  link.href = path + '?download=1';
  link.textContent = label;
  return link;
}

function downloadList(story, base) {
  const details = document.createElement('details');
  details.className = 'story-history-assets';
  const title = document.createElement('summary');
  title.textContent = '下载素材';
  const list = document.createElement('ul');
  const audio = document.createElement('li');
  if (story.music) audio.append(download(`${base}/${story.music_file || 'music.flac'}`, '背景音乐'));
  if (story.state !== 'running' && story.pages.some(page => page.voice)) {
    audio.append(download(`${base}/voice.wav`, '整部旁白'));
  }
  if (audio.childElementCount) list.append(audio);
  story.pages.forEach((page, index) => {
    const item = document.createElement('li');
    const number = document.createElement('span');
    number.textContent = `第 ${index + 1} 页`;
    const path = `${base}/${index + 1}`;
    item.append(number, download(path + '/reference.png', '原图'));
    if (page.image) item.append(download(path + '/result.png', '成图'));
    if (page.voice) item.append(download(path + '/voice.wav', '旁白'));
    list.append(item);
  });
  details.append(title, list);
  return details;
}

function titleOf(story) {
  return story.pages[0]?.title || story.brief.slice(0, 52) || '未命名作品';
}

function cover(story, base, lazy) {
  const frame = document.createElement('span');
  frame.className = 'story-cover-frame';
  if (!story.pages.length) return frame;
  const image = document.createElement('img');
  image.alt = '';
  if (lazy) image.loading = 'lazy';
  image.src = `${base}/1/${story.pages[0].image ? 'result.png' : 'reference.png'}`;
  image.addEventListener('error', () => { image.hidden = true; }, {once: true});
  frame.append(image);
  return frame;
}

function factList(facts) {
  const list = document.createElement('dl');
  list.className = 'story-detail-facts';
  for (const [label, value] of facts) {
    if (!value) continue;
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    list.append(term, description);
  }
  return list;
}

function updateCount() {
  const count = grid.childElementCount;
  summary.textContent = count ? `${count} 部作品` : '还没有保存的图文作品。';
}

function deleteControl(story, card) {
  const actions = document.createElement('div');
  actions.className = 'story-detail-delete';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.textContent = '删除作品';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.hidden = true;
  button.addEventListener('click', async () => {
    if (!window.confirm(`删除「${titleOf(story)}」？作品会移到本地回收目录。`)) return;
    button.disabled = true;
    status.hidden = true;
    try {
      await storyRequest('/api/stories/delete', {id: story.id});
      const nextId = (card.nextElementSibling || card.previousElementSibling)?.dataset.story;
      const currentDialog = dialog.open && actions.isConnected;
      if (currentDialog) dialog.close();
      removeStories([story.id]);
      renderLibrary();
      if (currentDialog) (grid.querySelector(`[data-story="${CSS.escape(nextId || '')}"] .story-history-cover`) || summary).focus();
      message('作品已移到本地回收目录。');
    } catch (error) {
      button.disabled = false;
      status.textContent = error.message;
      status.hidden = false;
    }
  });
  actions.append(button, status);
  return actions;
}

function openDetails(story, card) {
  const base = `/api/stories/${story.id}`;
  detailTitle.textContent = titleOf(story);
  const model = (kind, id) => story.model_labels?.[kind] || models[kind]?.[id]?.label || id;
  const musicMode = story.music_mode || (story.with_music || story.music ? 'generate' : 'none');
  const music = musicMode === 'generate' ? model('music', story.music_model || 'stable-audio-3-small-music')
    : musicMode === 'upload' ? story.music_title || '上传音乐' : '未使用配乐';
  const ready = story.state === 'done';
  const preview = document.createElement('a');
  preview.className = 'story-detail-preview';
  preview.href = (ready ? '/watch' : '/stories') + '?story=' + encodeURIComponent(story.id);
  const previewLabel = document.createElement('span');
  previewLabel.textContent = ready ? '在刷作品中打开' : '查看生成记录';
  preview.append(cover(story, base, false), previewLabel);

  const settings = factList([
    ['作品主题', story.brief],
    ['改图要求', story.image_instruction],
    ['voice_style' in story ? '文案语气' : '文案和旁白语气', story.copy_style],
    ['旁白语气', story.voice_style],
    ['改图模型', model('image', story.image_model || 'flux')],
    ['文案模型', model('text', story.text_model || 'qwen3-instruct')],
    ['旁白模型', model('voice', story.voice_model || 'fish-s2')],
    ['旁白方式', story.voice_mode === 'continuous' ? '跟配乐连续播放' : '按图片播放'],
    ['背景音乐', music],
    ['配乐提示词', musicMode === 'generate' ? story.music_prompt_used || story.music_prompt : ''],
    ['配乐时长', musicMode === 'generate' && story.seconds ? `${story.seconds} 秒` : ''],
    ['图片长边', story.size ? `${story.size} px` : ''],
    ['状态', story.state === 'error' ? story.message || '未完成' : labels[story.state]],
  ]);
  const pages = story.pages.map((page, index) => {
    if (!page.edit && !page.caption && !page.narration) return null;
    const group = document.createElement('details');
    group.className = 'story-detail-page';
    const heading = document.createElement('summary');
    heading.textContent = `第 ${index + 1} 页${page.title ? ' · ' + page.title : ''}`;
    group.append(heading, factList([
      ['改图提示词', page.edit], ['文案', page.caption], ['旁白稿', page.narration],
    ]));
    return group;
  }).filter(Boolean);

  const assets = downloadList(story, base);
  assets.open = true;
  detailContent.replaceChildren(preview, settings, ...pages, assets);
  if (story.state !== 'running') detailContent.append(deleteControl(story, card));
  dialog.showModal();
}

function card(story) {
  const item = document.createElement('article');
  item.className = 'story-history-item';
  item.dataset.story = story.id;
  const base = `/api/stories/${story.id}`;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'story-history-cover';
  const copy = document.createElement('span');
  copy.className = 'story-history-copy';
  const title = document.createElement('span');
  title.className = 'story-library-title';
  title.textContent = titleOf(story);
  const meta = document.createElement('span');
  meta.className = 'story-library-meta';
  meta.textContent = story.state === 'done' ? `${story.pages.length} 页` : `${story.pages.length} 页 · ${labels[story.state] || ''}`;
  if (Number.isFinite(story.updated_at)) {
    meta.textContent += ' · ' + dateFormat.format(story.updated_at * 1000);
  }
  copy.append(title, meta);
  button.append(cover(story, base, true), copy);
  item.append(button);
  if (selecting) {
    const label = document.createElement('label');
    label.className = 'story-select-check';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = selected.has(story.id);
    check.disabled = deleting || story.state === 'running';
    check.setAttribute('aria-label', `选择「${titleOf(story)}」`);
    check.addEventListener('change', () => {
      if (check.checked && selected.size >= MAX_SELECTION) {
        check.checked = false;
        message('每次最多删除 100 部作品。');
        return;
      }
      if (check.checked) selected.add(story.id);
      else selected.delete(story.id);
      item.classList.toggle('selected', check.checked);
      button.setAttribute('aria-pressed', String(check.checked));
      updateSelection();
    });
    label.append(check);
    item.append(label);
    button.disabled = check.disabled;
    button.setAttribute('aria-pressed', String(check.checked));
    button.addEventListener('click', () => check.click());
    item.classList.toggle('selected', check.checked);
  } else {
    button.setAttribute('aria-haspopup', 'dialog');
    button.addEventListener('click', () => openDetails(story, item));
    if (story.state !== 'running') item.append(pinButton(story));
  }
  return item;
}

selectButton.addEventListener('click', () => {
  selecting = !selecting;
  selected.clear();
  message();
  renderLibrary();
});
selectAll.addEventListener('click', () => {
  const eligible = [...grid.querySelectorAll('.story-select-check input:not(:disabled)')]
    .map(check => check.closest('.story-history-item').dataset.story);
  selected.clear();
  for (const id of eligible.slice(0, MAX_SELECTION)) selected.add(id);
  message(eligible.length > MAX_SELECTION ? '已选择前 100 部作品。' : '');
  renderLibrary();
});
deleteSelected.addEventListener('click', async () => {
  const ids = [...selected];
  if (!ids.length || !window.confirm(`删除选中的 ${ids.length} 部作品？作品会移到本地回收目录。`)) return;
  deleting = true;
  message();
  renderLibrary();
  try {
    const {deleted, failed} = await storyRequest('/api/stories/delete', {ids});
    if (!failed.length) selecting = false;
    removeStories(deleted);
    message(failed.length ? `已删除 ${deleted.length} 部，${failed.length} 部未能删除。` : `已删除 ${deleted.length} 部作品。`);
  } catch (error) {
    message(error.message);
  } finally {
    deleting = false;
    renderLibrary();
    (selecting ? deleteSelected : selectButton.disabled ? summary : selectButton).focus();
  }
});

Promise.all([storyRequest('/api/stories'), storyRequest('/api/story-models').catch(() => ({}))]).then(([records, available]) => {
  stories = records;
  models = available;
  summary.tabIndex = -1;
  renderLibrary();
}).catch(error => { summary.textContent = error.message; });
