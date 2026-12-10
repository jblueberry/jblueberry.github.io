// Pot-limit bet sizing: call first, then raise by the pot as it stands after the call.
// Amounts are exact hundredths (BigInt), so sums never pick up floating-point noise.

((root) => {
  'use strict';

  const SCALE = 100n;
  const STORAGE_KEY = 'poker-stats-pot-limit';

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

  const max = values => values.reduce((a, b) => (b > a ? b : a), 0n);
  const min = (a, b) => (a < b ? a : b);

  /**
   * pot: chips already in the middle from earlier streets, antes and dead money.
   * bets: every other player's total in front of them on this street.
   * mine: what you already have in front of you on this street.
   * stack: chips behind you, or null for no cap.
   */
  function potLimit({ pot = 0n, bigBlind = 0n, bets = [], mine = 0n, stack = null }) {
    const others = bets.reduce((a, b) => a + b, 0n);
    const total = others + mine;
    const highest = max([mine, ...bets]);
    const open = highest === 0n;
    const owed = highest - mine;
    let potAfterCall, maxTo, minTo;
    if (open) {
      potAfterCall = pot;
      maxTo = pot;
      minTo = bigBlind > 0n ? min(bigBlind, maxTo) : maxTo;
    } else {
      potAfterCall = pot + total + owed;
      maxTo = highest + potAfterCall;
      const levels = [...new Set([mine, ...bets].filter(v => v > 0n))].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
      let step = highest - (levels[1] ?? 0n);
      if (step < bigBlind) step = bigBlind;
      minTo = min(highest + step, maxTo);
    }
    const allIn = stack === null ? null : mine + stack;
    let limit = 'pot';
    let amount = maxTo;
    if (allIn !== null && allIn < maxTo) {
      amount = allIn;
      limit = !open && allIn <= highest ? 'call' : allIn < minTo ? 'short' : 'stack';
    }
    const call = stack !== null && owed > stack ? stack : owed;
    const raise = amount - mine - call;
    // One bet and nothing of yours in front: the familiar "three times the bet plus the pot behind it".
    const single = !open && mine === 0n && bets.filter(v => v > 0n).length === 1;
    return {
      open, highest, others, total, call, potAfterCall, maxTo, amount, limit, single,
      minTo: allIn !== null && allIn < minTo ? allIn : minTo,
      put: amount - mine,
      raise: raise > 0n ? raise : 0n,
      finalPot: pot + others + amount,
      before: pot + others - highest,
    };
  }

  const PRESETS = [
    { id: 'open', bb: '2', bets: [['sb', '1'], ['bb', '2']] },
    { id: 'limpers', bb: '2', bets: [['sb', '1'], ['bb', '2'], ['limper', '2'], ['limper', '2']] },
    { id: 'small-blind', bb: '2', mine: '1', bets: [['bb', '2'], ['opener', '7']] },
    { id: 'straddle', bb: '2', bets: [['sb', '1'], ['bb', '2'], ['straddle', '4']] },
    { id: 'first', pot: '20', bb: '2', bets: [] },
    { id: 'facing', pot: '20', bb: '2', bets: [['villain', '10']] },
    { id: 'called', pot: '20', bb: '2', bets: [['bettor', '10'], ['caller', '10']] },
    { id: 'raised', pot: '20', bb: '2', mine: '10', bets: [['villain', '40']] },
  ];

  if (typeof module !== 'undefined' && module.exports) module.exports = { parseChips, chipsText, potLimit, PRESETS };

  const doc = root.document;
  const form = doc?.getElementById('pot-limit-form');
  if (!form) return;
  const i18n = root.PokerI18n;
  const t = (key, args) => (i18n ? i18n.t(key, args) : key);
  const show = value => (i18n ? i18n.number(chipsText(value)) : chipsText(value));
  const $ = id => doc.getElementById(id);
  const FIELDS = ['pot', 'bb', 'mine', 'stack'];

  let state;
  try { state = JSON.parse(root.localStorage.getItem(STORAGE_KEY)); } catch { state = null; }
  const valid = state && typeof state === 'object' && Array.isArray(state.bets)
    && state.bets.every(row => Array.isArray(row) && row.length === 2 && row.every(cell => typeof cell === 'string'));
  if (!valid) state = { pot: '20', bb: '2', mine: '', stack: '', bets: [[t('pot-limit-name-villain'), '10']] };
  for (const field of FIELDS) if (typeof state[field] !== 'string') state[field] = '';
  const save = () => { try { root.localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* Private mode may block storage. */ } };

  function button(className, text) {
    const element = doc.createElement('button');
    element.type = 'button';
    element.className = className;
    element.textContent = text;
    return element;
  }

  function renderRows() {
    const rows = $('pot-limit-rows');
    rows.replaceChildren();
    if (!state.bets.length) {
      const empty = doc.createElement('p');
      empty.className = 'pot-limit-hint';
      empty.textContent = t('pot-limit-no-bets');
      rows.append(empty);
      return;
    }
    state.bets.forEach(([name, amount], index) => {
      const row = doc.createElement('div');
      row.className = 'pot-limit-row';
      const label = doc.createElement('input');
      label.value = name;
      label.dataset.row = index;
      label.dataset.cell = 0;
      label.setAttribute('aria-label', t('pot-limit-player-name', { index: index + 1 }));
      const bet = doc.createElement('input');
      bet.value = amount;
      bet.inputMode = 'decimal';
      bet.dataset.row = index;
      bet.dataset.cell = 1;
      bet.setAttribute('aria-label', t('pot-limit-player-bet', { index: index + 1 }));
      const remove = button('theme-toggle pot-limit-remove', '×');
      remove.dataset.remove = index;
      remove.setAttribute('aria-label', t('pot-limit-remove', { index: index + 1 }));
      row.append(label, bet, remove);
      rows.append(row);
    });
  }

  function read(input, text) {
    const value = parseChips(text);
    input?.setAttribute('aria-invalid', value === null ? 'true' : 'false');
    return value ?? 0n;
  }

  function calculate() {
    const pot = read($('pot-limit-pot'), state.pot);
    const bigBlind = read($('pot-limit-bb'), state.bb);
    const mine = read($('pot-limit-mine'), state.mine);
    const stack = state.stack.trim() === '' ? null : read($('pot-limit-stack'), state.stack);
    if (state.stack.trim() === '') $('pot-limit-stack').setAttribute('aria-invalid', 'false');
    const inputs = [...$('pot-limit-rows').querySelectorAll('input[data-cell="1"]')];
    const bets = state.bets.map(([, amount], index) => read(inputs[index], amount));
    const invalid = form.querySelector('[aria-invalid="true"]') !== null;
    const r = potLimit({ pot, bigBlind, bets, mine, stack });
    const empty = r.open && pot === 0n;

    $('pot-limit-kind').textContent = t(r.open ? 'pot-limit-max-bet' : 'pot-limit-max-raise');
    $('pot-limit-min-label').textContent = t(r.open ? 'pot-limit-min-bet' : 'pot-limit-min-raise');
    $('pot-limit-max').textContent = show(r.amount);
    $('pot-limit-min').textContent = show(r.minTo);
    $('pot-limit-call').textContent = show(r.call);
    $('pot-limit-after').textContent = show(r.finalPot);
    $('pot-limit-put').textContent = mine > 0n
      ? t('pot-limit-put-more', { mine: show(mine), amount: show(r.put) })
      : t('pot-limit-put', { amount: show(r.put) });

    const parts = [
      ['pot', pot], ['others', r.others], ['mine', mine], ['call', r.call], [r.open ? 'bet' : 'raise', r.raise],
    ];
    const sum = parts.reduce((a, [, v]) => a + v, 0n);
    const bar = $('pot-limit-bar');
    bar.replaceChildren(...parts.map(([kind, value]) => {
      const piece = doc.createElement('i');
      piece.className = `pot-limit-${kind}`;
      piece.style.width = sum > 0n ? `${Number((value * 10000n) / sum) / 100}%` : '0%';
      return piece;
    }));
    $('pot-limit-legend').replaceChildren(...parts.filter(([, v]) => v > 0n).map(([kind, value]) => {
      const item = doc.createElement('li');
      const swatch = doc.createElement('span');
      swatch.className = `pot-limit-swatch pot-limit-${kind}`;
      const amount = doc.createElement('b');
      amount.textContent = show(value);
      item.append(swatch, `${t(`pot-limit-legend-${kind}`)} `, amount);
      return item;
    }));

    const steps = r.open
      ? [t('pot-limit-step-open', { pot: show(pot) }), t('pot-limit-step-open-max', { pot: show(r.maxTo) })]
      : [
        t('pot-limit-step-pot', { before: show(pot), bets: show(r.total), total: show(pot + r.total) }),
        r.highest > mine
          ? t('pot-limit-step-call', { call: show(r.highest - mine), pot: show(r.potAfterCall) })
          : t('pot-limit-step-matched', { pot: show(r.potAfterCall) }),
        t('pot-limit-step-raise', { highest: show(r.highest), pot: show(r.potAfterCall), max: show(r.maxTo) }),
      ];
    if (r.single) steps.push(t('pot-limit-step-rule', { bet: show(r.highest), before: show(r.before), max: show(r.maxTo) }));
    $('pot-limit-steps').replaceChildren(...steps.map(text => {
      const item = doc.createElement('li');
      item.textContent = text;
      return item;
    }));

    $('pot-limit-warn').textContent = invalid ? t('pot-limit-invalid')
      : empty ? t('pot-limit-empty')
        : r.limit === 'pot' ? '' : t(`pot-limit-limit-${r.limit}`, { amount: show(r.amount) });
    save();
  }

  function fill() {
    for (const field of FIELDS) $(`pot-limit-${field}`).value = state[field];
    renderRows();
    calculate();
  }

  const presets = $('pot-limit-presets');
  for (const preset of PRESETS) {
    const choice = button('pot-limit-preset', '');
    choice.dataset.preset = preset.id;
    const title = doc.createElement('span');
    title.setAttribute('data-l10n-id', `pot-limit-preset-${preset.id}`);
    title.textContent = t(`pot-limit-preset-${preset.id}`);
    const detail = doc.createElement('small');
    detail.setAttribute('data-l10n-id', `pot-limit-preset-${preset.id}-detail`);
    detail.textContent = t(`pot-limit-preset-${preset.id}-detail`);
    choice.append(title, detail);
    presets.append(choice);
  }

  form.addEventListener('input', event => {
    const target = event.target;
    if (target.dataset.row !== undefined) state.bets[Number(target.dataset.row)][Number(target.dataset.cell)] = target.value;
    else {
      const field = target.id.replace('pot-limit-', '');
      if (FIELDS.includes(field)) state[field] = target.value;
    }
    calculate();
  });
  form.addEventListener('submit', event => event.preventDefault());
  doc.addEventListener('click', event => {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.dataset.remove !== undefined) {
      state.bets.splice(Number(target.dataset.remove), 1);
      renderRows();
      calculate();
    } else if (target.dataset.preset) {
      const preset = PRESETS.find(item => item.id === target.dataset.preset);
      state = {
        pot: preset.pot || '', bb: preset.bb, mine: preset.mine || '', stack: '',
        bets: preset.bets.map(([name, amount]) => [t(`pot-limit-name-${name}`), amount]),
      };
      fill();
    } else if (target.id === 'pot-limit-add') {
      state.bets.push([t('pot-limit-player', { index: state.bets.length + 1 }), '']);
      renderRows();
      calculate();
      const inputs = $('pot-limit-rows').querySelectorAll('input[data-cell="1"]');
      inputs[inputs.length - 1]?.focus();
    } else if (target.id === 'pot-limit-reset') {
      state = { pot: '', bb: state.bb, mine: '', stack: '', bets: [] };
      fill();
    } else if (target.id === 'pot-limit-copy') {
      const text = `${$('pot-limit-kind').textContent} ${$('pot-limit-max').textContent} (${$('pot-limit-put').textContent}) · ${$('pot-limit-min-label').textContent} ${$('pot-limit-min').textContent}`;
      const done = key => {
        target.textContent = t(key);
        root.setTimeout(() => { target.textContent = t('pot-limit-copy'); }, 1500);
      };
      Promise.resolve()
        .then(() => root.navigator.clipboard.writeText(text))
        .then(() => done('pot-limit-copied'), () => done('pot-limit-copy-failed'));
    }
  });
  // The rules read open on a desktop; on a phone they fold away under one line.
  const notes = $('pot-limit-notes');
  const narrow = '(max-width: 760px), (max-width: 1050px) and (hover: none) and (pointer: coarse)';
  if (notes && !root.matchMedia?.(narrow).matches) notes.open = true;
  i18n?.subscribe(() => { renderRows(); calculate(); });
  fill();
})(typeof window !== 'undefined' ? window : globalThis);
