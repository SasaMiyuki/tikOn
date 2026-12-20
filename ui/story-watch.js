import {storyAudio, storyCarousel, storyRequest} from '/story-player.js';

const feed = document.getElementById('watch-feed');
const position = document.getElementById('watch-position');
const message = document.getElementById('watch-message');
const previous = document.getElementById('watch-previous');
const next = document.getElementById('watch-next');
const audio = storyAudio(document.getElementById('voice'), document.getElementById('music'),
  document.getElementById('voice-button'), document.getElementById('music-button'), document.getElementById('voice-playback'));
let carousels = [];
let active = -1;

function selectWork() {
  if (!feed.clientHeight || !carousels.length) return;
  const index = Math.max(0, Math.min(carousels.length - 1, Math.round(feed.scrollTop / feed.clientHeight)));
  if (index === active) return;
  active = index;
  previous.disabled = active === 0;
  next.disabled = active === carousels.length - 1;
  position.textContent = `第 ${active + 1} / ${carousels.length} 部`;
  const [story, page] = carousels[active].read();
  audio.setMusic(story);
  audio.setVoice(story, page);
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
  carousels = ready.map((story, index) => storyCarousel(story, (current, page) => {
    if (index === active) audio.setVoice(current, page);
  }));
  feed.replaceChildren(...carousels.map(({element}) => element));
  feed.hidden = false;
  message.hidden = true;
  document.getElementById('watch-hint').hidden = false;
  document.getElementById('watch-navigation').hidden = ready.length < 2;
  const requested = new URLSearchParams(location.search).get('story');
  go(Math.max(0, ready.findIndex(story => story.id === requested)));
}).catch(error => { message.textContent = error.message; });
