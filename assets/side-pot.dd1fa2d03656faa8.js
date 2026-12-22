// Side pots for multi-way all-ins, on one board or run several times.
// Amounts are exact hundredths (BigInt), so every pot adds back to what was put in.

((root) => {
  'use strict';

  const SCALE = 100n;
  const STORAGE_KEY = 'poker-stats-side-pot';
  const MAX_BOARDS = 9;

  /** '' → 0n; a non-negative number with at most two decimals → hundredths; otherwise null. */
  function parseChips(text) {
    const value = String(text ?? '').trim().replace(/[,\s]/g, '');
    if (value === '') return 0n;
    const match = /^(\d+)(?:\.(\d{0,2}))?$/.exec(value);
    if (!match) return null;
    return BigInt(match[1]) * SCALE + BigInt((match[2] || '').padEnd(2, '0'));
  }

  /** Hundredths → plain decimal text without trailing zeros, e.g. 1250n → '12.5'. */
  function chipsText(value) {
    const sign = value < 0n ? '-' : '';
    const amount = value < 0n ? -value : value;
    const fraction = amount % SCALE;
    if (fraction === 0n) return `${sign}${amount / SCALE}`;
    return `${sign}${amount / SCALE}.${String(fraction).padStart(2, '0').replace(/0$/, '')}`;
  }

  const lesser = (a, b) => (a < b ? a : b);

  /**
   * Splits `amount` among `winners` (player indexes in seat order) in whole
   * units of `unit`; the chips that do not divide go out one unit at a time
   * in seat order, and a piece smaller than a unit goes to the next in line.
   */
  function divide(amount, winners, unit) {
    const count = BigInt(winners.length);
    const each = (amount / (count * unit)) * unit;
    const shares = winners.map(() => each);
    let left = amount - each * count;
    for (let i = 0; left > 0n; i = (i + 1) % winners.length) {
      const piece = lesser(unit, left);
      shares[i] += piece;
      left -= piece;
    }
    return winners.map((player, i) => ({ player, amount: shares[i] }));
  }

  /**
   * players: [{ put, folded, ranks: [rank on board 1, board 2, …] }] in seat
   * order from the first seat left of the button. put is the player's total for
   * the hand (blinds and antes included); a rank is 1 for the best hand on that
   * board, equal ranks tie, and null means not entered yet.
   * boards: how many times the board is run, 1 or more. unit: the smallest
   * chip, in hundredths, for odd chips.
   * carried: a pot already in the middle from earlier streets; then put is only
   * this street's chips. Everyone still in paid into it, so it joins the main pot.
   */
  function sidePots({ players, boards = 1, unit = SCALE, carried = 0n }) {
    const live = players.map((p, i) => i).filter(i => !players[i].folded);
    const total = players.reduce((sum, p) => sum + p.put, carried);
    if (!live.length) return { error: 'nobody', total, pots: [], players: [] };
    const levels = [...new Set(live.map(i => players[i].put).filter(v => v > 0n))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const layers = carried > 0n ? [{ amount: carried, from: [], eligible: live, carried: true }] : [];
    let previous = 0n;
    for (const level of levels) {
      let amount = 0n;
      const from = [];
      players.forEach((p, i) => {
        const part = lesser(p.put, level) - lesser(p.put, previous);
        if (part > 0n) { amount += part; from.push(i); }
      });
      layers.push({ amount, from, eligible: live.filter(i => players[i].put >= level), carried: false });
      previous = level;
    }
    // A layer with the same contenders as the one below is the same pot.
    const pots = [];
    for (const layer of layers) {
      const last = pots[pots.length - 1];
      if (last && last.eligible.join() === layer.eligible.join()) {
        last.amount += layer.amount;
        last.from = [...new Set([...last.from, ...layer.from])].sort((a, b) => a - b);
        last.carried ||= layer.carried;
      } else {
        pots.push({ ...layer });
      }
    }
    // Folded chips above the highest live total are dead money in the last pot;
    // with no live chips at all, everything is one pot for whoever is left.
    const above = players.reduce((sum, p) => sum + (p.put > previous ? p.put - previous : 0n), 0n);
    if (above > 0n || !pots.length) {
      if (!pots.length) pots.push({ amount: 0n, from: [], eligible: live, carried: false });
      const last = pots[pots.length - 1];
      last.amount += above;
      players.forEach((p, i) => { if (p.put > previous && !last.from.includes(i)) last.from.push(i); });
    }

    const won = players.map(() => 0n);
    const missing = new Set();
    let contested = 0;
    const result = pots.map(pot => {
      const alone = pot.eligible.length === 1;
      // A layer only its owner paid into was never called: it goes back.
      const uncalled = !pot.carried && pot.from.every(i => i === pot.eligible[0]);
      const kind = alone ? (uncalled ? 'return' : 'uncontested') : (contested++ === 0 ? 'main' : 'side');
      if (alone) {
        won[pot.eligible[0]] += pot.amount;
        return { ...pot, kind, boards: [{ board: 0, amount: pot.amount, winners: pot.eligible, shares: [{ player: pot.eligible[0], amount: pot.amount }] }] };
      }
      // Several boards share the pot equally; odd chips go one unit at a time
      // from the first board on (with two boards: the odd chip to board 1).
      const parts = divide(pot.amount, Array.from({ length: boards }, (_, board) => board), unit).map(part => part.amount);
      return {
        ...pot,
        kind,
        boards: parts.map((amount, board) => {
          const ranked = pot.eligible.filter(i => Number.isInteger(players[i].ranks?.[board]));
          pot.eligible.filter(i => !ranked.includes(i)).forEach(i => missing.add(`${i}:${board}`));
          if (ranked.length < pot.eligible.length) return { board, amount, winners: [], shares: [] };
          const best = Math.min(...ranked.map(i => players[i].ranks[board]));
          const winners = ranked.filter(i => players[i].ranks[board] === best);
          const shares = divide(amount, winners, unit);
          for (const share of shares) won[share.player] += share.amount;
          return { board, amount, winners, shares };
        }),
      };
    });

    const complete = missing.size === 0;
    return {
      total,
      carried,
      pots: result,
      complete,
      missing: [...missing].map(key => key.split(':').map(Number)),
      players: players.map((p, i) => ({ put: p.put, won: complete ? won[i] : null, net: complete ? won[i] - p.put : null })),
    };
  }

  // Seat order runs from the first seat left of the button.
  const PRESETS = [
    { id: 'three-way', boards: 1, players: [['A', '100', false, 2], ['B', '250', false, 1], ['C', '400', false, 3]] },
    { id: 'dead-money', boards: 1, players: [['A', '50', false, 1], ['B', '200', false, 2], ['C', '200', false, 3], ['D', '30', true]] },
    { id: 'chop', boards: 1, players: [['A', '75', false, 1], ['B', '150', false, 1], ['C', '150', false, 2]] },
    { id: 'double', boards: 2, players: [['A', '200', false, 1, 2], ['B', '200', false, 2, 1]] },
    { id: 'carried', boards: 1, pot: '120', players: [['A', '60', false, 1], ['B', '150', false, 2], ['C', '150', false, 3]] },
    { id: 'double-side', boards: 2, players: [['A', '100', false, 1, 3], ['B', '300', false, 2, 1], ['C', '300', false, 3, 2]] },

    { id: 'three-boards', boards: 3, players: [['A', '200', false, 1, 2, 2], ['B', '200', false, 2, 1, 1], ['C', '100', false, 3, 3, 1]] },
  ];

  if (typeof module !== 'undefined' && module.exports) module.exports = { parseChips, chipsText, divide, sidePots, PRESETS, MAX_BOARDS };
  if (!root.document) return;

  const doc = root.document;
  const $ = id => doc.getElementById(id);
  const i18n = root.PokerI18n;
  const t = (key, args) => (i18n ? i18n.t(key, args) : key);
  const show = value => (i18n ? i18n.number(chipsText(value)) : chipsText(value));
  const form = $('side-pot-form');
  if (!form) return;

  const blank = () => ({ name: '', put: '', folded: false, ranks: [] });
  function fresh() {
    return { boards: 1, unit: '1', pot: '', players: [0, 1, 2].map(blank) };
  }
  function load() {
    try {
      const saved = JSON.parse(root.localStorage.getItem(STORAGE_KEY));
      const text = value => (typeof value === 'string' ? value : '');
      if (!saved || !Array.isArray(saved.players)) return fresh();
      return {
        boards: Number.isInteger(saved.boards) && saved.boards >= 1 && saved.boards <= MAX_BOARDS ? saved.boards : 1,
        unit: text(saved.unit) || '1',
        pot: text(saved.pot),
        players: saved.players.filter(p => p && typeof p === 'object').slice(0, 10).map(p => ({
          name: text(p.name), put: text(p.put), folded: p.folded === true,
          ranks: Array.isArray(p.ranks) ? p.ranks.slice(0, MAX_BOARDS).map(text) : [],
        })),
      };
    } catch { return fresh(); }
  }
  let state = load();
  const save = () => { try { root.localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* Private mode may block storage. */ } };

  const rows = $('side-pot-rows');
  // Typed names show in capitals in the results (`display_name` in src/model.rs); inputs keep what was typed.
  const nameOf = i => state.players[i].name.trim().toUpperCase() || t('side-pot-player', { index: i + 1 });

  function field(className, labelKey, control) {
    const wrap = doc.createElement('label');
    wrap.className = `record-field ${className}`;
    const label = doc.createElement('span');
    label.className = 'label';
    label.textContent = t(labelKey);
    wrap.append(label, control);
    return wrap;
  }

  function renderRows() {
    rows.replaceChildren();
    form.classList.toggle('side-pot-many', state.boards >= 3);
    $('side-pot-boards').value = String(state.boards);
    $('side-pot-unit').value = state.unit;
    $('side-pot-pot').value = state.pot;
    const street = state.pot.trim() !== '';
    state.players.forEach((player, index) => {
      const row = doc.createElement('div');
      row.className = 'side-pot-row panel';
      row.classList.toggle('side-pot-folded', player.folded);

      const name = doc.createElement('input');
      name.value = player.name;
      // Unnamed seats show and print as "Player n" in the current language.
      name.placeholder = t('side-pot-player', { index: index + 1 });
      name.autocomplete = 'off';
      name.maxLength = 24;
      name.dataset.row = index;
      name.dataset.key = 'name';

      const put = doc.createElement('input');
      put.value = player.put;
      put.inputMode = 'decimal';
      put.autocomplete = 'off';
      put.dataset.row = index;
      put.dataset.key = 'put';

      const fold = doc.createElement('label');
      fold.className = 'record-check side-pot-fold';
      const box = doc.createElement('input');
      box.type = 'checkbox';
      box.checked = player.folded;
      box.dataset.row = index;
      box.dataset.key = 'folded';
      const foldText = doc.createElement('span');
      foldText.textContent = t('side-pot-folded');
      fold.append(box, foldText);

      const ranks = doc.createElement('div');
      ranks.className = 'side-pot-ranks';
      ranks.append(...Array.from({ length: state.boards }, (_, board) => {
        const select = doc.createElement('select');
        select.dataset.row = index;
        select.dataset.key = 'rank';
        select.dataset.board = board;
        select.disabled = player.folded;
        const none = doc.createElement('option');
        none.value = '';
        none.textContent = '—';
        select.append(none);
        for (let rank = 1; rank <= state.players.length; rank += 1) {
          const option = doc.createElement('option');
          option.value = String(rank);
          option.textContent = String(rank);
          select.append(option);
        }
        select.value = player.folded ? '' : player.ranks[board] ?? '';
        const label = field('side-pot-rank', 'side-pot-rank', select);
        if (state.boards > 1) label.firstChild.textContent = t('side-pot-rank-board', { board: board + 1 });
        return label;
      }));

      const remove = doc.createElement('button');
      remove.type = 'button';
      remove.className = 'theme-toggle side-pot-remove';
      remove.textContent = '×';
      remove.dataset.remove = index;
      remove.disabled = state.players.length <= 2;
      remove.setAttribute('aria-label', t('side-pot-remove', { name: nameOf(index) }));

      row.append(field('side-pot-name', 'side-pot-name', name), field('side-pot-put', street ? 'side-pot-put-street' : 'side-pot-put', put), ranks, fold, remove);
      rows.append(row);
    });
    $('side-pot-add').disabled = state.players.length >= 10;
  }

  function item(tag, className, text) {
    const element = doc.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  let copyText = '';
  function calculate() {
    let invalid = false;
    const players = state.players.map((player, index) => {
      const put = parseChips(player.put);
      const input = rows.querySelector(`input[data-row="${index}"][data-key="put"]`);
      input?.setAttribute('aria-invalid', put === null ? 'true' : 'false');
      if (put === null) invalid = true;
      return {
        put: put ?? 0n,
        folded: player.folded,
        ranks: Array.from({ length: state.boards }, (_, board) => (player.ranks[board] ? Number(player.ranks[board]) : null)),
      };
    });
    const carried = parseChips(state.pot);
    $('side-pot-pot').setAttribute('aria-invalid', carried === null ? 'true' : 'false');
    if (carried === null) invalid = true;
    const unit = parseChips(state.unit);
    const unitOk = unit !== null && unit > 0n;
    $('side-pot-unit').setAttribute('aria-invalid', unitOk ? 'false' : 'true');
    invalid ||= !unitOk;

    const potsEl = $('side-pot-pots');
    const table = $('side-pot-summary');
    const warn = $('side-pot-warn');
    potsEl.replaceChildren();
    table.replaceChildren();
    copyText = '';
    const r = sidePots({ players, boards: state.boards, unit: unitOk ? unit : SCALE, carried: carried ?? 0n });
    $('side-pot-total').textContent = show(r.total);
    if (invalid || r.error || r.total === 0n) {
      warn.textContent = t(invalid ? 'side-pot-invalid' : r.error ? 'side-pot-nobody' : 'side-pot-empty');
      $('side-pot-copy').disabled = true;
      save();
      return;
    }

    const lines = [];
    let sideNumber = 0;
    for (const pot of r.pots) {
      const card = item('div', `side-pot-pot side-pot-${pot.kind}`);
      const title = pot.kind === 'side' ? t('side-pot-kind-side', { index: ++sideNumber }) : t(`side-pot-kind-${pot.kind}`);
      const head = item('div', 'side-pot-pot-head');
      head.append(item('span', '', title), item('b', '', show(pot.amount)));
      const who = item('p', 'side-pot-eligible', pot.kind === 'return' || pot.kind === 'uncontested'
        ? t(`side-pot-${pot.kind}-to`, { name: nameOf(pot.eligible[0]) })
        : t('side-pot-eligible', { names: pot.eligible.map(nameOf).join(' · ') }));
      card.append(head, who);
      const outcome = [];
      if (pot.kind !== 'return' && pot.kind !== 'uncontested') {
        for (const board of pot.boards) {
          const line = item('p', 'side-pot-board');
          const text = board.winners.length
            ? board.shares.map(share => t('side-pot-share', { name: nameOf(share.player), amount: show(share.amount) })).join(t('side-pot-sep'))
            : t('side-pot-need-ranks');
          line.textContent = state.boards > 1
            ? t('side-pot-board-result', { board: board.board + 1, amount: show(board.amount), result: text })
            : text;
          if (!board.winners.length) line.classList.add('side-pot-pending');
          card.append(line);
          outcome.push(line.textContent);
        }
      }
      lines.push(t('side-pot-copy-pot', { title, amount: show(pot.amount), result: outcome.length ? outcome.join(t('side-pot-sep-boards')) : who.textContent }));
      potsEl.append(card);
    }

    if (r.complete) {
      const headRow = item('tr');
      for (const key of ['side-pot-name', 'side-pot-col-put', 'side-pot-col-won', r.carried > 0n ? 'side-pot-col-net-street' : 'side-pot-col-net']) headRow.append(item('th', '', t(key)));
      const thead = item('thead');
      thead.append(headRow);
      const tbody = item('tbody');
      r.players.forEach((p, i) => {
        const tr = item('tr');
        const net = item('td', p.net > 0n ? 'positive' : p.net < 0n ? 'negative' : '', `${p.net > 0n ? '+' : ''}${show(p.net)}`);
        tr.append(item('td', '', nameOf(i)), item('td', '', show(p.put)), item('td', '', show(p.won)), net);
        tbody.append(tr);
        lines.push(t('side-pot-copy-line', { name: nameOf(i), won: show(p.won), net: `${p.net > 0n ? '+' : ''}${show(p.net)}` }));
      });
      table.append(thead, tbody);
      warn.textContent = '';
    } else {
      const names = [...new Set(r.missing.map(([player]) => nameOf(player)))].join(' · ');
      warn.textContent = t('side-pot-missing', { names });
    }
    copyText = lines.join('\n');
    $('side-pot-copy').disabled = !r.complete;
    save();
  }

  const presets = $('side-pot-presets');
  for (const preset of PRESETS) {
    const choice = item('button', 'theme-toggle pot-limit-preset');
    choice.type = 'button';
    choice.dataset.preset = preset.id;
    const title = item('span', '', t(`side-pot-preset-${preset.id}`));
    title.setAttribute('data-l10n-id', `side-pot-preset-${preset.id}`);
    const detail = item('small', '', t(`side-pot-preset-${preset.id}-detail`));
    detail.setAttribute('data-l10n-id', `side-pot-preset-${preset.id}-detail`);
    choice.append(title, detail);
    presets.append(choice);
  }

  form.addEventListener('input', event => {
    const target = event.target;
    if (target.id === 'side-pot-unit') {
      state.unit = target.value;
    } else if (target.id === 'side-pot-pot') {
      // Only the put-in labels change between "whole hand" and "this street".
      const street = state.pot.trim() !== '';
      state.pot = target.value;
      if (street !== (state.pot.trim() !== '')) {
        for (const label of rows.querySelectorAll('.side-pot-put .label')) {
          label.textContent = t(street ? 'side-pot-put' : 'side-pot-put-street');
        }
      }
    } else if (target.id === 'side-pot-boards') {
      state.boards = Number(target.value);
      renderRows();
    } else if (target.dataset.row !== undefined) {
      const player = state.players[Number(target.dataset.row)];
      const key = target.dataset.key;
      if (key === 'folded') {
        player.folded = target.checked;
        renderRows();
      } else if (key === 'rank') {
        player.ranks[Number(target.dataset.board)] = target.value;
      } else {
        player[key] = target.value;
      }
    }
    calculate();
  });
  form.addEventListener('submit', event => event.preventDefault());

  let resetTimer;
  doc.addEventListener('click', event => {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.dataset.remove !== undefined) {
      state.players.splice(Number(target.dataset.remove), 1);
    } else if (target.dataset.preset) {
      const preset = PRESETS.find(entry => entry.id === target.dataset.preset);
      state = {
        boards: preset.boards,
        unit: '1',
        pot: preset.pot || '',
        players: preset.players.map(([name, put, folded, ...ranks]) => ({
          name, put, folded, ranks: ranks.map(String),
        })),
      };
    } else if (target.id === 'side-pot-add') {
      state.players.push(blank());
    } else if (target.id === 'side-pot-reset') {
      // A second click within three seconds clears the table.
      if (target.dataset.armed !== 'true') {
        target.dataset.armed = 'true';
        target.textContent = t('side-pot-reset-confirm');
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => { delete target.dataset.armed; target.textContent = t('side-pot-reset'); }, 3000);
        return;
      }
      clearTimeout(resetTimer);
      delete target.dataset.armed;
      target.textContent = t('side-pot-reset');
      state = fresh();
    } else if (target.id === 'side-pot-copy') {
      if (!copyText) return;
      const done = key => {
        target.textContent = t(key);
        root.setTimeout(() => { target.textContent = t('side-pot-copy'); }, 1500);
      };
      Promise.resolve()
        .then(() => root.navigator.clipboard.writeText(copyText))
        .then(() => done('side-pot-copied'), () => done('side-pot-copy-failed'));
      return;
    } else {
      return;
    }
    renderRows();
    calculate();
  });

  const notes = $('side-pot-notes');
  const narrow = '(max-width: 760px), (max-width: 1050px) and (hover: none) and (pointer: coarse)';
  if (notes && !root.matchMedia?.(narrow).matches) notes.open = true;
  i18n?.subscribe(() => { renderRows(); calculate(); });
  renderRows();
  calculate();
})(typeof window !== 'undefined' ? window : globalThis);
