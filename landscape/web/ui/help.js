// Touch, keyboard and mouse reference, shown in <dialog id="help">.

// Each entry: [keys or gestures, description]. Strings starting with '~' are gestures.
const TOUCH = ['Touch', [
  [['~One finger'], 'Pan; the ground stays under your finger'],
  [['~Pinch'], 'Zoom around your fingers'],
  [['~Twist'], 'Rotate'],
  [['~Two fingers up or down'], 'Tilt'],
  [['~Tap'], 'Inspect the cell'],
  [['~Double-tap'], 'Fly closer; keep the second tap down and drag to zoom'],
  [['~Two-finger tap'], 'Zoom out'],
]];

const SECTIONS = [
  ['Time', [
    [['Space'], 'Play or pause'],
    [['[', ']'], 'Back or forward 1 block (exact)'],
    [['Shift', '[', ']'], 'Back or forward 1,008 blocks (about a week)'],
    [['0', '1', '2', '3', '4'], 'Speed 0.5\u00d7, 1\u00d7, 2\u00d7, 5\u00d7, Max (the speed menu also offers 10\u00d7 and 20\u00d7); 1\u00d7 is 60 blocks, about 10 hours of Bitcoin, every second'],
    [['N'], 'Follow the tip (the Follow button): the camera moves with the newest block, while playing and when you scrub or step, and you can still pan, orbit and zoom; N again stops'],
    [['M', '~Sound button'], 'Sound on or off: a click for each spend flash on screen while playing, darker for older coins, louder for more BTC and nearer the view; the engine in plane mode'],
  ]],
  ['Sharing', [
    [['~Share button'], 'Copy the current location, block and appearance, a selected cell with its details open, or an open transaction. Cell and transaction links open paused; view links can autoplay.'],
  ]],
  ['Transactions', [
    [['~Block field'], 'Paste a transaction id and press Enter: the landscape draws it where it stands, going forward to its block only when it is later (the camera flies to it while Follow is on), ribbons rising red from the coins it spent in one arch, white across its top, and falling green to the coins it made. When most of the value stays where it was, the coins there are joined by a small hop among the columns and every coin elsewhere has its own arc to or from it (Settings, Transactions, Transaction shape). Fly to it keeps every ribbon in view'],
    [['~Trace'], 'In a cell\u2019s outputs, open the transaction that created that output'],
    [['~\u2190 tx', '~tx \u2192'], 'Open the transaction that created an input or spent an output; the ones before stay as a dim trail'],
    [['~Step back', '~Step forward'], 'One hop at once along the largest input or output, without waiting for the pulse or the camera; Animation off drops the pulse and the flight everywhere, and Follow then hops as fast as the lookups answer'],
    [['~Follow back', '~Follow forward'], 'Hop on by itself along the largest input or output, one transaction after another, until the coin was newly mined or is unspent; the button turns into Stop, and Stop or Esc ends it'],
    [['~Replay'], 'Run the pulse from the coins spent to the coins made again; outputs spent by the block shown are hollow'],
    [['~Look for exchanges'], 'With owner data: name the exchanges among its coins and colour their ribbons; Light shows one in the Owners view. While coinjoin types are lit, it reads Look for coinjoins and names those types'],
    [['~Row or ribbon'], 'Point at a row of the card or at a ribbon to light the other; a ribbon also says what it carries and what its colour means (red spent, green made, amber your selected coin). Click a ribbon to open the transaction that made that input or spent that output'],
    [['Esc'], 'Close the cell over the transaction, then the transaction'],
  ]],
  ['Map mode', [
    [['~Drag'], 'Pan; the grabbed point stays under the cursor'],
    [['~Right-drag', 'Shift'], 'Orbit around the point under the cursor'],
    [['~Wheel', '~Trackpad pinch'], 'Zoom toward the cursor'],
    [['~Double-click'], 'Fly to that point'],
    [['~Point'], 'The card under the block shows the amount range, blocks and unspent outputs under the cursor'],
    [['~Click', 'I'], 'Inspect the cell under the cursor'],
    [['\u2190', '\u2191', '\u2192', '\u2193'], 'Pan (Shift for 4\u00d7)'],
    [['Q', 'E'], 'Rotate around the screen centre'],
    [['PgUp', 'PgDn'], 'Tilt'],
  ]],
  ['Fly', [
    [['~Fly button'], 'Fly the camera, a plane, a bird or a jet, or play Stack sats; while you fly the button is lit and lands'],
    [['F'], 'Fly the camera: enter or leave flight mode'],
    [['~Mouse'], 'Look (drag when pointer lock is unavailable)'],
    [['W', 'A', 'S', 'D'], 'Fly; Shift for 4\u00d7'],
    [['E', 'Q'], 'Up and down'],
    [['~Wheel'], 'Flight speed'],
    [['~Crosshair'], 'The card under the block shows the amount range, blocks and unspent outputs it points at'],
    [['I'], 'Inspect the cell at the crosshair'],
    [['Esc'], 'Back to map mode'],
  ]],
  ['Crafts', [
    [['T'], 'Take off from the centre of the view; T again lands in map mode'],
    [['C'], 'Next craft: plane, bird, jet (also in flight)'],
    [['Enter'], 'Stack sats: 60 s to follow coin trails and grab coins on the tallest columns, each worth its row\u2019s amount'],
    [['~Mouse'], 'Stick that springs back: sideways banks, up raises the nose (Invert Y switches it)'],
    [['A', 'D', '\u2190', '\u2192'], 'Bank left or right; the bank turns the craft'],
    [['\u2191', '\u2193'], 'Nose up or down; nose up in a bank tightens the turn'],
    [['W', 'S'], 'Faster or slower; hold Shift to boost'],
    [['~Wheel'], 'Camera closer or farther'],
    [['Esc'], 'Back to map mode'],
  ], { flyOnly: true }],
  ['Panels', [
    [['G'], 'Graphics settings'],
    [['P'], 'Places: fly to landmarks in the data, from the first 50 BTC rewards to the dust ridge'],
    [['O'], 'Owners: light up the outputs held by known exchange addresses, in each exchange\u2019s colour (the small ones together in grey)', { owners: true }],
    [['H', '?'], 'This help'],
    [['Esc'], 'Close the inspector or a panel'],
  ]],
];

function keyHtml(k) {
  return k.startsWith('~') ? '<span class="gesture">' + k.slice(1) + '</span>' : '<kbd>' + k + '</kbd>';
}

/** touchFirst puts the touch gestures first (phones and tablets without a mouse). */
export function createHelp(dialog, { touchFirst = false } = {}) {
  // Touch-only devices have no plane mode (Crafts), so its keys are left out there.
  const sections = SECTIONS.filter((s) => !(touchFirst && s[2] && s[2].flyOnly));
  const list = touchFirst ? [TOUCH, ...sections] : [...sections, TOUCH];
  // The Owners line appears once the site has owner data (setOwners).
  let owners = false;
  const release = dialog.ownerDocument.documentElement.dataset.release;
  const html = () => list.map(([title, rows]) =>
    '<section><h3>' + title + '</h3><dl>' +
    rows.filter((r) => owners || !(r[2] && r[2].owners)).map(([keys, v]) => '<div><dt>' + keys.map(keyHtml).join('') + '</dt><dd>' + v + '</dd></div>').join('') +
    '</dl></section>').join('');
  dialog.innerHTML =
    '<div class="help-head"><div><span class="eyebrow">UTXO Timelapse \u00b7 Landscape</span>' +
    '<h2>Every unspent output, <em>in three dimensions.</em></h2></div>' +
    '<div class="help-tools"><a class="help-guide" href="/guide/" target="_blank" rel="noopener">Read the guide</a>' +
    '<button type="button" class="icon-btn" data-close aria-label="Close help">\u00d7</button></div></div>' +
    '<p class="help-lead">Left to right: the block that created each output, one column per 64 blocks. ' +
    'Front to back: its amount, on the film\u2019s 2,072 rows, with the largest amounts farthest away. ' +
    'Height and colour measure the outputs still unspent at the current block. ' +
    'Your browser replays that state exactly from the change log, block by block.</p>' +
    '<div class="help-grid">' + html() + '</div>' +
    // The release this tab's code came from (the online shell names it; a local run has none).
    (release ? '<p class="help-release">Version ' + release + '</p>' : '');
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  return {
    get open() {
      return dialog.open;
    },
    toggle() {
      if (dialog.open) dialog.close();
      else dialog.showModal();
    },
    close() {
      if (dialog.open) dialog.close();
    },
    /** Lists the O key once the site has owner data. */
    setOwners(on) {
      if (owners === !!on) return;
      owners = !!on;
      dialog.querySelector('.help-grid').innerHTML = html();
    },
  };
}
