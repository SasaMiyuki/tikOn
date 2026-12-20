const $ = id => document.getElementById(id);
const selected = new Set();
let records = [];

function element(tag, text = '', css = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  if (css) node.className = css;
  return node;
}

function notify(message) {
  $('history-message').textContent = message;
  $('history-message').hidden = !message;
}

function visible() {
  const query = $('history-search').value.trim().toLowerCase();
  const source = $('history-source').value;
  return records.filter(item => (!source || (item.batch_id ? 'batch' : 'single') === source) &&
    `${item.title ?? ''}\n${item.prompt}`.toLowerCase().includes(query));
}

function selectionStatus() {
  $('history-delete').disabled = !selected.size;
  $('history-delete').textContent = selected.size ? `删除 ${selected.size} 条` : '删除所选';
}

function historyRow(item) {
  const row = element('article', '', 'history-item');
  const title = item.title || '单图生成';
  const checkbox = element('input');
  checkbox.type = 'checkbox';
  checkbox.checked = selected.has(item.id);
  checkbox.setAttribute('aria-label', `选择 ${title} 的提示词`);
  row.classList.toggle('selected', checkbox.checked);
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) selected.add(item.id);
    else selected.delete(item.id);
    row.classList.toggle('selected', checkbox.checked);
    selectionStatus();
  });
  const content = element('div');
  const date = new Date(item.timestamp * 1000).toLocaleString('zh-CN', {year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
  const source = item.batch_id ? '批量' : '单图';
  content.append(element('h2', title), element('p', `${source} · ${item.model_label ?? 'FLUX.2 Klein 4B'} · ${date}${item.dimensions ? ` · ${item.dimensions}` : ''}`, 'history-meta'),
    element('p', item.prompt, 'history-text'));
  const actions = element('div', '', 'history-actions');
  const copy = element('button', '复制', 'secondary');
  copy.type = 'button';
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(item.prompt); notify('提示词已复制。'); }
    catch { notify('浏览器没有允许复制，可以手动选择提示词文字。'); }
  });
  actions.append(copy);
  if (item.has_image) {
    const result = element('a', '看图', 'secondary');
    result.href = `/api/jobs/${item.id}/result.png`;
    result.target = '_blank';
    result.rel = 'noopener';
    actions.append(result);
  }
  row.append(checkbox, content, actions);
  return row;
}

function display() {
  const items = visible();
  $('history-summary').textContent = `${items.length} 条记录${items.length === records.length ? '' : ` · 共 ${records.length} 条`}`;
  $('history-list').replaceChildren(...items.map(historyRow));
  $('history-empty').hidden = Boolean(items.length);
  $('history-all').disabled = !items.length;
  selectionStatus();
}

async function request(url, data) {
  const reply = await fetch(url, data === undefined ? undefined : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});
  const body = await reply.json();
  if (!reply.ok) throw Error(body.error || '读取提示词历史失败。');
  return body;
}

for (const id of ['history-search', 'history-source']) {
  $(id).addEventListener('input', () => { selected.clear(); display(); });
}
$('history-all').addEventListener('click', () => { for (const item of visible().slice(0, 100)) selected.add(item.id); display(); });
$('history-delete').addEventListener('click', async () => {
  if (!selected.size || !confirm(`删除所选 ${selected.size} 条提示词历史？生成图片和保存的提示词列表会保留。`)) return;
  try {
    if (selected.size > 100) throw Error('每次最多删除 100 条。');
    $('history-delete').disabled = true;
    const response = await request('/api/prompt-history/delete', {ids: [...selected]});
    records = records.filter(item => !selected.has(item.id));
    selected.clear();
    display();
    notify(`已删除 ${response.deleted} 条记录。`);
  } catch (error) { notify(error.message); selectionStatus(); }
});

request('/api/prompt-history').then(value => { records = value; display(); }).catch(error => {
  $('history-summary').textContent = '暂时无法读取历史';
  notify(error.message);
});
