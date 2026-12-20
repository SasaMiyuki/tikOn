import {storyCarousel, storyRequest} from '/story-player.js';

const feed = document.getElementById('watch-feed');
const position = document.getElementById('watch-position');
const message = document.getElementById('watch-message');
const previous = document.getElementById('watch-previous');
const next = document.getElementById('watch-next');
const audioButton = document.getElementById('watch-audio');
const music = document.getElementById('music');
const voice = document.getElementById('voice');
const tracks = [music, voice];
music.volume = 0.25;
let audioEnabled = false;
let carousels = [];
let active = -1;

function updateAudioButton() {
  const available = tracks.some(track => track.hasAttribute('src'));
  audioButton.disabled = !available;
  audioButton.textContent = available && audioEnabled ? '暂停音频' : '播放音频';
  audioButton.setAttribute('aria-pressed', String(available && audioEnabled));
}

function setTrack(track, source) {
  if (track.getAttribute('src') === source) return;
  track.pause();
  if (source) {
    track.src = source;
    if (audioEnabled) track.play().catch(() => {});
  } else {
    track.removeAttribute('src');
    track.load();
  }
}

function setAudio(story, page) {
  const base = `/api/stories/${story.id}`;
  const narration = story.voice_mode === 'continuous'
    ? story.pages.some(item => item.voice) && `${base}/voice.wav`
    : story.pages[page]?.voice && `${base}/${page + 1}/voice.wav`;
  setTrack(music, story.music ? `${base}/${story.music_file || 'music.flac'}` : null);
  setTrack(voice, narration || null);
  updateAudioButton();
}

audioButton.addEventListener('click', () => {
  audioEnabled = !audioEnabled;
  for (const track of tracks) {
    if (!audioEnabled) track.pause();
    else if (track.hasAttribute('src')) track.play().catch(() => {});
  }
  updateAudioButton();
});

function selectWork() {
  if (!feed.clientHeight || !carousels.length) return;
  const index = Math.max(0, Math.min(carousels.length - 1, Math.round(feed.scrollTop / feed.clientHeight)));
  if (index === active) return;
  active = index;
  previous.disabled = active === 0;
  next.disabled = active === carousels.length - 1;
  position.textContent = `第 ${active + 1} / ${carousels.length} 部`;
  const [story, page] = carousels[active].read();
  setAudio(story, page);
}

function go(index) {
  if (index < 0 || index >= carousels.length) return;
  feed.scrollTo({top: index * feed.clientHeight, behavior: 'instant'});
  selectWork();
}

feed.addEventListener('scroll', selectWork, {passive: true});
previous.addEventListener('click', () => go(active - 1));
next.addEventListener('click', () => go(active + 1));
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    event.preventDefault();
    go(active + (event.key === 'ArrowUp' ? -1 : 1));
  }
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    carousels[active]?.shift(event.key === 'ArrowLeft' ? -1 : 1);
  }
});

storyRequest('/api/stories').then(stories => {
  const ready = stories.filter(story => story.state === 'done' && story.pages.length);
  if (!ready.length) {
    message.textContent = '还没有已完成的作品。';
    return;
  }
  const requested = new URLSearchParams(location.search).get('story');
  const requestedIndex = ready.findIndex(story => story.id === requested);
  const first = requestedIndex >= 0 ? ready.splice(requestedIndex, 1)[0] : null;
  for (let index = ready.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [ready[index], ready[other]] = [ready[other], ready[index]];
  }
  if (first) ready.unshift(first);
  carousels = ready.map((story, index) => storyCarousel(story, (current, page) => {
    if (index === active) setAudio(current, page);
  }));
  feed.replaceChildren(...carousels.map(({element}) => element));
  feed.hidden = false;
  message.hidden = true;
  document.getElementById('watch-hint').hidden = false;
  document.getElementById('watch-navigation').hidden = ready.length < 2;
  go(0);
}).catch(error => { message.textContent = error.message; });
