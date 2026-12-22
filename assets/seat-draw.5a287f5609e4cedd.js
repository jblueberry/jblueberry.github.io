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

  /**
   * What stops a draw, or null when the table can be drawn. A playing dealer
   * sits in the dealer's place, one more than the numbered seats.
   */
  function problem(names, seats, { dealer = false } = {}) {
    const parsed = typeof names === 'string' ? parseNames(names) : names;
    if (!Number.isInteger(seats) || seats < MIN_SEATS || seats > MAX_SEATS) return { kind: 'seats' };
    if (parsed.duplicates.length) return { kind: 'duplicate', names: parsed.duplicates };
    if (parsed.tooLong.length) return { kind: 'long' };
    if (parsed.names.length < 2) return { kind: 'few' };
    const room = seats + (dealer ? 1 : 0);
    if (parsed.names.length > room) return { kind: 'many', players: parsed.names.length, seats: room };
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

  /** The listed name matching `wanted` after trimming and lowercasing, or null. */
  const findName = (names, wanted) => {
    const key = String(wanted ?? '').trim().toLowerCase();
    return key ? names.find(name => name.toLowerCase() === key) ?? null : null;
  };

  /**
   * seats: array of length `seats`, each a player name or null for an empty seat (index 0 = seat 1).
   * dealer: the player in the dealer's place, or null when the dealer does not play.
   *   `dealer: true` draws one uniformly; a name puts that player there.
   * button: index of the seat holding the button (-1 = the dealer's place), always an
   *   occupied one, or null when not drawn.
   * Every seating allowed by the options is equally likely.
   */
  function drawSeats(names, seats, next, { button = false, dealer = false } = {}) {
    let seated = null, rest = names;
    if (dealer !== false) {
      seated = typeof dealer === 'string' ? findName(names, dealer) : names[randomBelow(names.length, next)];
      if (seated === null) throw new RangeError('dealer is not on the list');
      rest = names.filter(name => name !== seated);
    }
    const order = shuffle([...Array(seats).keys()], next);
    const table = Array(seats).fill(null);
    rest.forEach((name, i) => { table[order[i]] = name; });
    const occupied = [...(seated === null ? [] : [-1]), ...table.map((name, i) => (name === null ? -1 : i)).filter(i => i >= 0)];
    return { seats: table, dealer: seated, button: button ? occupied[randomBelow(occupied.length, next)] : null };
  }

  /**
   * The seat facing the dealer, who deals the second deck: the dealer's place and
   * the numbered seats form one ring, and the occupied seat nearest the point
   * across from the dealer wins; of two equally near, the lower seat number.
   */
  function oppositeSeat(seats) {
    const ring = seats.length + 1, across = ring / 2;
    let best = null;
    seats.forEach((name, i) => {
      if (name === null) return;
      const distance = Math.abs(i + 1 - across);
      if (best === null || distance < best.distance) best = { index: i, distance };
    });
    return best ? best.index : null;
  }

  const cryptoNext = () => {
    const buffer = new Uint32Array(1);
    root.crypto.getRandomValues(buffer);
    return buffer[0];
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { parseNames, problem, randomBelow, shuffle, drawSeats, oppositeSeat, findName, MIN_SEATS, MAX_SEATS, MAX_NAME };
  }

  const doc = root.document;
  const form = doc?.getElementById('seat-draw-form');
  if (!form) return;
  const i18n = root.PokerI18n;
  const t = (key, args) => (i18n ? i18n.t(key, args) : key);
  const $ = id => doc.getElementById(id);
  const num = value => (i18n ? i18n.number(String(value)) : String(value));
  // Names show in capitals (`display_name` in src/model.rs); the list keeps what was typed.
  const shown = name => String(name).toUpperCase();

  // dealerPlays: someone sits in the dealer's place; dealerName: '' draws them, else that player.
  // second: mark the player across from the dealer, who deals the second deck.
  const fresh = () => ({ seats: DEFAULT_SEATS, names: '', button: true, dealerPlays: false, dealerName: '', second: false, result: null });
  function load() {
    try {
      const saved = JSON.parse(root.localStorage.getItem(STORAGE_KEY));
      if (!saved || typeof saved !== 'object') return fresh();
      const seats = Number.isInteger(saved.seats) && saved.seats >= MIN_SEATS && saved.seats <= MAX_SEATS
        ? saved.seats : DEFAULT_SEATS;
      const names = typeof saved.names === 'string' ? saved.names.slice(0, 2000) : '';
      let result = null;
      const r = saved.result;
      const dealer = r?.dealer ?? null;
      if (r && Array.isArray(r.seats) && r.seats.length >= MIN_SEATS && r.seats.length <= MAX_SEATS
        && r.seats.every(s => s === null || (typeof s === 'string' && s.length <= MAX_NAME))
        && (dealer === null || (typeof dealer === 'string' && dealer.length <= MAX_NAME))
        && (r.button === null || (r.button === -1 ? dealer !== null : Number.isInteger(r.button) && typeof r.seats[r.button] === 'string'))
        && typeof r.names === 'string') {
        result = { seats: r.seats, dealer, button: r.button, names: r.names.slice(0, 2000) };
      }
      const dealerName = typeof saved.dealerName === 'string' ? saved.dealerName.slice(0, MAX_NAME) : '';
      return { seats, names, button: saved.button !== false, dealerPlays: saved.dealerPlays === true, dealerName, second: saved.second === true, result };
    } catch { return fresh(); }
  }
  let state = load();
  let confirmTimer = null;
  const save = () => { try { root.localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* Private mode may block storage. */ } };

  // The chosen dealer while they are still on the list; '' (drawn) otherwise.
  const chosenDealer = names => findName(names, state.dealerName) ?? '';
  // A result is current while the list, seat count and dealer are the ones it was drawn from;
  // the second-deck mark is only shown, so toggling it never makes a result stale.
  const signature = () => {
    const names = parseNames(state.names).names;
    const dealer = state.dealerPlays ? `dealer:${chosenDealer(names).toLowerCase() || '*'}` : '';
    return `${state.seats}\n${dealer}\n${names.join('\n').toLowerCase()}`;
  };

  function errorText(issue) {
    switch (issue.kind) {
      case 'duplicate': {
        const names = issue.names.map(shown);
        return t('seat-draw-error-duplicate', { names: i18n ? i18n.list(names) : names.join(', ') });
      }
      case 'long': return t('seat-draw-error-long', { max: num(MAX_NAME) });
      case 'many': return t('seat-draw-error-many', { players: num(issue.players), seats: num(issue.seats) });
      case 'few': return t('seat-draw-error-few');
      default: return '';
    }
  }

  const chip = (className, text, title) => {
    const element = doc.createElement('span');
    element.className = className;
    element.textContent = text;
    if (title) element.title = title;
    return element;
  };

  function seatNode(index, name, hasButton, total, second) {
    const seat = doc.createElement('li');
    seat.className = `seat-draw-seat${name === null ? ' is-open' : ''}${second ? ' is-second' : ''}`;
    // Slot 0 at the top is the dealer; seats 1..n run clockwise from the dealer's left.
    const angle = -Math.PI / 2 + ((index + 1) * 2 * Math.PI) / (total + 1);
    seat.style.left = `${50 + 50 * Math.cos(angle)}%`;
    seat.style.top = `${50 + 50 * Math.sin(angle)}%`;
    seat.style.setProperty('--seat-delay', `${index * 60}ms`);
    const number = doc.createElement('span');
    number.className = 'seat-draw-number';
    number.textContent = num(index + 1);
    const label = doc.createElement('b');
    label.textContent = name === null ? t('seat-draw-open') : shown(name);
    seat.append(number, label);
    if (second) seat.append(chip('seat-draw-second', t('seat-draw-second-mark')));
    if (hasButton) seat.append(chip('seat-draw-chip', 'D', t('seat-draw-button-mark')));
    return seat;
  }

  // The dealer's place at the top: a label, or a seat when the dealer plays.
  function dealerNode(result) {
    const dealer = doc.createElement('li');
    if (!result?.dealer && !(state.dealerPlays && !result)) {
      dealer.className = 'seat-draw-dealer';
      dealer.textContent = t('seat-draw-dealer');
      return dealer;
    }
    dealer.className = 'seat-draw-seat seat-draw-dealer-seat';
    const label = doc.createElement('b');
    label.textContent = result?.dealer ? shown(result.dealer) : t('seat-draw-open');
    dealer.append(chip('seat-draw-number', t('seat-draw-dealer')), label);
    if (result?.button === -1) dealer.append(chip('seat-draw-chip', 'D', t('seat-draw-button-mark')));
    return dealer;
  }

  const secondIndex = result => (state.second && result ? oppositeSeat(result.seats) : null);

  function lines(result) {
    const mark = index => (result.button === index ? ` (${t('seat-draw-button-mark')})` : '');
    const second = secondIndex(result);
    return [
      result.dealer === null ? null : `${t('seat-draw-dealer-seat')} ${shown(result.dealer)}${mark(-1)}`,
      ...result.seats.map((name, i) => (name === null ? null : `${t('seat-draw-seat', { seat: num(i + 1) })} ${shown(name)}${mark(i)}`)),
      second === null ? null : t('seat-draw-second-line', { name: shown(result.seats[second]), seat: t('seat-draw-seat', { seat: num(second + 1) }) }),
    ].filter(Boolean);
  }

  // Random, or one of the listed players; a chosen player who leaves the list falls back to random.
  function fillDealers(names) {
    const select = $('seat-draw-dealer-name');
    const options = [['', t('seat-draw-dealer-random')], ...names.map(name => [name, shown(name)])];
    select.replaceChildren(...options.map(([value, text]) => {
      const option = doc.createElement('option');
      option.value = value;
      option.textContent = text;
      return option;
    }));
    select.value = chosenDealer(names);
    select.disabled = !state.dealerPlays;
    $('seat-draw-dealer-field').hidden = !state.dealerPlays;
  }

  function render({ animate = false } = {}) {
    const parsed = parseNames(state.names);
    const issue = problem(parsed, state.seats, { dealer: state.dealerPlays });
    fillDealers(parsed.names);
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
    const second = secondIndex(result);
    table.replaceChildren(dealerNode(result), ...seats.map((name, i) => seatNode(i, name, result?.button === i, seats.length, second === i)));
    table.classList.toggle('is-empty', !result);

    const list = $('seat-draw-list');
    const shown = result ? lines(result) : [];
    list.replaceChildren(...shown.map((text, index) => {
      const item = doc.createElement('li');
      item.textContent = text;
      // The second-deck line closes the list and spans the whole row.
      if (second !== null && index === shown.length - 1) item.className = 'seat-draw-list-note';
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
    $('seat-draw-dealer-plays').checked = state.dealerPlays;
    $('seat-draw-second').checked = state.second;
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
    else if (target.id === 'seat-draw-dealer-plays') state.dealerPlays = target.checked;
    else if (target.id === 'seat-draw-dealer-name') state.dealerName = target.value;
    else if (target.id === 'seat-draw-second') state.second = target.checked;
    render();
  });
  form.addEventListener('change', event => {
    if (event.target.id === 'seat-draw-seats') { state.seats = Number(event.target.value); render(); }
    else if (event.target.id === 'seat-draw-dealer-name') { state.dealerName = event.target.value; render(); }
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const parsed = parseNames(state.names);
    if (problem(parsed, state.seats, { dealer: state.dealerPlays })) return;
    const dealer = state.dealerPlays ? chosenDealer(parsed.names) || true : false;
    const drawn = drawSeats(parsed.names, state.seats, cryptoNext, { button: state.button, dealer });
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
      state = { ...fresh(), seats: state.seats, button: state.button, dealerPlays: state.dealerPlays, second: state.second };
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
