export async function storyRequest(path, payload) {
  const response = await fetch(path, payload ? {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)
  } : {});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '工作台请求失败');
  return data;
}

export function storyVoiceSource(story, index, continuous) {
  const base = `/api/stories/${story.id}`;
  if (continuous) {
    const version = story.voice_revision ? `?v=${story.voice_revision}` : '';
    return story.state !== 'running' && story.pages.some(page => page.voice) ? `${base}/voice.wav${version}` : null;
  }
  const page = story.pages[index];
  const version = [story.page_revision, page?.voice_revision].filter(Boolean).join('-');
  return page?.voice ? `${base}/${index + 1}/voice.wav${version ? '?v=' + version : ''}` : null;
}

export function storyAudio(voice, music, voiceButton, musicButton, mode) {
  music.volume = 0.25;
  let work;
  let page = 0;
  let musicPath;
  let musicOffset = 0;
  let previousMusicTime = 0;

  music.addEventListener('timeupdate', () => {
    if (music.currentTime + 0.4 < previousMusicTime && Number.isFinite(music.duration)) {
      musicOffset += music.duration;
    }
    previousMusicTime = music.currentTime;
  });

  function control(track, button, label, position) {
    let enabled = false;
    let pendingSeek;

    function applySeek() {
      if (pendingSeek === undefined || !Number.isFinite(track.duration) || track.duration <= 0) return;
      const elapsed = pendingSeek;
      pendingSeek = undefined;
      if (track.loop) {
        musicOffset = Math.floor(elapsed / track.duration) * track.duration;
        previousMusicTime = elapsed % track.duration;
        track.currentTime = previousMusicTime;
      } else if (elapsed < track.duration) {
        track.currentTime = elapsed;
      }
    }

    track.addEventListener('loadedmetadata', applySeek);

    function play() {
      if (!track.hasAttribute('src') || !track.paused) return;
      pendingSeek = position();
      applySeek();
      track.play().catch(() => {});
    }
    button.addEventListener('click', () => {
      enabled = !enabled;
      button.textContent = (enabled ? '暂停' : '播放') + label;
      button.setAttribute('aria-pressed', String(enabled));
      if (enabled) play();
      else track.pause();
    });

    return source => {
      button.disabled = !source;
      if (track.getAttribute('src') === source) return;
      pendingSeek = undefined;
      track.pause();
      if (source) {
        track.src = source;
        if (enabled) play();
      } else {
        track.removeAttribute('src');
        track.load();
      }
    };
  }

  const musicSource = control(music, musicButton, '配乐',
    () => mode.value === 'continuous' && !voice.paused ? voice.currentTime : undefined);
  const voiceSource = control(voice, voiceButton, '旁白',
    () => mode.value === 'continuous' && !music.paused ? musicOffset + music.currentTime : undefined);

  function setVoice(story, index) {
    page = index;
    voiceSource(storyVoiceSource(story, index, mode.value === 'continuous'));
  }

  mode.addEventListener('change', () => { if (work) setVoice(work, page); });
  return {
    setMusic(story) {
      if (work?.id !== story.id) {
        mode.value = story.voice_mode || 'page';
        // Stop the previous narration before starting another work's soundtrack.
        voiceSource(null);
      }
      work = story;
      mode.disabled = !story.pages.some(item => item.voice);
      const source = story.music ? `/api/stories/${story.id}/${story.music_file || 'music.flac'}` : null;
      if (source !== musicPath) {
        musicPath = source;
        musicOffset = 0;
        previousMusicTime = 0;
        musicSource(source);
      }
    },
    setVoice
  };
}

export function storyCarousel(story, onPage, onImage) {
  const element = document.createElement('div');
  element.className = 'story-carousel';
  const track = document.createElement('div');
  track.className = 'story-track';
  track.tabIndex = 0;
  track.setAttribute('role', 'region');
  track.setAttribute('aria-label', '左右翻页');
  const previous = arrow('‹', '上一张');
  const next = arrow('›', '下一张');
  let index = 0;
  let current = story;
  let pagesKey;
  let drag;

  function arrow(symbol, label) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'story-arrow';
    button.textContent = symbol;
    button.setAttribute('aria-label', label);
    return button;
  }

  function updateControls() {
    previous.hidden = next.hidden = current.pages.length < 2;
    previous.disabled = index === 0;
    next.disabled = index >= current.pages.length - 1;
  }

  function selectPage() {
    if (!track.clientWidth) return;
    const selected = Math.max(0, Math.min(current.pages.length - 1, Math.round(track.scrollLeft / track.clientWidth)));
    if (selected === index) return;
    index = selected;
    updateControls();
    onPage(current, index);
  }

  function go(target) {
    const selected = Math.max(0, Math.min(current.pages.length - 1, target));
    track.scrollTo({left: selected * track.clientWidth, behavior: 'instant'});
    selectPage();
  }

  function update(story) {
    current = story;
    const key = JSON.stringify([story.state, story.pages]);
    if (key !== pagesKey) {
      pagesKey = key;
      track.replaceChildren(...story.pages.map((page, position) => {
        const number = position + 1;
        const card = document.createElement('article');
        card.className = 'story-card';
        const image = document.createElement('img');
        image.alt = page.title || `主图 ${number}`;
        image.loading = 'lazy';
        image.draggable = false;
        const version = page.image_revision ? '?v=' + page.image_revision : '';
        image.src = `/api/stories/${story.id}/${number}/${page.image ? 'result.png' : 'reference.png'}${version}`;
        let visual = image;
        if (onImage && story.state === 'done' && page.image) {
          visual = document.createElement('button');
          visual.type = 'button';
          visual.className = 'story-image-redo';
          visual.setAttribute('aria-label', `第 ${number} 页，重生成或比较图片`);
          visual.append(image);
          visual.addEventListener('click', () => onImage(current, position));
        }
        const copy = document.createElement('div');
        copy.className = 'story-copy';
        const pageNumber = document.createElement('small');
        pageNumber.textContent = `${number} / ${story.pages.length}`;
        const title = document.createElement('h2');
        title.textContent = page.title || '正在生成';
        const caption = document.createElement('p');
        caption.textContent = page.caption || '';
        copy.append(pageNumber, title, caption);
        card.append(visual, copy);
        return card;
      }));
      go(index);
      updateControls();
    }
    onPage(current, index);
  }

  previous.addEventListener('click', () => go(index - 1));
  next.addEventListener('click', () => go(index + 1));
  track.addEventListener('scroll', selectPage, {passive: true});
  element.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    go(index + (event.key === 'ArrowLeft' ? -1 : 1));
  });
  track.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0 || current.pages.length < 2) return;
    drag = {x: event.clientX, pointerId: event.pointerId};
  });
  track.addEventListener('pointermove', event => {
    if (drag?.pointerId === event.pointerId && Math.abs(event.clientX - drag.x) >= 40
        && !track.hasPointerCapture(event.pointerId)) {
      track.setPointerCapture(event.pointerId);
    }
  });
  track.addEventListener('pointerup', event => {
    if (drag?.pointerId !== event.pointerId) return;
    const distance = event.clientX - drag.x;
    drag = undefined;
    if (Math.abs(distance) >= 40) go(index + (distance < 0 ? 1 : -1));
  });
  track.addEventListener('pointerleave', event => {
    if (!track.hasPointerCapture(event.pointerId)) drag = undefined;
  });
  track.addEventListener('lostpointercapture', () => { drag = undefined; });
  element.append(track, previous, next);
  update(story);
  return {element, update, read: () => [current, index], shift: delta => go(index + delta)};
}
