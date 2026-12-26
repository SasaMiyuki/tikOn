const $ = (id) => document.getElementById(id);

const state = {
  cast: [],
  projects: [],
  localVideos: [],
  currentProjectId: '',
  ffmpegAvailable: false,
  busy: false,
  pickingShotId: null,
};

function notice(msg, isError = false) {
  const el = $('clips-notice');
  el.textContent = msg;
  el.style.color = isError ? '#ffadb1' : 'var(--accent)';
  el.hidden = !msg;
}

async function api(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function makeShot(index = 1) {
  return {
    id: 'shot_' + Math.random().toString(16).slice(2, 10),
    title: `镜头 ${index}`,
    mode: 'ref2va',
    cast_ids: state.cast.slice(0, 2).map((c) => c.id),
    auto_cast_prompt: true,
    first_frame_file: '',
    last_frame_file: '',
    use_prev_tail: false,
    seconds: 5,
    prompt: '',
    video_name: '',
    status: 'idle',
  };
}

async function uploadShotFrame(file) {
  const b64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
  const res = await api('/api/clips/frames/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_name: file.name, image_base64: b64 }),
  });
  return res.file;
}

function currentProject() {
  return state.projects.find((p) => p.id === state.currentProjectId) || null;
}

async function createDefaultProject(title = '我的第一部短片') {
  const proj = {
    title,
    size: '640x360',
    fps: 12,
    audio: false,
    shots: [makeShot(1), makeShot(2)],
  };
  const res = await api('/api/clips/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(proj),
  });
  state.projects.unshift(res.project);
  state.currentProjectId = res.project.id;
  renderAll();
  return res.project;
}

async function saveCurrentProject(silent = false) {
  const proj = currentProject();
  if (!proj) return;
  proj.title = $('proj-title').value.trim() || '未命名短片';
  proj.size = $('proj-size').value;
  proj.fps = Number($('proj-fps').value) || 12;
  proj.audio = $('proj-audio').checked;
  const res = await api('/api/clips/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(proj),
  });
  const idx = state.projects.findIndex((p) => p.id === proj.id);
  if (idx >= 0) state.projects[idx] = res.project;
  renderProjectSelect();
  if (!silent) notice('短片项目已保存。');
}

function renderProjectSelect() {
  const sel = $('project-select');
  sel.replaceChildren(...state.projects.map((p) => {
    const done = (p.shots || []).filter((s) => s.video_name).length;
    return new Option(`${p.title} (${done}/${(p.shots || []).length}镜)`, p.id);
  }));
  if (state.currentProjectId) sel.value = state.currentProjectId;
}

function renderCast() {
  $('cast-count').textContent = String(state.cast.length);
  const list = $('cast-list');
  if (!state.cast.length) {
    list.innerHTML = '<div class="muted" style="text-align:center;padding:18px 0;">暂无主角，先在上方添加 1 位角色吧</div>';
    return;
  }
  list.replaceChildren(...state.cast.map((c) => {
    const card = document.createElement('div');
    card.className = 'cast-card';

    const img = document.createElement('img');
    img.src = `/api/clips/cast/image?file=${encodeURIComponent(c.image_file)}`;
    img.alt = c.name;

    const info = document.createElement('div');
    info.className = 'cast-info';
    const name = document.createElement('div');
    name.className = 'cast-name';
    name.textContent = c.name;
    const note = document.createElement('div');
    note.className = 'cast-note';
    note.textContent = c.note || '无备注';
    info.append(name, note);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'secondary cast-del clips-danger';
    del.textContent = '删除';
    del.addEventListener('click', async () => {
      if (!confirm(`删除主角「${c.name}」及其参考图？`)) return;
      try {
        await api('/api/clips/cast/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: c.id }),
        });
        await loadState();
        notice(`已删除主角：${c.name}`);
      } catch (err) {
        notice(err.message, true);
      }
    });

    card.append(img, info, del);
    return card;
  }));
}

function renderExport() {
  const proj = currentProject();
  const box = $('export-box');
  if (!proj || !proj.export_file) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const url = `/api/clips/exports/media?file=${encodeURIComponent(proj.export_file)}`;
  $('export-name').textContent = proj.export_file;
  $('export-download').href = `${url}&download=1`;
  $('export-download').download = proj.export_file;
  const player = $('export-player');
  if (player.getAttribute('src') !== url) {
    player.src = url;
  }
}

function renderShots() {
  const proj = currentProject();
  if (!proj) return;

  $('proj-title').value = proj.title || '';
  $('proj-size').value = proj.size || '640x360';
  $('proj-fps').value = proj.fps || 12;
  $('proj-audio').checked = Boolean(proj.audio);

  const list = $('shot-list');
  const shots = proj.shots || [];

  list.replaceChildren(...shots.map((shot, idx) => {
    const card = document.createElement('article');
    card.className = `shot-card${shot.status === 'running' ? ' running' : ''}`;

    // Left: video preview
    const media = document.createElement('div');
    media.className = 'shot-media';
    const vBox = document.createElement('div');
    vBox.className = 'shot-video-box';

    const badge = document.createElement('span');
    badge.className = 'shot-index-badge';
    badge.textContent = `#${idx + 1}`;
    vBox.append(badge);

    if (shot.video_name) {
      const video = document.createElement('video');
      video.src = `/api/local-videos/media?name=${encodeURIComponent(shot.video_name)}`;
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';
      vBox.append(video);
    } else {
      const ph = document.createElement('span');
      ph.textContent = shot.status === 'running' ? '⏳ 正在远程生成…' : '待生成分镜视频';
      vBox.append(ph);
    }

    const mBtns = document.createElement('div');
    mBtns.className = 'shot-media-btns';
    const pickBtn = document.createElement('button');
    pickBtn.type = 'button';
    pickBtn.className = 'secondary';
    pickBtn.textContent = shot.video_name ? '换本地视频' : '选本地视频';
    pickBtn.addEventListener('click', () => openPickVideoDialog(shot.id));
    mBtns.append(pickBtn);

    if (shot.video_name) {
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'secondary';
      clearBtn.textContent = '解绑';
      clearBtn.addEventListener('click', async () => {
        shot.video_name = '';
        shot.status = 'idle';
        await saveCurrentProject(true);
        renderShots();
      });
      mBtns.append(clearBtn);
    }
    media.append(vBox, mBtns);

    // Right: editor
    const editor = document.createElement('div');
    editor.className = 'shot-editor';

    const topRow = document.createElement('div');
    topRow.className = 'shot-top-row';

    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.value = shot.title || `镜头 ${idx + 1}`;
    titleInput.addEventListener('change', () => { shot.title = titleInput.value; saveCurrentProject(true); });

    const modeSel = document.createElement('select');
    modeSel.append(
      new Option('固定主角 (Ref2VA)', 'ref2va'),
      new Option('首尾帧 (FL2VA)', 'fl2va'),
      new Option('纯文生 (T2V)', 't2v'),
    );
    modeSel.value = shot.mode || 'ref2va';
    modeSel.addEventListener('change', () => {
      shot.mode = modeSel.value;
      saveCurrentProject(true);
      renderShots();
    });

    const secWrap = document.createElement('label');
    secWrap.className = 'shot-sec-wrap';
    secWrap.textContent = '时长';
    const secInput = document.createElement('input');
    secInput.type = 'number';
    secInput.min = '2';
    secInput.max = '15';
    secInput.step = '0.5';
    secInput.value = shot.seconds || 5;
    secInput.addEventListener('change', () => {
      shot.seconds = Number(secInput.value) || 5;
      saveCurrentProject(true);
    });
    secWrap.append(secInput, '秒');

    const orderBtns = document.createElement('div');
    orderBtns.className = 'shot-order-btns';
    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'secondary';
    upBtn.textContent = '↑';
    upBtn.disabled = idx === 0;
    upBtn.addEventListener('click', async () => {
      [shots[idx - 1], shots[idx]] = [shots[idx], shots[idx - 1]];
      await saveCurrentProject(true);
      renderShots();
    });

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'secondary';
    downBtn.textContent = '↓';
    downBtn.disabled = idx === shots.length - 1;
    downBtn.addEventListener('click', async () => {
      [shots[idx + 1], shots[idx]] = [shots[idx], shots[idx + 1]];
      await saveCurrentProject(true);
      renderShots();
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'secondary clips-danger';
    delBtn.textContent = '删';
    delBtn.addEventListener('click', async () => {
      if (shots.length <= 1) {
        notice('短片至少保留 1 个分镜。', true);
        return;
      }
      shots.splice(idx, 1);
      await saveCurrentProject(true);
      renderShots();
    });

    orderBtns.append(upBtn, downBtn, delBtn);
    topRow.append(titleInput, modeSel, secWrap, orderBtns);
    editor.append(topRow);

    // Cast picker (shown for ref2va) with explicit 图1/图2 numbering
    if (shot.mode === 'ref2va') {
      const castRow = document.createElement('div');
      castRow.className = 'shot-cast-picker';
      const lbl = document.createElement('span');
      lbl.className = 'shot-cast-label';
      lbl.textContent = '出场主角（按选中顺序编号）：';
      castRow.append(lbl);
      if (!state.cast.length) {
        const hint = document.createElement('span');
        hint.className = 'muted';
        hint.textContent = '请先在左侧添加主角团角色';
        castRow.append(hint);
      } else {
        const orderedIds = Array.isArray(shot.cast_ids) ? [...shot.cast_ids] : [];
        state.cast.forEach((c) => {
          const orderIdx = orderedIds.indexOf(c.id);
          const isActive = orderIdx !== -1;
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = `cast-chip${isActive ? ' active' : ''}`;
          const av = document.createElement('img');
          av.src = `/api/clips/cast/image?file=${encodeURIComponent(c.image_file)}`;
          chip.append(av);
          if (isActive) {
            const num = document.createElement('span');
            num.className = 'cast-chip-num';
            num.textContent = `图${orderIdx + 1}`;
            chip.append(num);
          }
          chip.append(c.name);
          chip.addEventListener('click', () => {
            if (isActive) orderedIds.splice(orderIdx, 1);
            else orderedIds.push(c.id);
            shot.cast_ids = orderedIds;
            saveCurrentProject(true);
            renderShots();
          });
          castRow.append(chip);
        });
      }
      editor.append(castRow);

      const autoMapLabel = document.createElement('label');
      autoMapLabel.className = 'frame-prev-toggle';
      const autoMapChk = document.createElement('input');
      autoMapChk.type = 'checkbox';
      autoMapChk.checked = shot.auto_cast_prompt !== false;
      autoMapChk.addEventListener('change', () => {
        shot.auto_cast_prompt = autoMapChk.checked;
        saveCurrentProject(true);
      });
      autoMapLabel.append(autoMapChk, '生成时自动在提示词前附带“图1/图2 对应角色名称与备注”说明');
      editor.append(autoMapLabel);
    } else if (shot.mode === 'fl2va') {
      const framesRow = document.createElement('div');
      framesRow.className = 'shot-frames-row';

      const buildFrameSlot = (titleText, fieldKey, allowPrevTail) => {
        const slot = document.createElement('div');
        slot.className = 'frame-slot';
        const fileVal = shot[fieldKey] || '';
        if (fileVal) {
          const img = document.createElement('img');
          img.src = `/api/clips/frames/image?file=${encodeURIComponent(fileVal)}`;
          img.alt = titleText;
          slot.append(img);
        }
        const info = document.createElement('div');
        info.className = 'frame-slot-info';
        const head = document.createElement('div');
        head.className = 'frame-slot-title';
        head.textContent = titleText;

        const act = document.createElement('div');
        act.className = 'frame-slot-actions';

        const upLabel = document.createElement('label');
        upLabel.className = 'frame-upload-btn';
        upLabel.textContent = fileVal ? '更换图片' : '↑ 上传图片';
        const upInput = document.createElement('input');
        upInput.type = 'file';
        upInput.accept = 'image/png,image/jpeg,image/webp';
        upInput.addEventListener('change', async (e) => {
          const f = e.target.files[0];
          if (!f) return;
          try {
            notice(`正在上传${titleText}…`);
            const saved = await uploadShotFrame(f);
            shot[fieldKey] = saved;
            if (fieldKey === 'first_frame_file') shot.use_prev_tail = false;
            await saveCurrentProject(true);
            renderShots();
            notice(`已上传${titleText}。`);
          } catch (err) {
            notice(`上传失败：${err.message}`, true);
          }
        });
        upLabel.append(upInput);
        act.append(upLabel);

        if (fileVal) {
          const clr = document.createElement('button');
          clr.type = 'button';
          clr.className = 'secondary frame-clear-btn';
          clr.textContent = '清除';
          clr.addEventListener('click', async () => {
            shot[fieldKey] = '';
            await saveCurrentProject(true);
            renderShots();
          });
          act.append(clr);
        }

        if (allowPrevTail && !fileVal && idx > 0 && shots[idx - 1].video_name) {
          const prevLbl = document.createElement('label');
          prevLbl.className = 'frame-prev-toggle';
          const prevChk = document.createElement('input');
          prevChk.type = 'checkbox';
          prevChk.checked = Boolean(shot.use_prev_tail);
          prevChk.addEventListener('change', () => {
            shot.use_prev_tail = prevChk.checked;
            saveCurrentProject(true);
          });
          prevLbl.append(prevChk, `承接镜头#${idx}尾帧`);
          act.append(prevLbl);
        }

        info.append(head, act);
        slot.append(info);
        return slot;
      };

      framesRow.append(
        buildFrameSlot('首帧图片 (First Frame)', 'first_frame_file', true),
        buildFrameSlot('尾帧图片 (Last Frame，可选)', 'last_frame_file', false),
      );
      editor.append(framesRow);
    }

    const promptArea = document.createElement('textarea');
    promptArea.placeholder = '描述这一段镜头的动作、表情、镜头推拉和场景细节…';
    promptArea.value = shot.prompt || '';
    promptArea.addEventListener('change', () => { shot.prompt = promptArea.value; saveCurrentProject(true); });
    editor.append(promptArea);

    const footer = document.createElement('div');
    footer.className = 'shot-footer';
    const st = document.createElement('span');
    st.className = 'shot-status-text';
    st.textContent = shot.video_name
      ? `已绑定本地视频：${shot.video_name}`
      : (shot.status === 'running' ? '正在远程生成，完成后自动迁回本地…' : '尚未生成');

    const genBtn = document.createElement('button');
    genBtn.type = 'button';
    genBtn.className = 'primary';
    genBtn.disabled = state.busy;
    genBtn.textContent = state.busy
      ? '⏳ 生成中（串行）…'
      : (shot.video_name ? '✦ 重做本镜' : '✦ 生成本镜');
    genBtn.addEventListener('click', async () => {
      await saveCurrentProject(true);
      await triggerShotGenerate(proj.id, shot.id);
    });

    footer.append(st, genBtn);
    editor.append(footer);

    card.append(media, editor);
    return card;
  }));

  renderExport();
}

async function triggerShotGenerate(projectId, shotId) {
  try {
    notice('正在上传参考图并提交远程生成任务…');
    await api('/api/clips/shots/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: projectId, shot_id: shotId }),
    });
    notice('已提交生成！完成后将自动迁移到本地并绑定到当前分镜，同时清理远程文件。');
    await loadState();
    pollRemoteStatus();
  } catch (err) {
    notice(`提交失败：${err.message}`, true);
  }
}

function openPickVideoDialog(shotId) {
  state.pickingShotId = shotId;
  const list = $('pick-video-list');
  if (!state.localVideos.length) {
    list.innerHTML = '<p class="muted">本地视频库暂无视频（请先生成或迁移视频到本地）。</p>';
  } else {
    list.replaceChildren(...state.localVideos.map((v) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pick-item';
      const vid = document.createElement('video');
      vid.src = `/api/local-videos/media?name=${encodeURIComponent(v.name)}#t=0.2`;
      vid.muted = true;
      vid.preload = 'metadata';
      const label = document.createElement('span');
      label.textContent = v.name;
      btn.append(vid, label);
      btn.addEventListener('click', async () => {
        const proj = currentProject();
        const shot = proj?.shots?.find((s) => s.id === state.pickingShotId);
        if (shot) {
          shot.video_name = v.name;
          shot.status = 'done';
          await saveCurrentProject(true);
          renderShots();
          notice(`已绑定本地视频：${v.name}`);
        }
        $('pick-video-dialog').close();
      });
      return btn;
    }));
  }
  $('pick-video-dialog').showModal();
}

function renderAll() {
  renderProjectSelect();
  renderCast();
  renderShots();
  const doneShots = (currentProject()?.shots || []).filter((s) => s.video_name).length;
  $('clips-summary').textContent = state.ffmpegAvailable
    ? `当前短片已完成 ${doneShots} 个分镜 · 本地 ffmpeg 就绪，可直接一键拼接成片。`
    : `当前短片已完成 ${doneShots} 个分镜 · 提示：本机暂未检测到 ffmpeg（安装后即可一键拼接成片和抽尾帧）。`;
}

async function loadState() {
  const data = await api('/api/clips/state');
  state.cast = data.cast || [];
  state.projects = data.projects || [];
  state.localVideos = data.local_videos || [];
  state.ffmpegAvailable = Boolean(data.ffmpeg_available);

  if (!state.projects.length) {
    await createDefaultProject();
    return;
  }
  if (!state.projects.some((p) => p.id === state.currentProjectId)) {
    state.currentProjectId = state.projects[0].id;
  }
  renderAll();
}

async function pollRemoteStatus() {
  try {
    const data = await api('/api/video/status');
    $('clips-dot').classList.remove('offline');
    const comfy = data.comfy || {};
    $('clips-remote-label').textContent = comfy.online ? '远程推理 · :8190' : 'ComfyUI 离线';

    const runningTasks = (data.tasks || []).filter((t) => t.status === 'running').length;
    const isBusy = runningTasks > 0 || (comfy.queue?.running ?? 0) > 0 || (comfy.queue?.pending ?? 0) > 0;
    const prevBusy = state.busy;
    state.busy = isBusy;
    if (prevBusy !== isBusy) {
      renderShots();
      if (prevBusy && !isBusy) {
        setTimeout(loadState, 3000);
      }
    }

    const p = data.progress;
    const box = $('clips-progress');
    if (!p) {
      box.hidden = true;
    } else {
      box.hidden = false;
      $('cp-stage').textContent = p.stage_label || '正在生成…';
      const pct = typeof p.percent === 'number' ? p.percent : 0;
      $('cp-pct').textContent = `${pct}%`;
      $('cp-fill').style.width = `${Math.max(2, Math.min(100, pct))}%`;
      const parts = [];
      if (p.total_steps) parts.push(`步数 ${p.step ?? 0}/${p.total_steps}`);
      if (p.elapsed) parts.push(`已用 ${p.elapsed}`);
      if (p.eta) parts.push(`预计剩余 ${p.eta}`);
      if (p.speed) parts.push(p.speed);
      $('cp-meta').textContent = parts.join(' · ') || '等待采样输出…';
    }
  } catch (_) {
    $('clips-dot').classList.add('offline');
    $('clips-remote-label').textContent = '远程未连接';
  }
}

$('cast-file').addEventListener('change', (e) => {
  const f = e.target.files[0];
  $('cast-file-label').textContent = f ? f.name : '点击选择或拖入角色参考图';
});

$('cast-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const file = $('cast-file').files[0];
  if (!file) return;
  $('btn-add-cast').disabled = true;
  try {
    const b64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
    await api('/api/clips/cast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: $('cast-name').value.trim(),
        note: $('cast-note').value.trim(),
        image_name: file.name,
        image_base64: b64,
      }),
    });
    $('cast-form').reset();
    $('cast-file-label').textContent = '点击选择或拖入角色参考图';
    await loadState();
    notice('已添加到主角团资产库。');
  } catch (err) {
    notice(`添加主角失败：${err.message}`, true);
  } finally {
    $('btn-add-cast').disabled = false;
  }
});

$('project-select').addEventListener('change', () => {
  state.currentProjectId = $('project-select').value;
  renderAll();
});

$('btn-new-project').addEventListener('click', async () => {
  const title = prompt('输入新短片标题：', `短片 ${state.projects.length + 1}`);
  if (!title) return;
  await createDefaultProject(title.trim());
  notice(`已创建短片：${title.trim()}`);
});

$('btn-delete-project').addEventListener('click', async () => {
  const proj = currentProject();
  if (!proj) return;
  if (!confirm(`确定删除短片项目「${proj.title}」？（不会删除本地视频库里的视频文件）`)) return;
  await api('/api/clips/projects/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: proj.id }),
  });
  state.currentProjectId = '';
  await loadState();
  notice('已删除短片项目。');
});

$('btn-save-project').addEventListener('click', () => saveCurrentProject(false));

$('btn-add-shot').addEventListener('click', async () => {
  const proj = currentProject();
  if (!proj) return;
  proj.shots = proj.shots || [];
  proj.shots.push(makeShot(proj.shots.length + 1));
  await saveCurrentProject(true);
  renderShots();
});

$('btn-concat').addEventListener('click', async () => {
  const proj = currentProject();
  if (!proj) return;
  await saveCurrentProject(true);
  $('btn-concat').disabled = true;
  try {
    notice('正在拼接分镜成片，请稍候…');
    const res = await api('/api/clips/projects/concat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: proj.id }),
    });
    proj.export_file = res.export_file;
    renderExport();
    notice(`拼接完成：${res.export_file}`);
  } catch (err) {
    notice(err.message, true);
  } finally {
    $('btn-concat').disabled = false;
  }
});

$('pick-close').addEventListener('click', () => $('pick-video-dialog').close());

loadState().catch((err) => notice(err.message, true));
pollRemoteStatus();
setInterval(pollRemoteStatus, 3000);
