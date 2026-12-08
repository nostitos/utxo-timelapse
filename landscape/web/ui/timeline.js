// Bottom timeline (landscape/SPEC.md §8): the scrubber with halving marks across the whole
// width, and under it the transport, the speed menu, one field with the exact block and its UTC
// date (each editable) and Follow at the left; Places, Owners, Fly and Share with icons and
// labels at the right, then Sound, Settings and Help as icons. Follow toggles Follow tip and
// Sound the sound switch, and both show their state; Fly opens the Fly menu (the camera, the
// crafts and Stack sats) and is lit while flying. Fly only when onFly is given: touch-only
// devices leave it out; Owners stays hidden until setOwnersAvailable(true), once the site has
// owner data. Narrower windows (app.css) drop the date and then the labels.

import { SHARE_ICON } from './share.js';
import { SPEEDS, SPEED_KEYS, STEP_LARGE, speedById, speedHint } from './playback.js';
import { dateToBlock, parseUtc } from './time.js';
import { fmtInt, isoUtc } from './format.js';

const ICONS = {
  play: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 2.5v11l9-5.5z"/></svg>',
  pause: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h2.8v11H4zM9.2 2.5H12v11H9.2z"/></svg>',
  back: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12 3v10L5 8z"/><path d="M3.2 3h1.6v10H3.2z"/></svg>',
  fwd: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3v10l7-5z"/><path d="M11.2 3h1.6v10h-1.6z"/></svg>',
  backLarge: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10L1.5 8zM15 3v10L8.5 8z"/></svg>',
  fwdLarge: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 3v10l6.5-5zM8 3v10l6.5-5z"/></svg>',
  places: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M8 .9a5.1 5.1 0 0 0-5.1 5.1c0 3.9 5.1 9.1 5.1 9.1s5.1-5.2 5.1-9.1A5.1 5.1 0 0 0 8 .9zm0 7.1a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"/></svg>',
  settings: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M6.13 2.72L6.55 .85h2.9l.42 1.87.54.23 1.62-1.03 2.05 2.05-1.03 1.62.23.54 1.87.42v2.9l-1.87.42-.23.54 1.03 1.62-2.05 2.05-1.62-1.03-.54.23-.42 1.87h-2.9l-.42-1.87-.54-.23-1.62 1.03-2.05-2.05 1.03-1.62-.23-.54L.85 9.45v-2.9l1.87-.42.23-.54-1.03-1.62 2.05-2.05 1.62 1.03zM10.3 8a2.3 2.3 0 1 0-4.6 0 2.3 2.3 0 0 0 4.6 0z"/></svg>',
  fly: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 .8c.55 0 .95.5.95 1.2v4.1l6 3.3v1.6L8.95 9.2v3.2l1.75 1.3v1.3L8 14.2 5.3 15v-1.3l1.75-1.3V9.2L1.05 11V9.4l6-3.3V2c0-.7.4-1.2.95-1.2z"/></svg>',
  follow: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 7.2h6.9V3.9L12.4 8l-4.5 4.1V8.8H1z"/><path d="M13.4 2.2H15v11.6h-1.6z"/></svg>',
  sound: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 5.6h2.7L8 2.4v11.2L4.2 10.4H1.5z"/><path d="M10.2 5.2a3.6 3.6 0 0 1 0 5.6l-.9-1.1a2.2 2.2 0 0 0 0-3.4z"/><path d="M11.9 3a6.4 6.4 0 0 1 0 10l-.9-1.1a5 5 0 0 0 0-7.8z"/></svg>',
  soundOff: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 5.6h2.7L8 2.4v11.2L4.2 10.4H1.5z"/><path d="M10.4 5.9l4.2 4.2M14.6 5.9l-4.2 4.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  owners: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M1.4 2.4v5.3l7.3 7.3 6-6-7.3-7.3H2.4a1 1 0 0 0-1 .7zm3.3 1.1a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6z"/></svg>',
};
const HALVINGS = [210000, 420000, 630000, 840000];

export function createTimeline({ container, tip, blocktimes, playback, onSeek, onTx = null, onNotice, onPlaces, onSettings, onHelp, onFollow = null, onFly = null, onSound = null, onShare = null, onOwners = null }) {
  let tipBlock = tip;
  // A labelled button: an icon, and a label that narrow windows hide (app.css).
  const labelled = (act, icon, label, attrs) =>
    '<button type="button" class="tl-text tl-' + act + '" data-act="' + act + '" ' + attrs + '>' + ICONS[icon] + '<span class="tl-label">' + label + '</span></button>';
  container.innerHTML =
    '<div class="tl-transport">' +
    '<button type="button" class="tl-btn" data-act="backLarge" title="Back ' + fmtInt(STEP_LARGE) + ' blocks (Shift+[)" aria-label="Back ' + fmtInt(STEP_LARGE) + ' blocks">' + ICONS.backLarge + '</button>' +
    '<button type="button" class="tl-btn" data-act="back" title="Back 1 block ([)" aria-label="Back 1 block">' + ICONS.back + '</button>' +
    '<button type="button" class="tl-btn tl-play" data-act="play" title="Play or pause (Space)" aria-label="Play">' + ICONS.play + '</button>' +
    '<button type="button" class="tl-btn" data-act="fwd" title="Forward 1 block (])" aria-label="Forward 1 block">' + ICONS.fwd + '</button>' +
    '<button type="button" class="tl-btn" data-act="fwdLarge" title="Forward ' + fmtInt(STEP_LARGE) + ' blocks (Shift+])" aria-label="Forward ' + fmtInt(STEP_LARGE) + ' blocks">' + ICONS.fwdLarge + '</button>' +
    '</div>' +
    '<select class="tl-speed" aria-label="Playback speed">' +
    SPEEDS.map((s) => {
      const key = Object.keys(SPEED_KEYS).find((code) => SPEED_KEYS[code] === s.id);
      return '<option value="' + s.id + '" title="' + speedHint(s) + (key ? ' (key ' + key.slice(5) + ')' : '') + '">' + s.label + '</option>';
    }).join('') +
    '</select>' +
    '<div class="tl-track"><div class="tl-marks" aria-hidden="true"></div>' +
    '<input type="range" class="tl-scrub" min="0" max="' + tipBlock + '" step="1" value="0" aria-label="Block (drag to scrub)"></div>' +
    '<div class="tl-field tl-where">' +
    '<input type="text" class="tl-block" inputmode="numeric" spellcheck="false" autocomplete="off" aria-label="Block height or transaction id" title="Block height or transaction id: type or paste one and press Enter">' +
    '<span class="tl-sep" aria-hidden="true">\u00b7</span>' +
    '<input type="text" class="tl-date" spellcheck="false" autocomplete="off" placeholder="YYYY-MM-DD HH:MM" aria-label="Date and time, UTC (YYYY-MM-DD or YYYY-MM-DD HH:MM:SS)" title="The block\u2019s date and time, UTC: type a date and press Enter">' +
    '<span class="tl-utc" aria-hidden="true">UTC</span>' +
    '</div>' +
    (onFollow ? labelled('follow', 'follow', 'Follow', 'aria-pressed="false" title="Follow the tip: the camera moves with the newest block (N)"') : '') +
    '<div class="tl-tools">' +
    labelled('places', 'places', 'Places', 'aria-haspopup="true" title="Places: fly to landmarks in the data (P)"') +
    (onOwners ? labelled('owners', 'owners', 'Owners', 'aria-haspopup="true" aria-pressed="false" hidden title="Owners: light up the outputs held by known exchange addresses (O)"') : '') +
    (onFly ? labelled('fly', 'fly', 'Fly', 'aria-haspopup="true" aria-pressed="false" title="Fly: the camera, a plane, a bird or a jet, and Stack sats (F flies the camera, T takes off)"') : '') +
    '</div>' +
    (onShare ? '<button type="button" class="tl-text tl-share" data-act="share" aria-haspopup="dialog" aria-label="Share this view" title="Share this view or selected cell">' + SHARE_ICON + '<span class="tl-label">Share</span></button>' : '') +
    '<div class="tl-sys">' +
    (onSound ? '<button type="button" class="tl-btn tl-icon" data-act="sound" aria-pressed="false" aria-label="Sound" title="Sound: a click for each spend flash on screen, darker for older coins, louder for more BTC and nearer the view; the engine in plane mode (M)">' + ICONS.soundOff + '</button>' : '') +
    '<button type="button" class="tl-btn tl-icon" data-act="settings" aria-label="Settings" title="Graphics settings (G)">' + ICONS.settings + '</button>' +
    '<button type="button" class="tl-text tl-round" data-act="help" title="Keyboard and mouse (H or ?)" aria-label="Help">?</button>' +
    '</div>';

  const q = (s) => container.querySelector(s);
  const scrub = q('.tl-scrub');
  const blockInput = q('.tl-block');
  const dateInput = q('.tl-date');
  const playBtn = q('[data-act="play"]');
  const speedSelect = q('.tl-speed');
  const followBtn = q('[data-act="follow"]');
  const flyBtn = q('[data-act="fly"]');
  const soundBtn = q('[data-act="sound"]');
  const ownersBtn = q('[data-act="owners"]');
  const marks = q('.tl-marks');
  let dragging = false;
  let shown = { block: null, playing: null, speed: null };

  function renderMarks() {
    const items = HALVINGS.filter((h) => h <= tipBlock).map((h, i) =>
      '<span class="tl-mark" style="left:' + ((h / tipBlock) * 100).toFixed(4) + '%" title="Halving ' + (i + 1) + ' \u00b7 block ' + fmtInt(h) + '"></span>');
    marks.innerHTML = items.join('');
  }
  renderMarks();

  const actions = {
    play: () => playback.toggle(),
    back: () => playback.step(-1),
    fwd: () => playback.step(1),
    backLarge: () => playback.step(-STEP_LARGE),
    fwdLarge: () => playback.step(STEP_LARGE),
    places: () => onPlaces && onPlaces(q('[data-act="places"]')),
    settings: () => onSettings && onSettings(),
    help: () => onHelp && onHelp(),
    follow: () => onFollow && onFollow(),
    fly: () => onFly && onFly(),
    sound: () => onSound && onSound(),
    share: () => onShare && onShare(),
    owners: () => onOwners && onOwners(),
  };
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || !container.contains(btn)) return;
    if (actions[btn.dataset.act]) actions[btn.dataset.act]();
    btn.blur();
  });

  q('[data-act="share"]')?.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') e.stopPropagation(); });

  speedSelect.addEventListener('change', () => {
    playback.setSpeed(speedSelect.value);
    // Back to the page, so Space and the speed keys work again.
    speedSelect.blur();
  });

  scrub.addEventListener('pointerdown', () => {
    dragging = true;
  });
  scrub.addEventListener('input', () => {
    dragging = true;
    playback.scrubTo(Number(scrub.value));
  });
  scrub.addEventListener('change', () => {
    dragging = false;
    playback.scrubEnd(Number(scrub.value));
    scrub.blur();
  });
  const endDrag = () => {
    if (dragging && !playback.state.scrubbing) dragging = false;
  };
  window.addEventListener('pointerup', endDrag);

  function commitBlock() {
    const v = blockInput.value.trim();
    // A transaction id (ui/tx.js) opens that transaction at its block.
    if (onTx && /^[0-9a-f]{64}$/i.test(v)) {
      blockInput.blur();
      onTx(v.toLowerCase());
      return;
    }
    if (!/^\d+$/.test(v)) {
      if (onNotice) onNotice('Enter a block height from 0 to ' + fmtInt(tipBlock) + (onTx ? ', or a transaction id' : ''), 'warn');
      return;
    }
    const b = Math.min(Number(v), tipBlock);
    onSeek(b);
    blockInput.blur();
  }
  blockInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitBlock();
    if (e.key === 'Escape') blockInput.blur();
  });
  blockInput.addEventListener('change', commitBlock);

  function commitDate() {
    const t = parseUtc(dateInput.value);
    if (t == null) {
      if (onNotice) onNotice('Enter a UTC date such as 2014-08-04 or 2014-08-04 14:30', 'warn');
      return;
    }
    const b = dateToBlock(blocktimes, t, tipBlock + 1);
    if (b == null) {
      if (onNotice) onNotice('That date is after the latest available block', 'warn');
      return;
    }
    onSeek(b);
    dateInput.blur();
  }
  dateInput.addEventListener('change', commitDate);
  dateInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitDate();
    if (e.key === 'Escape') dateInput.blur();
  });

  return {
    element: container,
    get dragging() {
      return dragging;
    },
    setTip(t) {
      tipBlock = t;
      scrub.max = String(t);
      blockInput.max = String(t);
      renderMarks();
    },
    /** Show whether Follow tip is on. */
    setFollow(on) {
      if (!followBtn) return;
      followBtn.classList.toggle('on', !!on);
      followBtn.setAttribute('aria-pressed', String(!!on));
    },
    /** Show whether the camera or a craft is flying. */
    setFly(on) {
      if (!flyBtn) return;
      flyBtn.classList.toggle('on', !!on);
      flyBtn.setAttribute('aria-pressed', String(!!on));
    },
    /** Show whether sound is on. */
    setSound(on) {
      if (!soundBtn) return;
      soundBtn.classList.toggle('on', !!on);
      soundBtn.setAttribute('aria-pressed', String(!!on));
      soundBtn.innerHTML = on ? ICONS.sound : ICONS.soundOff;
    },
    /** Show the Owners button (owner data exists) and whether any owner is lit. */
    setOwnersAvailable(available) {
      if (ownersBtn) ownersBtn.hidden = !available;
    },
    setOwners(on) {
      if (!ownersBtn) return;
      ownersBtn.classList.toggle('on', !!on);
      ownersBtn.setAttribute('aria-pressed', String(!!on));
    },
    update(block, state) {
      if (block != null && block !== shown.block) {
        if (!dragging) scrub.value = String(block);
        if (document.activeElement !== blockInput) blockInput.value = String(block);
        if (document.activeElement !== dateInput) dateInput.value = isoUtc(blocktimes[block]).replace(' UTC', '');
        shown.block = block;
        scrub.style.setProperty('--fill', ((block / Math.max(1, tipBlock)) * 100).toFixed(3) + '%');
      }
      if (state && state.playing !== shown.playing) {
        playBtn.innerHTML = state.playing ? ICONS.pause : ICONS.play;
        playBtn.setAttribute('aria-label', state.playing ? 'Pause' : 'Play');
        playBtn.classList.toggle('on', state.playing);
        shown.playing = state.playing;
      }
      if (state && state.speed !== shown.speed) {
        speedSelect.value = speedById(state.speed).id;
        speedSelect.title = speedSelect.selectedOptions[0].title;
        shown.speed = state.speed;
      }
    },
  };
}
