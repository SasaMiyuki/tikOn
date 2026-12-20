import { showImageDetail } from '/image-detail.js';

const $ = id => document.getElementById(id);
const filter = $('gallery-filter');
const wall = $('batch-wall');
const selected = new Set();
const requestedBatch = new URLSearchParams(location.search).get('batch') ?? '';
let batches = [];
let selecting = false;
let savingPin = false;

function element(tag, content = '', css = '') {
  const node = document.createElement(tag);
  node.textContent = content;
  if (css) node.className = css;
  return node;
}

function visibleItems() {
  return batches.filter(batch => !filter.value || batch.id === filter.value).flatMap(batch => batch.items)
    .sort((a, b) => (a.pin_rank ?? Number.MAX_SAFE_INTEGER) - (b.pin_rank ?? Number.MAX_SAFE_INTEGER));
}

function notice(message) {
  $('gallery-message').textContent = message;
  $('gallery-message').hidden = !message;
}

function updateSelection() {
  $('gallery-select').ariaPressed = String(selecting);
  $('gallery-select').textContent = selecting ? '退出多选' : '多选';
  $('gallery-all').hidden = !selecting;
  $('gallery-delete').hidden = !selecting;
  $('gallery-delete').disabled = !selected.size;
  $('gallery-delete').textContent = selected.size ? `移除 ${selected.size} 张` : '移除所选';
}

async function togglePin(item, button) {
  if (savingPin) return;
  const pinned = item.pin_rank == null;
  savingPin = true;
  button.setAttribute('aria-disabled', 'true');
  try {
    const {pins} = await request('/api/gallery/pin', {id: item.id, pinned});
    const ranks = new Map(pins.map((id, rank) => [id, rank]));
    for (const batch of batches) {
      for (const photo of batch.items) photo.pin_rank = ranks.get(photo.id) ?? null;
    }
    const restoreFocus = document.activeElement === button;
    display();
    if (restoreFocus) {
      wall.querySelector(`.gallery-pin[data-id="${CSS.escape(item.id)}"]`)?.focus();
    }
    notice(pinned ? '已置顶照片。' : '已取消置顶。');
  } catch (error) {
    notice(error.message);
  } finally {
    savingPin = false;
    button.removeAttribute('aria-disabled');
  }
}

function card(item) {
  const photo = element('figure', '', 'photo');
  const url = `/api/jobs/${item.id}/result.png`;
  const zoom = element('button');
  zoom.type = 'button';
  zoom.setAttribute('aria-label', `查看 ${item.title} 的图片和提示词`);
  const image = element('img');
  image.alt = item.title;
  image.loading = 'lazy';
  image.src = url;
  zoom.append(image);
  const caption = element('figcaption');
  caption.append(element('span', item.title));
  if (!selecting) {
    const pinned = item.pin_rank != null;
    const pin = element('button', pinned ? '已置顶' : '置顶', 'gallery-pin');
    pin.type = 'button';
    pin.dataset.id = item.id;
    pin.title = pinned ? '取消置顶' : '置顶';
    pin.setAttribute('aria-label', `${pin.title} ${item.title}`);
    pin.addEventListener('click', () => togglePin(item, pin));
    caption.append(pin);
  }
  const download = element('a', '↓ PNG');
  download.href = `${url}?download=1`;
  caption.append(download);
  const checkbox = element('input');
  checkbox.type = 'checkbox';
  checkbox.checked = selected.has(item.id);
  checkbox.setAttribute('aria-label', `选择 ${item.title}`);
  const selectLabel = element('label', '', 'gallery-check');
  selectLabel.hidden = !selecting;
  selectLabel.append(checkbox);
  const displaySelection = () => {
    if (checkbox.checked) selected.add(item.id);
    else selected.delete(item.id);
    photo.classList.toggle('selected', checkbox.checked);
    updateSelection();
  };
  checkbox.addEventListener('change', displaySelection);
  zoom.addEventListener('click', () => {
    if (selecting) { checkbox.checked = !checkbox.checked; displaySelection(); }
    else showImageDetail(item, url);
  });
  photo.classList.toggle('selected', checkbox.checked);
  photo.classList.toggle('pinned', item.pin_rank != null);
  photo.append(zoom, caption, selectLabel);
  return photo;
}

function display() {
  const photos = visibleItems();
  wall.replaceChildren(...photos.map(card));
  $('gallery-summary').textContent = `${photos.length} 张图片${filter.value ? ' · 当前批次' : ' · 全部批次'}`;
  $('gallery-empty').hidden = photos.length > 0;
  $('gallery-empty').querySelector('p').textContent = '这里还没有照片。批量出图完成后，结果会出现在这里。';
  $('gallery-select').disabled = !photos.length;
  updateSelection();
}

async function request(path, data) {
  const response = await fetch(path, data === undefined ? undefined : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});
  const body = await response.json();
  if (!response.ok) throw Error(body.error || '无法读取照片墙');
  return body;
}

async function refresh(preferred) {
  batches = await request('/api/gallery');
  filter.replaceChildren(new Option('全部批次', ''));
  for (const batch of batches) {
    const timestamp = new Date(batch.timestamp * 1000).toLocaleString('zh-CN', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'});
    filter.append(new Option(`${timestamp} · ${batch.items[0].title} · ${batch.items.length} 张`, batch.id));
  }
  filter.value = batches.some(batch => batch.id === preferred) ? preferred : '';
  display();
}

filter.addEventListener('change', () => { selected.clear(); display(); });
$('gallery-select').addEventListener('click', () => { selecting = !selecting; selected.clear(); display(); });
$('gallery-all').addEventListener('click', () => { for (const item of visibleItems().slice(0, 100)) selected.add(item.id); display(); });
$('gallery-delete').addEventListener('click', async () => {
  if (!selected.size || !confirm(`从照片墙移除选中的 ${selected.size} 张照片？`)) return;
  try {
    const count = selected.size;
    if (count > 100) throw Error('每次最多移除 100 张。');
    $('gallery-delete').disabled = true;
    const result = await request('/api/gallery/delete', {ids: [...selected]});
    selected.clear();
    await refresh(filter.value);
    notice(`已移除 ${result.removed.length} 张${result.removed.length < count ? '，部分照片移除失败' : ''}。`);
  } catch (error) {
    notice(error.message);
    updateSelection();
  }
});
refresh(requestedBatch).catch(error => {
  $('gallery-summary').textContent = '照片墙暂时无法加载';
  notice(error.message);
});
