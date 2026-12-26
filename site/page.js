// The notes follow the clip, and a click on a note goes to that moment.
const clip = document.getElementById('clip');
const notes = [...document.querySelectorAll('[data-at]')];
// Phones get a clip of the phone view, with its own times.
const phone = matchMedia('(width < 640px)').matches;
if (phone) clip.poster = 'media/job-phone.webp';
const at = (note) => Number(phone ? note.dataset.phone : note.dataset.at);
const follow = () => {
  const now = notes.findLast((n) => clip.currentTime >= at(n) - 0.05);
  for (const n of notes)
    if (n === now && clip.currentTime > 0) n.setAttribute('aria-current', 'step');
    else n.removeAttribute('aria-current');
};
clip.addEventListener('timeupdate', follow);
clip.addEventListener('seeked', follow);
for (const note of notes)
  note.addEventListener('click', () => {
    clip.currentTime = at(note) + 0.01;
    void clip.play();
  });

const copy = document.getElementById('copy');
copy.addEventListener('click', async () => {
  const lines = document.getElementById('lines');
  try {
    await navigator.clipboard.writeText(lines.textContent);
    copy.textContent = 'Copied';
  } catch {
    getSelection().selectAllChildren(lines); // no clipboard here: at least it is selected
    copy.textContent = 'Press Ctrl+C or Cmd+C';
  }
  setTimeout(() => (copy.textContent = 'Copy the lines'), 2500);
});
