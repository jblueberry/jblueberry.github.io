// Client-side session JSON builder. No HTTP writes — builds JSON to copy
// matching data/README.md schema exactly.

((root) => {
  'use strict';

  // Exact minimum transfers are found by splitting players into the most zero-sum
  // groups (each group of k players then needs k - 1 transfers). The subset search
  // is exponential, so larger tables fall back to one group (at most n - 1).
  // Inside a group every loser pays exactly once; winners then settle the
  // differences among themselves, which keeps each group at k - 1 transfers.
  const EXACT_LIMIT = 16;
  const byPlayer = (a, b) => (a.player < b.player ? -1 : a.player > b.player ? 1 : 0);
  const abs = value => (value < 0n ? -value : value);

  function zeroSumGroups(items) {
    const full = (1 << items.length) - 1;
    const sums = new Array(full + 1);
    const best = new Int32Array(full + 1);
    sums[0] = 0n;
    for (let mask = 1; mask <= full; mask += 1) {
      const low = mask & -mask;
      sums[mask] = sums[mask ^ low] + items[31 - Math.clz32(low)].amount;
      let most = 0;
      for (let rest = mask; rest; rest &= rest - 1) most = Math.max(most, best[mask ^ (rest & -rest)]);
      best[mask] = most + (sums[mask] === 0n ? 1 : 0);
    }
    // Remove one player at a time along an optimal chain; whenever the players
    // still remaining sum to zero, the players removed since the last cut form a group.
    const groups = [];
    let current = [];
    for (let mask = full; mask;) {
      const here = best[mask] - (sums[mask] === 0n ? 1 : 0);
      let bit = mask & -mask;
      for (let rest = mask; rest; rest &= rest - 1) {
        if (best[mask ^ (rest & -rest)] === here) { bit = rest & -rest; break; }
      }
      current.push(items[31 - Math.clz32(bit)]);
      mask ^= bit;
      if (sums[mask] === 0n) { groups.push(current); current = []; }
    }
    return groups;
  }

  function greedyTransfers(group) {
    const order = (a, b) => (abs(b.amount) > abs(a.amount) ? 1 : abs(b.amount) < abs(a.amount) ? -1 : byPlayer(a, b));
    const creditors = group.filter(item => item.amount > 0n).map(item => ({ ...item }));
    const debtors = group.filter(item => item.amount < 0n).map(item => ({ ...item }));
    const transfers = [];
    while (creditors.length && debtors.length) {
      creditors.sort(order);
      debtors.sort(order);
      const [creditor] = creditors, [debtor] = debtors;
      const amount = creditor.amount < -debtor.amount ? creditor.amount : -debtor.amount;
      transfers.push({ from: debtor.player, to: creditor.player, amount });
      creditor.amount -= amount;
      debtor.amount += amount;
      if (creditor.amount === 0n) creditors.shift();
      if (debtor.amount === 0n) debtors.shift();
    }
    return transfers;
  }

  // Losers (largest first) each pay their whole debt to the winner still owed the most.
  // A winner who received more than they won forwards the surplus to other winners.
  function loserOnceTransfers(group) {
    const order = (a, b) => (abs(b.amount) > abs(a.amount) ? 1 : abs(b.amount) < abs(a.amount) ? -1 : byPlayer(a, b));
    const winners = group.filter(item => item.amount > 0n).map(item => ({ ...item })).sort(byPlayer);
    const losers = group.filter(item => item.amount < 0n).sort(order);
    const payments = losers.map(loser => {
      const winner = winners.reduce((most, item) => (item.amount > most.amount ? item : most));
      winner.amount += loser.amount;
      return { from: loser.player, to: winner.player, amount: -loser.amount };
    });
    return { payments, forwards: greedyTransfers(winners.filter(item => item.amount !== 0n)) };
  }

  /** Settle one session: `net` is the recorded sum; `transfers` is null unless it is zero. */
  function settle(results) {
    const balances = results.map(({ player, pnl }) => ({ player, amount: BigInt(pnl) }));
    const net = balances.reduce((sum, item) => sum + item.amount, 0n);
    if (net !== 0n) return { net, transfers: null };
    const active = balances.filter(item => item.amount !== 0n).sort(byPlayer);
    const groups = active.length <= EXACT_LIMIT ? zeroSumGroups(active) : [active];
    const settled = groups.map(loserOnceTransfers);
    const sorted = list => list.sort((a, b) => byPlayer({ player: a.from }, { player: b.from }) || byPlayer({ player: a.to }, { player: b.to }));
    // Losers' single payments come first, then any forwarding between winners.
    const transfers = [...sorted(settled.flatMap(s => s.payments)), ...sorted(settled.flatMap(s => s.forwards))];
    return { net, transfers };
  }

  // Player IDs are trimmed and lowercased when records load, so two names that
  // differ only in case or surrounding spaces are the same player.
  const playerKey = (name) => String(name).trim().toLowerCase();

  // PnL from buy-ins: chips left at the end minus what was bought, all in the
  // session's currency units. Exact BigInt; null unless every input is a valid integer.
  function buyinPnl({ buyins, cashout, buyinBb, bigBlind }) {
    const int = (value, min) => (/^\d+$/.test(String(value).trim()) && BigInt(String(value).trim()) >= min ? BigInt(String(value).trim()) : null);
    const count = int(buyins, 0n), left = int(cashout, 0n), size = int(buyinBb, 1n), blind = int(bigBlind, 1n);
    if (count === null || left === null || size === null || blind === null) return null;
    const invested = count * size * blind;
    return { invested, pnl: left - invested };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { settle, playerKey, buyinPnl };
  if (!root.document) return;
  const document = root.document;
  const get = (id) => document.getElementById(id);
  const i18n = root.PokerI18n;
  const t = i18n ? i18n.t : (key) => key;

  const playersEl = get('record-players');
  const form = get('record-form');
  const rows = get('record-rows');
  const dateInput = get('record-date');
  const currencyInput = get('record-currency');
  const sbInput = get('record-sb');
  const bbInput = get('record-bb');
  const buyinInput = get('record-buyin-bb');
  const timeInput = get('record-track-time');
  const copyJsonBtn = get('record-copy-json');
  const buyinAmount = get('record-buyin-amount');
  const resetBtn = get('record-reset');
  const addBtn = get('record-add-player');
  const validateBtn = get('record-validate');
  const jsonOutput = get('record-json');
  const statusEl = get('record-status');
  const settleList = get('record-settlement');
  const settleSummary = get('record-settle-summary');
  const settleCopy = get('record-settle-copy');
  let settleLines = [];
  let copyTimer;

  const playerList = playersEl ? JSON.parse(playersEl.textContent || '[]') : [];
  // Without an embedded roster (the redacted site) players are typed freely;
  // the only check on a name is that it is not already in this session.
  const freePlayers = !playersEl;

  // --- seed defaults ---
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  dateInput.value = today;
  currencyInput.value = 'SGD';

  // --- row factory ---
  // One more or one less buy-in, as a tap; typing still works. The buttons show on touch layouts.
  function stepBuyins(input, delta) {
    const current = /^\d+$/.test(input.value.trim()) ? Number(input.value.trim()) : null;
    if (current === null && delta < 0) return;
    input.value = String(Math.max(0, (current ?? 0) + delta));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function numberField(role, key, value, min) {
    const stepper = role === 'buyins';
    // A <label> would label its first button, not the input, so steppers use a div.
    const field = document.createElement(stepper ? 'div' : 'label');
    field.className = `record-field record-${role}-field`;
    field.innerHTML = `<span class="label" data-l10n-id="${key}">${t(key)}</span>`;
    const input = document.createElement('input');
    input.type = 'number';
    input.min = min;
    input.step = '1';
    input.inputMode = 'numeric';
    input.dataset.recordRole = role;
    input.value = value;
    if (!stepper) {
      field.append(input);
      return field;
    }
    input.setAttribute('aria-label', t(key));
    input.setAttribute('data-l10n-attrs', JSON.stringify({ 'aria-label': key }));
    const button = (text, label, delta) => {
      const element = document.createElement('button');
      element.type = 'button';
      element.className = 'theme-toggle record-step';
      element.textContent = text;
      element.setAttribute('aria-label', t(label));
      element.setAttribute('data-l10n-attrs', JSON.stringify({ 'aria-label': label }));
      element.addEventListener('click', () => stepBuyins(input, delta));
      return element;
    };
    const group = document.createElement('div');
    group.className = 'record-stepper';
    group.append(button('−', 'record-buyins-less', -1), input, button('+', 'record-buyins-more', 1));
    field.append(group);
    return field;
  }

  function createRow(player = '', minutes = '', buyins = '0', cashout = '') {
    const row = document.createElement('div');
    row.className = 'record-row panel';

    // player: a roster select, or a free-text name on the redacted site
    const playerField = document.createElement('label');
    playerField.className = 'record-field record-player-field';
    playerField.innerHTML = `<span class="label" data-l10n-id="common-player">${t('common-player')}</span>`;
    if (freePlayers) {
      const name = document.createElement('input');
      name.type = 'text';
      name.autocomplete = 'off';
      name.spellcheck = false;
      name.maxLength = 64;
      name.dataset.recordRole = 'player';
      name.placeholder = t('record-player-name');
      name.setAttribute('data-l10n-attrs', '{"placeholder":"record-player-name"}');
      name.value = player;
      // Shown while typing: a repeated name is flagged at once, not on validate.
      const hint = document.createElement('small');
      hint.className = 'record-error';
      hint.dataset.recordRole = 'player-dup';
      playerField.append(name, hint);
    }
    const select = document.createElement('select');
    select.dataset.recordRole = 'player';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = t('record-player-pick');
    placeholder.dataset.l10nId = 'record-player-pick';
    select.append(placeholder);
    for (const p of playerList) {
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = p;
      if (p === player) opt.selected = true;
      select.append(opt);
    }
    if (!freePlayers) playerField.append(select);

    // minutes
    const minField = document.createElement('label');
    // Shown and required only while "record play time" is ticked.
    minField.className = 'record-field record-minutes-field';
    minField.innerHTML = `<span class="label" data-l10n-id="record-minutes">${t('record-minutes')}</span>`;
    const minInput = document.createElement('input');
    minInput.type = 'number';
    minInput.min = '1';
    minInput.step = '1';
    minInput.inputMode = 'numeric';
    minInput.dataset.recordRole = 'minutes';
    minInput.value = minutes;
    minField.append(minInput);

    // pnl
    const pnlField = document.createElement('label');
    pnlField.className = 'record-field record-pnl-field';
    pnlField.innerHTML = `<span class="label" data-l10n-id="record-pnl">${t('record-pnl')}</span>`;
    // Never typed: always cash-out minus buy-ins (see fillFromBuyins).
    const pnlInput = document.createElement('input');
    pnlInput.type = 'text';
    pnlInput.readOnly = true;
    pnlInput.tabIndex = -1;
    pnlInput.dataset.recordRole = 'pnl';
    pnlField.append(pnlInput);

    // remove
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'record-row-remove theme-toggle';
    removeBtn.dataset.l10nId = 'record-row-remove';
    removeBtn.textContent = t('record-row-remove');
    removeBtn.addEventListener('click', () => {
      row.remove();
      saveDraft();
      syncPlayerOptions();
      updateGenerateButton();
      renderPreview();
      renderSettlement();
    });

    const calc = document.createElement('p');
    calc.className = 'record-row-calc';
    calc.dataset.recordRole = 'calc';
    row.append(
      playerField,
      minField,
      numberField('buyins', 'record-buyins', buyins, '0'),
      numberField('cashout', 'record-cashout', cashout, '0'),
      pnlField,
      removeBtn,
      calc,
    );
    rows.append(row);
    return row;
  }

  // --- one row per player ---
  // Players chosen in other rows are disabled; the duplicate check in
  // validateRows stays as a safety net.
  function playerSelects() {
    return [...rows.querySelectorAll('[data-record-role="player"]')];
  }

  function firstUnusedPlayer() {
    const used = new Set(playerSelects().map((select) => select.value));
    return playerList.find((player) => !used.has(player)) || '';
  }

  // Typed names: flag every repeat of an earlier name in this session as it is typed.
  function markDuplicateNames() {
    const seen = new Set();
    for (const input of playerSelects()) {
      const key = playerKey(input.value);
      const duplicate = Boolean(key) && seen.has(key);
      if (key) seen.add(key);
      const hint = input.parentElement.querySelector('[data-record-role="player-dup"]');
      if (hint) hint.textContent = duplicate ? t('record-error-player-dup') : '';
      if (duplicate) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
  }

  function syncPlayerOptions() {
    if (freePlayers) {
      markDuplicateNames();
      return;
    }
    const selects = playerSelects();
    const used = new Set(selects.map((select) => select.value).filter(Boolean));
    for (const select of selects) {
      for (const option of select.options) {
        option.disabled = Boolean(option.value) && option.value !== select.value && used.has(option.value);
      }
    }
    addBtn.disabled = playerList.length > 0 && selects.length >= playerList.length;
  }

  // --- validators ---
  function isIntString(s) {
    if (typeof s !== 'string' || !s.trim()) return false;
    if (s === '-') return false;
    // optional leading sign, only digits after
    return /^-?\d+$/.test(s.trim());
  }

  function validateMeta() {
    const errors = {};
    const date = dateInput.value.trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!m) {
      errors.date = t('record-error-date');
    } else {
      const [, y, mo, d] = m;
      const dt = new Date(Number(y), Number(mo) - 1, Number(d));
      if (
        dt.getFullYear() !== Number(y) ||
        dt.getMonth() !== Number(mo) - 1 ||
        dt.getDate() !== Number(d)
      ) {
        errors.date = t('record-error-date');
      }
    }

    const currency = currencyInput.value.trim();
    if (!/^[A-Z]{3}$/.test(currency)) {
      errors.currency = t('record-error-currency');
    }

    const sbRaw = sbInput.value.trim();
    const bbRaw = bbInput.value.trim();
    if (!isIntString(sbRaw) || Number(sbRaw) <= 0) {
      errors.small_blind = t('record-error-blind-positive');
    } else if (!isIntString(bbRaw) || Number(bbRaw) <= 0) {
      errors.big_blind = t('record-error-blind-positive');
    } else if (Number(sbRaw) > Number(bbRaw)) {
      errors.big_blind = t('record-error-blind-order');
    }
    // PnL comes from buy-ins, so their size is required; it never reaches the JSON.
    const buyinRaw = buyinInput.value.trim();
    if (!isIntString(buyinRaw) || Number(buyinRaw) <= 0) {
      errors.buyin_bb = t('record-error-buyin-bb');
    }
    return errors;
  }

  function validateRows() {
    const results = [];
    const seen = new Set();
    const rowErrors = [];
    for (const row of rows.children) {
      const player = row.querySelector('[data-record-role="player"]').value.trim();
      const minutesRaw = row.querySelector('[data-record-role="minutes"]').value.trim();
      const errs = [];
      if (!player) errs.push(t(freePlayers ? 'record-error-player-name-missing' : 'record-error-player-missing'));
      else if (!freePlayers && !playerList.includes(player)) errs.push(t('record-error-player-unknown', { id: player }));
      // Typed names show a repeat beside the name already, so it is not repeated
      // in the row's message, but the row still blocks the JSON.
      const duplicate = Boolean(player) && seen.has(playerKey(player));
      if (duplicate && !freePlayers) errs.push(t('record-error-player-dup'));
      if (player) seen.add(playerKey(player));
      if (timeInput.checked && (!isIntString(minutesRaw) || Number(minutesRaw) <= 0)) errs.push(t('record-error-minutes'));
      const buyinsRaw = row.querySelector('[data-record-role="buyins"]').value.trim();
      const cashoutRaw = row.querySelector('[data-record-role="cashout"]').value.trim();
      if (!isIntString(buyinsRaw) || Number(buyinsRaw) < 0) errs.push(t('record-error-buyins'));
      if (!isIntString(cashoutRaw) || Number(cashoutRaw) < 0) errs.push(t('record-error-cashout'));
      // A missing buy-in size or big blind is reported once, on the session fields.
      const computed = buyinPnl({ buyins: buyinsRaw, cashout: cashoutRaw, buyinBb: buyinInput.value, bigBlind: bbInput.value });
      const limit = BigInt(Number.MAX_SAFE_INTEGER);
      if (computed && (computed.pnl > limit || computed.pnl < -limit)) errs.push(t('record-error-pnl'));
      const invalid = errs.length > 0 || duplicate || !computed;
      if (invalid) rowErrors.push({ row, errs });
      if (!invalid) {
        const result = { player };
        if (timeInput.checked) result.played_minutes = Number(minutesRaw);
        result.pnl = Number(computed.pnl);
        results.push(result);
      }
    }
    return { results, rowErrors };
  }

  function showRowError(row, messages) {
    let box = row.querySelector('.record-row-error');
    if (!messages.length) {
      if (box) box.remove();
      row.classList.remove('record-row-invalid');
      return;
    }
    row.classList.add('record-row-invalid');
    if (!box) {
      box = document.createElement('div');
      box.className = 'record-row-error';
      row.append(box);
    }
    box.textContent = messages.join(' · ');
  }

  function clearMetaErrors() {
    document.querySelectorAll('[data-error-for]').forEach((el) => (el.textContent = ''));
    [dateInput, currencyInput, sbInput, bbInput, buyinInput].forEach((el) => el.removeAttribute('aria-invalid'));
  }

  function showMetaErrors(errors) {
    for (const [key, msg] of Object.entries(errors)) {
      const box = document.querySelector(`[data-error-for="${key}"]`);
      if (box) box.textContent = msg;
      const input = {
        date: dateInput,
        currency: currencyInput,
        small_blind: sbInput,
        big_blind: bbInput,
        buyin_bb: buyinInput,
      }[key];
      if (input) input.setAttribute('aria-invalid', 'true');
    }
  }

  function generateSession() {
    const metaErrors = validateMeta();
    const { results, rowErrors } = validateRows();

    clearMetaErrors();
    document.querySelectorAll('.record-row').forEach((r) => showRowError(r, []));

    const valid =
      timeInput.checked &&
      Object.keys(metaErrors).length === 0 &&
      rowErrors.length === 0 &&
      results.length > 0;

    if (!valid) {
      showMetaErrors(metaErrors);
      for (const { row, errs } of rowErrors) showRowError(row, errs);
      // Every session record needs played minutes: no time, no JSON.
      statusEl.textContent = t(timeInput.checked ? 'record-status-has-errors' : 'record-error-time-off');
      statusEl.classList.add('record-status-error');
      statusEl.classList.remove('record-status-ok');
      return null;
    }

    const date = dateInput.value.trim();
    const currency = currencyInput.value.trim();
    const sb = Number(sbInput.value);
    const bb = Number(bbInput.value);
    const weekday = new Date(date).toLocaleDateString('en', { weekday: 'long' }).toLowerCase();
    const id = `${date}-${weekday}`;

    const session = {
      schema_version: 1,
      id,
      date,
      currency,
      small_blind: sb,
      big_blind: bb,
      results,
    };
    const net = results.reduce((s, r) => s + r.pnl, 0);
    if (net !== 0) {
      statusEl.textContent = t('record-status-net', { value: String(net), unit: currency });
      statusEl.classList.remove('record-status-error', 'record-status-ok');
      statusEl.classList.add('record-status-warn');
    } else {
      statusEl.textContent = t('record-status-ok');
      statusEl.classList.remove('record-status-error', 'record-status-warn');
      statusEl.classList.add('record-status-ok');
    }
    return session;
  }

  function renderPreview() {
    const session = generateSession();
    if (session) {
      jsonOutput.textContent = JSON.stringify(session, null, 2);
      jsonOutput.removeAttribute('data-invalid');
    } else {
      jsonOutput.textContent = '';
      jsonOutput.dataset.empty = t('record-preview-empty');
      jsonOutput.setAttribute('data-invalid', 'true');
    }
    updateGenerateButton();
    return session;
  }

  function updateGenerateButton() {
    // re-validate to decide button state (no side effects on UI here)
    const metaErrors = validateMeta();
    const { rowErrors, results } = validateRows();
    const ok =
      timeInput.checked &&
      Object.keys(metaErrors).length === 0 &&
      rowErrors.length === 0 &&
      results.length > 0;
    copyJsonBtn.disabled = !ok;
    return ok;
  }

  // --- settlement ---
  // Uses only rows that already validate; never changes inputs, status or JSON preview.
  function renderSettlement() {
    if (!settleList) return;
    const currency = currencyInput.value.trim();
    const { results, rowErrors } = validateRows();
    const amount = value => i18n ? i18n.number(String(value)) : String(value);
    settleLines = [];
    settleList.replaceChildren();
    settleSummary.classList.remove('record-status-warn', 'record-status-ok');
    if (rowErrors.length || results.length < 2) {
      settleSummary.textContent = t('record-settle-pending');
    } else {
      const { net, transfers } = settle(results);
      if (!transfers) {
        settleSummary.textContent = t('record-settle-unbalanced', { value: amount(net), unit: currency });
        settleSummary.classList.add('record-status-warn');
      } else if (!transfers.length) {
        settleSummary.textContent = t('record-settle-even');
        settleSummary.classList.add('record-status-ok');
      } else {
        settleSummary.textContent = t('record-settle-count', { count: transfers.length });
        settleSummary.classList.add('record-status-ok');
        for (const transfer of transfers) {
          const line = t('record-settle-transfer', { from: transfer.from, to: transfer.to, amount: amount(transfer.amount), unit: currency });
          const item = document.createElement('li');
          item.textContent = line;
          settleList.append(item);
          settleLines.push(line);
        }
      }
    }
    settleCopy.disabled = !settleLines.length;
    settleCopy.textContent = t('record-settle-copy');
  }

  settleCopy?.addEventListener('click', async () => {
    if (!settleLines.length) return;
    let key = 'record-settle-copied';
    try {
      await root.navigator.clipboard.writeText(settleLines.join('\n'));
    } catch {
      key = 'record-settle-copy-failed';
    }
    settleCopy.textContent = t(key);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { settleCopy.textContent = t('record-settle-copy'); }, 2000);
  });

  // --- buy-ins: fill PnL from cash-out ---
  const show = (value) => (i18n ? i18n.number(String(value)) : String(value));

  function fillFromBuyins() {
    const currency = currencyInput.value.trim();
    const sizeRaw = buyinInput.value.trim();
    const size = buyinPnl({ buyins: '1', cashout: '0', buyinBb: sizeRaw, bigBlind: bbInput.value });
    buyinAmount.textContent = size ? t('record-buyin-amount', { amount: show(size.invested), unit: currency }) : '';
    for (const row of rows.children) {
      const buyins = row.querySelector('[data-record-role="buyins"]').value.trim();
      const cashout = row.querySelector('[data-record-role="cashout"]').value.trim();
      const pnlInput = row.querySelector('[data-record-role="pnl"]');
      const calc = row.querySelector('[data-record-role="calc"]');
      const result = buyinPnl({ buyins, cashout, buyinBb: sizeRaw, bigBlind: bbInput.value });
      pnlInput.value = result ? show(result.pnl) : '';
      if (result) calc.textContent = t('record-row-calc', { count: show(buyins), invested: show(result.invested), cashout: show(cashout), pnl: show(result.pnl) });
      else if (buyins && cashout && !sizeRaw) calc.textContent = t('record-row-calc-need-size');
      else calc.textContent = '';
    }
  }

  // --- draft: survives a refresh, in this browser only ---
  const DRAFT_KEY = freePlayers ? 'poker-stats-record-draft-typed' : 'poker-stats-record-draft';
  const DRAFT_FIELDS = { date: dateInput, currency: currencyInput, sb: sbInput, bb: bbInput, buyinBb: buyinInput };

  function saveDraft() {
    const draft = { version: 2, timed: timeInput.checked, rows: [] };
    for (const [key, input] of Object.entries(DRAFT_FIELDS)) draft[key] = input.value;
    for (const row of rows.children) {
      const value = (role) => row.querySelector(`[data-record-role="${role}"]`).value;
      draft.rows.push({
        player: value('player'), minutes: value('minutes'), buyins: value('buyins'), cashout: value('cashout'),
      });
    }
    try { root.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* Private mode may block storage. */ }
  }

  function loadDraft() {
    let draft;
    try { draft = JSON.parse(root.localStorage.getItem(DRAFT_KEY)); } catch { return false; }
    const text = (value) => (typeof value === 'string' ? value : '');
    // Version 1 drafts kept a typed PnL; it is now always derived, so it is dropped.
    if (!draft || ![1, 2].includes(draft.version) || !Array.isArray(draft.rows)) return false;
    for (const [key, input] of Object.entries(DRAFT_FIELDS)) input.value = text(draft[key]);
    timeInput.checked = draft.timed === true;
    for (const row of draft.rows) {
      if (!row || typeof row !== 'object') continue;
      createRow(text(row.player), text(row.minutes), text(row.buyins), text(row.cashout));
    }
    return true;
  }

  function clearDraft() {
    try { root.localStorage.removeItem(DRAFT_KEY); } catch { /* Nothing to clear. */ }
  }

  // --- wire events ---
  addBtn.addEventListener('click', () => {
    createRow(firstUnusedPlayer());
    saveDraft();
    syncPlayerOptions();
    updateGenerateButton();
    renderSettlement();
  });
  validateBtn.addEventListener('click', (e) => {
    e.preventDefault();
    renderPreview();
  });

  function applyTimed() {
    form.classList.toggle('record-timed', timeInput.checked);
  }

  form.addEventListener('input', () => {
    applyTimed();
    fillFromBuyins();
    saveDraft();
    syncPlayerOptions();
    updateGenerateButton();
    renderSettlement();
  });
  form.addEventListener('change', renderSettlement);

  let copyJsonTimer;
  copyJsonBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    const session = renderPreview();
    if (!session) return;
    let key = 'record-copy-json-done';
    try {
      await root.navigator.clipboard.writeText(JSON.stringify(session, null, 2) + '\n');
    } catch {
      key = 'record-copy-json-failed';
    }
    copyJsonBtn.textContent = t(key);
    clearTimeout(copyJsonTimer);
    copyJsonTimer = setTimeout(() => { copyJsonBtn.textContent = t('record-copy-json'); }, 2000);
  });
  i18n?.subscribe(() => { syncPlayerOptions(); fillFromBuyins(); renderSettlement(); });

  // Clearing takes a second click, so a stray tap cannot wipe a session.
  let resetTimer;
  resetBtn.addEventListener('click', () => {
    if (resetBtn.dataset.armed !== 'true') {
      resetBtn.dataset.armed = 'true';
      resetBtn.textContent = t('record-reset-confirm');
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        delete resetBtn.dataset.armed;
        resetBtn.textContent = t('record-reset');
      }, 3000);
      return;
    }
    clearTimeout(resetTimer);
    delete resetBtn.dataset.armed;
    resetBtn.textContent = t('record-reset');
    clearDraft();
    rows.replaceChildren();
    dateInput.value = today;
    currencyInput.value = 'SGD';
    sbInput.value = '1';
    bbInput.value = '2';
    buyinInput.value = '';
    timeInput.checked = false;
    seedRows();
    afterLoad();
    jsonOutput.textContent = '';
    statusEl.textContent = '';
    clearMetaErrors();
  });

  // --- init ---
  // Seed at least two rows when we have players
  function seedRows() {
    if (playerList.length >= 2) {
      createRow(playerList[0]);
      createRow(playerList[1]);
    } else if (playerList.length === 1) {
      createRow(playerList[0]);
    } else {
      createRow();
      createRow();
    }
  }

  function afterLoad() {
    applyTimed();
    fillFromBuyins();
    syncPlayerOptions();
    updateGenerateButton();
    renderSettlement();
  }

  if (loadDraft()) {
    if (!rows.children.length) seedRows();
    statusEl.textContent = t('record-draft-restored');
  } else {
    seedRows();
  }
  afterLoad();
})(typeof window !== 'undefined' ? window : globalThis);
