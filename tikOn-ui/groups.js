const $ = id => document.getElementById(id);
const rows = $('batch-prompts');
const nameInput = $('group-name');
let groups = [];
let currentId = '';
let dirty = false;
let pending = false;

function element(tag, label = '', css = '') {
  const node = document.createElement(tag);
  node.textContent = label;
  if (css) node.className = css;
  return node;
}

function notice(message, error = false) {
  $('group-message').textContent = message;
  $('group-message').hidden = !message;
  $('group-message').dataset.error = String(error);
}

function markDirty() {
  dirty = true;
  $('group-use').hidden = true;
  notice('有未保存的修改。');
}

function renumber() {
  Array.from(rows.children).forEach((row, index) => {
    row.querySelector('.batch-n').textContent = String(index + 1).padStart(2, '0');
    row.querySelector('textarea').setAttribute('aria-label', `提示词 ${index + 1}`);
    row.querySelector('[data-move=up]').disabled = index === 0;
    row.querySelector('[data-move=down]').disabled = index === rows.children.length - 1;
  });
  $('group-add').disabled = rows.children.length >= 12;
}

function addRow(entry = {}) {
  if (rows.children.length >= 12) return;
  const row = element('li', '', 'batch-entry');
  const header = element('div', '', 'batch-entry-head');
  const title = element('input');
  title.type = 'text';
  title.maxLength = 60;
  title.placeholder = '标题（可选）';
  title.setAttribute('aria-label', '提示词标题');
  title.value = entry.title ?? '';
  const control = (text, label, action, move) => {
    const button = element('button', text, 'secondary');
    button.type = 'button';
    button.setAttribute('aria-label', label);
    if (move) button.dataset.move = move;
    button.addEventListener('click', () => { if (!pending) { action(); renumber(); markDirty(); } });
    return button;
  };
  header.append(element('span', '', 'batch-n'), title,
    control('↑', '上移', () => row.previousElementSibling?.before(row), 'up'),
    control('↓', '下移', () => row.nextElementSibling?.after(row), 'down'),
    control('移除', '移除这条提示词', () => row.remove()));
  const prompt = element('textarea');
  prompt.rows = 3;
  prompt.maxLength = 2000;
  prompt.placeholder = '写下这张图要怎么生成';
  prompt.value = entry.prompt ?? '';
  row.append(header, prompt);
  rows.append(row);
  renumber();
}

function displayFolders() {
  const list = $('group-folders');
  list.replaceChildren();
  for (const group of groups) {
    const button = element('button');
    button.type = 'button';
    if (group.id === currentId) button.setAttribute('aria-current', 'true');
    button.append(element('span', group.name), element('small', `${group.prompts.length} 条`));
    button.addEventListener('click', () => openGroup(group.id));
    list.append(button);
  }
  $('group-empty').hidden = Boolean(groups.length);
}

function openGroup(id, force = false) {
  if (!force && (pending || id === currentId || (dirty && !confirm('放弃未保存的分组修改？')))) return;
  currentId = id;
  const group = groups.find(entry => entry.id === id);
  nameInput.value = group?.name ?? '';
  rows.replaceChildren();
  for (const item of group?.prompts ?? [{}]) addRow(item);
  $('group-use').hidden = !group;
  $('group-use').href = group ? `/?group=${group.id}` : '/';
  $('group-delete').hidden = !group;
  dirty = false;
  notice('');
  displayFolders();
}

async function request(path, data) {
  const options = data === undefined ? undefined : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)};
  const reply = await fetch(path, options);
  const body = await reply.json();
  if (!reply.ok) throw Error(body.error || '本地服务没有完成请求。');
  return body;
}

$('group-new').addEventListener('click', () => {
  if (!currentId && !pending && (!dirty || confirm('放弃未保存的分组修改？'))) openGroup('', true);
  else if (currentId) openGroup('');
  nameInput.focus();
});
$('group-add').addEventListener('click', () => { if (!pending) { addRow(); markDirty(); } });
$('group-form').addEventListener('input', markDirty);
$('group-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (pending) return;
  const prompts = Array.from(rows.children).map(row => ({title: row.querySelector('input').value.trim(), prompt: row.querySelector('textarea').value.trim()}));
  if (!nameInput.value.trim() || !prompts.length || prompts.some(item => !item.prompt)) {
    notice('请填写分组名称和每条提示词。', true);
    return;
  }
  pending = true;
  try {
    const saved = await request('/api/groups', {id: currentId, name: nameInput.value.trim(), prompts});
    const index = groups.findIndex(group => group.id === saved.id);
    if (index < 0) groups.push(saved);
    else groups[index] = saved;
    openGroup(saved.id, true);
    notice('分组已保存。');
  } catch (error) { notice(error.message, true); }
  finally { pending = false; }
});
$('group-delete').addEventListener('click', async () => {
  if (pending || !currentId || !confirm(`删除「${nameInput.value}」分组？这不会删除过去生成的图片。`)) return;
  pending = true;
  try {
    await request('/api/groups/delete', {id: currentId});
    groups = groups.filter(group => group.id !== currentId);
    openGroup(groups[0]?.id ?? '', true);
    notice('分组已删除。');
  } catch (error) { notice(error.message, true); }
  finally { pending = false; }
});

request('/api/groups').then(value => { groups = value; openGroup(groups[0]?.id ?? '', true); }).catch(error => notice(error.message, true));
