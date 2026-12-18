// Seat draw: every player gets a distinct random seat, and optionally one of them the button.
// Randomness comes from crypto.getRandomValues with rejection sampling, so every seating
// (and every button) is exactly equally likely; nothing leaves the browser.

((root) => {
  'use strict';

  const STORAGE_KEY = 'poker-stats-seat-draw';
  const MIN_SEATS = 2;
  const MAX_SEATS = 10;
  const MAX_NAME = 40;
  const DEFAULT_SEATS = 9;

  /** One name per line, trimmed; blank lines dropped; duplicates compared trimmed and lowercased. */
  function parseNames(text) {
    const names = String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const seen = new Set();
    const duplicates = [];
    for (const name of names) {
      const key = name.toLowerCase();
      if (seen.has(key) && !duplicates.includes(key)) duplicates.push(key);
      seen.add(key);
    }
    return { names, duplicates, tooLong: names.filter(name => name.length > MAX_NAME) };
  }

  /** What stops a draw, or null when the table can be drawn. */
  function problem(names, seats) {
    const parsed = typeof names === 'string' ? parseNames(names) : names;
    if (!Number.isInteger(seats) || seats < MIN_SEATS || seats > MAX_SEATS) return { kind: 'seats' };
    if (parsed.duplicates.length) return { kind: 'duplicate', names: parsed.duplicates };
    if (parsed.tooLong.length) return { kind: 'long' };
    if (parsed.names.length < 2) return { kind: 'few' };
    if (parsed.names.length > seats) return { kind: 'many', players: parsed.names.length, seats };
    return null;
  }

  /** A uniform integer in [0, n) from a source of uniform 32-bit unsigned integers. */
  function randomBelow(n, next) {
    if (!Number.isInteger(n) || n < 1 || n > 2 ** 32) throw new RangeError('n out of range');
    const limit = 2 ** 32 - (2 ** 32 % n);
    for (;;) {
      const value = next();
      if (!Number.isInteger(value) || value < 0 || value >= 2 ** 32) throw new RangeError('bad random value');
      if (value < limit) return value % n;
    }
  }

  /** Fisher–Yates on a copy. */
  function shuffle(items, next) {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = randomBelow(i + 1, next);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  /**
   * seats: array of length `seats`, each a player name or null for an empty seat (index 0 = seat 1).
   * button: index of the seat holding the button, always an occupied one, or null when not drawn.
   */
  function drawSeats(names, seats, next, { button = false } = {}) {
    const order = shuffle([...Array(seats).keys()], next);
    const table = Array(seats).fill(null);
    names.forEach((name, i) => { table[order[i]] = name; });
    const occupied = table.map((name, i) => (name === null ? -1 : i)).filter(i => i >= 0);
    return { seats: table, button: button ? occupied[randomBelow(occupied.length, next)] : null };
  }

  const cryptoNext = () => {
    const buffer = new Uint32Array(1);
    root.crypto.getRandomValues(buffer);
    return buffer[0];
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { parseNames, problem, randomBelow, shuffle, drawSeats, MIN_SEATS, MAX_SEATS, MAX_NAME };
  }

  const doc = root.document;
  const form = doc?.getElementById('seat-draw-form');
  if (!form) return;
  const i18n = root.PokerI18n;
  const t = (key, args) => (i18n ? i18n.t(key, args) : key);
  const $ = id => doc.getElementById(id);
  const num = value => (i18n ? i18n.number(String(value)) : String(value));

  const fresh = () => ({ seats: DEFAULT_SEATS, names: '', button: true, result: null });
  function load() {
    try {
      const saved = JSON.parse(root.localStorage.getItem(STORAGE_KEY));
      if (!saved || typeof saved !== 'object') return fresh();
      const seats = Number.isInteger(saved.seats) && saved.seats >= MIN_SEATS && saved.seats <= MAX_SEATS
        ? saved.seats : DEFAULT_SEATS;
      const names = typeof saved.names === 'string' ? saved.names.slice(0, 2000) : '';
      let result = null;
      const r = saved.result;
      if (r && Array.isArray(r.seats) && r.seats.length >= MIN_SEATS && r.seats.length <= MAX_SEATS
        && r.seats.every(s => s === null || (typeof s === 'string' && s.length <= MAX_NAME))
        && (r.button === null || (Number.isInteger(r.button) && typeof r.seats[r.button] === 'string'))
        && typeof r.names === 'string') {
        result = { seats: r.seats, button: r.button, names: r.names.slice(0, 2000) };
      }
      return { seats, names, button: saved.button !== false, result };
    } catch { return fresh(); }
  }
  let state = load();
  let confirmTimer = null;
  const save = () => { try { root.localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* Private mode may block storage. */ } };

  // A result is current while the list and seat count are the ones it was drawn from.
  const signature = () => `${state.seats}\n${parseNames(state.names).names.join('\n').toLowerCase()}`;

  function errorText(issue) {
    switch (issue.kind) {
      case 'duplicate': return t('seat-draw-error-duplicate', { names: i18n ? i18n.list(issue.names) : issue.names.join(', ') });
      case 'long': return t('seat-draw-error-long', { max: num(MAX_NAME) });
      case 'many': return t('seat-draw-error-many', { players: num(issue.players), seats: num(issue.seats) });
      case 'few': return t('seat-draw-error-few');
      default: return '';
    }
  }

  function seatNode(index, name, hasButton, total) {
    const seat = doc.createElement('li');
    seat.className = `seat-draw-seat${name === null ? ' is-open' : ''}`;
    // Slot 0 at the top is the dealer; seats 1..n run clockwise from the dealer's left.
    const angle = -Math.PI / 2 + ((index + 1) * 2 * Math.PI) / (total + 1);
    seat.style.left = `${50 + 50 * Math.cos(angle)}%`;
    seat.style.top = `${50 + 50 * Math.sin(angle)}%`;
    seat.style.setProperty('--seat-delay', `${index * 60}ms`);
    const number = doc.createElement('span');
    number.className = 'seat-draw-number';
    number.textContent = num(index + 1);
    const label = doc.createElement('b');
    label.textContent = name ?? t('seat-draw-open');
    seat.append(number, label);
    if (hasButton) {
      const chip = doc.createElement('span');
      chip.className = 'seat-draw-chip';
      chip.textContent = 'D';
      chip.title = t('seat-draw-button-mark');
      seat.append(chip);
    }
    return seat;
  }

  function lines(result) {
    return result.seats.map((name, i) => (name === null ? null : `${t('seat-draw-seat', { seat: num(i + 1) })} ${name}${result.button === i ? ` (${t('seat-draw-button-mark')})` : ''}`))
      .filter(Boolean);
  }

  function render({ animate = false } = {}) {
    const parsed = parseNames(state.names);
    const issue = problem(parsed, state.seats);
    $('seat-draw-names').setAttribute('aria-invalid', issue && issue.kind !== 'few' ? 'true' : 'false');
    $('seat-draw-count').textContent = t('seat-draw-count', { players: num(parsed.names.length), seats: num(state.seats) });
    $('seat-draw-error').textContent = issue && !(issue.kind === 'few' && parsed.names.length === 0) ? errorText(issue) : '';
    const draw = $('seat-draw-draw');
    draw.disabled = issue !== null;
    const result = state.result;
    draw.textContent = t(result ? 'seat-draw-redraw' : 'seat-draw-draw');

    const table = $('seat-draw-table');
    table.classList.toggle('is-drawing', animate);
    const seats = result ? result.seats : Array(state.seats).fill(null);
    const dealer = doc.createElement('li');
    dealer.className = 'seat-draw-dealer';
    dealer.textContent = t('seat-draw-dealer');
    table.replaceChildren(dealer, ...seats.map((name, i) => seatNode(i, name, result?.button === i, seats.length)));
    table.classList.toggle('is-empty', !result);

    const list = $('seat-draw-list');
    list.replaceChildren(...(result ? lines(result) : []).map(text => {
      const item = doc.createElement('li');
      item.textContent = text;
      return item;
    }));
    $('seat-draw-status').textContent = !result ? t('seat-draw-empty')
      : result.names !== signature() ? t('seat-draw-stale') : '';
    $('seat-draw-copy').hidden = !result;
    $('seat-draw-copy').textContent = t('seat-draw-copy');
    $('seat-draw-reset').textContent = t(confirmTimer ? 'seat-draw-reset-confirm' : 'seat-draw-reset');
    save();
  }

  function fill() {
    $('seat-draw-seats').value = String(state.seats);
    $('seat-draw-names').value = state.names;
    $('seat-draw-button').checked = state.button;
    render();
  }

  const select = $('seat-draw-seats');
  for (let n = MIN_SEATS; n <= MAX_SEATS; n += 1) {
    const option = doc.createElement('option');
    option.value = option.textContent = String(n);
    select.append(option);
  }

  form.addEventListener('input', event => {
    const target = event.target;
    if (target.id === 'seat-draw-seats') state.seats = Number(target.value);
    else if (target.id === 'seat-draw-names') state.names = target.value;
    else if (target.id === 'seat-draw-button') state.button = target.checked;
    render();
  });
  form.addEventListener('change', event => {
    if (event.target.id === 'seat-draw-seats') { state.seats = Number(event.target.value); render(); }
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const parsed = parseNames(state.names);
    if (problem(parsed, state.seats)) return;
    const drawn = drawSeats(parsed.names, state.seats, cryptoNext, { button: state.button });
    state.result = { ...drawn, names: signature() };
    render({ animate: !root.matchMedia?.('(prefers-reduced-motion: reduce)').matches });
  });

  doc.addEventListener('click', event => {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.id === 'seat-draw-reset') {
      // Two clicks, so a stray tap never wipes the list.
      if (!confirmTimer) {
        target.textContent = t('seat-draw-reset-confirm');
        confirmTimer = root.setTimeout(() => { confirmTimer = null; target.textContent = t('seat-draw-reset'); }, 3000);
        return;
      }
      root.clearTimeout(confirmTimer);
      confirmTimer = null;
      target.textContent = t('seat-draw-reset');
      state = { ...fresh(), seats: state.seats, button: state.button };
      fill();
    } else if (target.id === 'seat-draw-copy' && state.result) {
      const text = lines(state.result).join('\n');
      const done = key => {
        target.textContent = t(key);
        root.setTimeout(() => { target.textContent = t('seat-draw-copy'); }, 1500);
      };
      Promise.resolve()
        .then(() => root.navigator.clipboard.writeText(text))
        .then(() => done('seat-draw-copied'), () => done('seat-draw-copy-failed'));
    }
  });

  i18n?.subscribe(() => render());
  fill();
})(typeof window !== 'undefined' ? window : globalThis);
