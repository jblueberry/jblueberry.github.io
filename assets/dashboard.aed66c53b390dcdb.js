/* Currency conversion is a display-only projection over immutable original stats. */
((root) => {
  'use strict';
  const RATE_DIGITS = 12;
  const AMOUNT_DIGITS = 6;
  const DISPLAY_DIGITS = RATE_DIGITS + AMOUNT_DIGITS;
  const RATE_ONE = 10n ** BigInt(RATE_DIGITS);

  function scaledDecimal(value, digits, signed = false) {
    const text = String(value);
    const pattern = signed ? /^-?\d+(?:\.\d+)?$/ : /^\d+(?:\.\d+)?$/;
    if (text.length > 64 || !pattern.test(text)) throw new Error('common-decimal-invalid');
    const negative = text.startsWith('-');
    const [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.');
    if (fraction.length > digits) throw new Error('common-decimal-digits');
    const amount = BigInt(whole) * 10n ** BigInt(digits) + BigInt(fraction.padEnd(digits, '0'));
    return negative ? -amount : amount;
  }

  function parseRate(value) {
    const rate = scaledDecimal(value, RATE_DIGITS);
    if (rate <= 0n) throw new Error('common-rate-positive');
    return rate;
  }

  function fixedFraction(numerator, denominator, digits = 2) {
    const factor = 10n ** BigInt(digits);
    const absolute = numerator < 0n ? -numerator : numerator;
    const rounded = (absolute * factor * 2n + denominator) / (2n * denominator);
    const sign = numerator < 0n && rounded !== 0n ? '-' : '';
    return `${sign}${rounded / factor}.${String(rounded % factor).padStart(digits, '0')}`;
  }

  function amountText(row) { return fixedFraction(row.amount, 10n ** BigInt(DISPLAY_DIGITS)); }
  function hourlyText(row) {
    return fixedFraction(row.amount * 60n, 10n ** BigInt(DISPLAY_DIGITS) * BigInt(row.played_minutes));
  }

  // Competition ranking (1, 1, 3): players with exactly equal values share a place.
  function rankRows(rows, sortBy = 'pnl', grouped = false) {
    const compare = (a, b) => {
      if (grouped && a.currency !== b.currency) return a.currency.localeCompare(b.currency);
      let left, right;
      if (sortBy === 'drawdown' || sortBy === 'bb_drawdown') {
        left = a[sortBy]; right = b[sortBy];
      } else if (sortBy === 'hourly') {
        left = a.amount * BigInt(b.played_minutes);
        right = b.amount * BigInt(a.played_minutes);
      } else if (sortBy === 'bb' || sortBy === 'bb_hourly') {
        left = sortBy === 'bb' ? a.pnl_bb : a.pnl_bb / a.played_minutes;
        right = sortBy === 'bb' ? b.pnl_bb : b.pnl_bb / b.played_minutes;
      } else { left = a.amount; right = b.amount; }
      return left > right ? -1 : left < right ? 1 : 0;
    };
    const ranked = rows.slice().sort((a, b) => compare(a, b) || a.player_id.localeCompare(b.player_id));
    let previous, position = 0;
    for (const row of ranked) {
      if (grouped && previous && row.currency !== previous.currency) { previous = undefined; position = 0; }
      position += 1;
      row.rank = previous && compare(previous, row) === 0 ? previous.rank : position;
      previous = row;
    }
    return ranked;
  }

  function rawRanking(stats, sortBy = 'pnl') {
    return rankRows(stats.map(stat => ({ ...stat, amount: scaledDecimal(stat.pnl, AMOUNT_DIGITS, true) * RATE_ONE })), sortBy, true);
  }

  function bbRanking(stats, sortBy = 'bb') {
    const players = new Map();
    for (const stat of stats) {
      let row = players.get(stat.player_id);
      if (!row) {
        row = { player_id: stat.player_id, player_name: stat.player_name,
          sessions: 0, played_minutes: 0, pnl_bb: 0 };
        players.set(stat.player_id, row);
      }
      row.sessions += stat.sessions;
      row.played_minutes += stat.played_minutes;
      row.pnl_bb += stat.pnl_bb;
    }
    const hourly = sortBy === 'hourly' || sortBy === 'bb_hourly';
    return rankRows([...players.values()], hourly ? 'bb_hourly' : 'bb');
  }

  function convertedRanking(stats, target, inputs, sortBy = 'pnl') {
    const currencies = [...new Set(stats.map(stat => stat.currency))];
    const rates = new Map();
    const missing = [];
    for (const source of currencies) {
      try { rates.set(source, source === target ? RATE_ONE : parseRate(inputs[source] ?? '')); }
      catch { missing.push(source); }
    }
    // Refuse a partial ranking: it would omit PnL or count time from unconverted games.
    if (missing.length) return { rows: [], missing };
    const players = new Map();
    for (const stat of stats) {
      let row = players.get(stat.player_id);
      if (!row) {
        row = { player_id: stat.player_id, player_name: stat.player_name, currency: target,
          sessions: 0, played_minutes: 0, amount: 0n, pnl_bb: 0 };
        players.set(stat.player_id, row);
      }
      row.sessions += stat.sessions;
      row.played_minutes += stat.played_minutes;
      row.amount += scaledDecimal(stat.pnl, AMOUNT_DIGITS, true) * rates.get(stat.currency);
      row.pnl_bb += stat.pnl_bb;
    }
    return { rows: rankRows([...players.values()], sortBy), missing: [] };
  }

  function selectRanking(stats, target, scope, inputs = {}, sortBy = 'pnl') {
    if (!target) return { rows: bbRanking(stats, sortBy), missing: [] };
    if (scope === 'selected') {
      return { rows: rawRanking(stats.filter(stat => stat.currency === target), sortBy), missing: [] };
    }
    return convertedRanking(stats, target, inputs, sortBy);
  }

  // Rank rows by current drawdown, deepest first; copies, so other ranks stay as they are.
  const DRAWDOWN_SORTS = ['bb_drawdown', 'drawdown'];
  const drawdownRanking = (rows, sortBy) => rankRows(rows.map(row => ({ ...row })), sortBy);

  // Advanced filter: conditions joined by AND/OR, where AND binds tighter than OR
  // (A and B or C = (A and B) or C). Numbers compare exactly against what the table
  // shows (two decimals for money and BB); the currency field means "has played it".
  // PnL and hourly follow the display unit: money with a currency, BB without one.
  const FILTER_NUMBER_OPS = ['>', '>=', '<', '<=', '==', '!='];
  const FILTER_FIELDS = ['currency', 'sessions', 'hours', 'pnl', 'hourly'];

  function filterNumber(value) {
    const text = String(value ?? '').trim().replace(/[\u2212\uFE63\uFF0D]/g, '-');
    const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text) || /^([+-]?)()\.(\d+)$/.exec(text);
    if (!match || text.length > 64) return null;
    const [, signText, whole, fraction = ''] = match;
    const num = BigInt(whole || '0') * 10n ** BigInt(fraction.length) + BigInt(fraction || '0');
    return { num: signText === '-' ? -num : num, den: 10n ** BigInt(fraction.length) };
  }

  const bbText = value => (Math.abs(value) < 0.005 ? 0 : value).toFixed(2);

  function filterValue(row, field, money) {
    switch (field) {
      case 'sessions': return { num: BigInt(row.sessions), den: 1n };
      case 'hours': return { num: BigInt(row.played_minutes), den: 60n };
      case 'pnl': return filterNumber(money ? amountText(row) : bbText(row.pnl_bb));
      case 'hourly': return filterNumber(money ? hourlyText(row) : bbText(row.pnl_bb * 60 / row.played_minutes));
      default: return null;
    }
  }

  /** Whether a condition is complete enough to run. */
  function filterUsable(condition) {
    if (!FILTER_FIELDS.includes(condition.field)) return false;
    if (condition.field === 'currency') return ['==', '!='].includes(condition.op) && !!condition.value;
    return FILTER_NUMBER_OPS.includes(condition.op) && filterNumber(condition.value) !== null;
  }

  function filterMatches(row, condition, currenciesByPlayer, money) {
    if (condition.field === 'currency') {
      const played = !!currenciesByPlayer.get(row.player_id)?.has(condition.value);
      return condition.op === '==' ? played : !played;
    }
    const left = filterValue(row, condition.field, money), right = filterNumber(condition.value);
    const difference = left.num * right.den - right.num * left.den;
    switch (condition.op) {
      case '>': return difference > 0n;
      case '>=': return difference >= 0n;
      case '<': return difference < 0n;
      case '<=': return difference <= 0n;
      case '==': return difference === 0n;
      default: return difference !== 0n;
    }
  }

  /**
   * Keep rows matching the conditions. An item is either a condition or a group
   * `{ join, items }` (parentheses), evaluated first and possibly nested. Unusable
   * (incomplete) conditions are skipped and counted,
   * and so are groups left empty by them. Ranks are left untouched.
   */
  function advancedFilter(rows, conditions, { money = false, stats = [] } = {}) {
    let applied = 0, ignored = 0;
    // Prune to usable items, keeping each item's own join.
    function prune(items) {
      const kept = [];
      for (const item of items) {
        if (Array.isArray(item.items)) {
          const inner = prune(item.items);
          if (inner.length) kept.push({ join: item.join, items: inner });
        } else if (filterUsable(item)) {
          applied += 1;
          kept.push(item);
        } else {
          ignored += 1;
        }
      }
      return kept;
    }
    const tree = prune(conditions);
    if (!tree.length) return { rows, applied: 0, ignored };
    const currenciesByPlayer = new Map();
    for (const stat of stats) {
      if (!currenciesByPlayer.has(stat.player_id)) currenciesByPlayer.set(stat.player_id, new Set());
      currenciesByPlayer.get(stat.player_id).add(stat.currency);
    }
    // Within one level AND binds tighter than OR; the first item's join is ignored.
    function matches(row, items) {
      let any = false, all = true;
      items.forEach((item, index) => {
        if (index && item.join === 'or') { any = any || all; all = true; }
        if (all) all = Array.isArray(item.items) ? matches(row, item.items) : filterMatches(row, item, currenciesByPlayer, money);
      });
      return any || all;
    }
    return { rows: rows.filter(row => matches(row, tree)), applied, ignored };
  }

  // A view (basic controls, rates and advanced filter) round-trips through the URL
  // hash as `view=` + base64url(UTF-8 JSON). Defaults are omitted; decoding keeps
  // only known values, so a stale or hand-edited link degrades to the defaults.
  const VIEW_VERSION = 1;
  const VIEW_SORTS = ['bb', 'bb_hourly', 'pnl', 'hourly', ...DRAWDOWN_SORTS];
  const VIEW_SCOPES = ['converted', 'selected'];
  const VIEW_LIMITS = { text: 16384, depth: 8, items: 200, value: 64 };
  const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const defaultSort = target => (target ? 'pnl' : 'bb');

  function base64url(text) {
    const bytes = encodeURIComponent(text).replace(/%([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const n = (bytes.charCodeAt(i) << 16) | ((bytes.charCodeAt(i + 1) || 0) << 8) | (bytes.charCodeAt(i + 2) || 0);
      const chars = [18, 12, 6, 0].map(shift => BASE64[(n >> shift) & 63]);
      out += chars.slice(0, Math.min(4, bytes.length - i + 1)).join('');
    }
    return out;
  }

  function fromBase64url(text) {
    if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
    let bytes = '';
    for (let i = 0; i < text.length; i += 4) {
      const chunk = text.slice(i, i + 4);
      let n = 0;
      for (let j = 0; j < 4; j += 1) n = (n << 6) | (j < chunk.length ? BASE64.indexOf(chunk[j]) : 0);
      bytes += String.fromCharCode((n >> 16) & 255, (n >> 8) & 255, n & 255).slice(0, chunk.length - 1);
    }
    try {
      return decodeURIComponent(bytes.replace(/[\s\S]/g, c => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`));
    } catch {
      return null;
    }
  }

  function encodeFilter(items) {
    return items.map(item => {
      const join = item.join === 'or' ? { j: 'or' } : {};
      return Array.isArray(item.items) ? { ...join, g: encodeFilter(item.items) }
        : { ...join, f: item.field, o: item.op, v: item.value };
    });
  }

  /** Serialize a view; an all-default view becomes the empty string. */
  function encodeView({ currency = '', scope = 'converted', sort = defaultSort(currency), player = '', rates = {}, filter = [] }) {
    const data = {};
    if (currency) data.c = currency;
    if (currency && scope !== 'converted') data.s = scope;
    if (sort !== defaultSort(currency)) data.o = sort;
    if (player) data.p = player;
    const usedRates = Object.entries(currency && scope === 'converted' ? rates : {}).filter(([, value]) => value !== '');
    if (usedRates.length) data.r = Object.fromEntries(usedRates.sort(([a], [b]) => (a < b ? -1 : 1)));
    if (filter.length) data.f = encodeFilter(filter);
    return Object.keys(data).length ? base64url(JSON.stringify({ v: VIEW_VERSION, ...data })) : '';
  }

  /**
   * Restore a view from `encodeView` output. `currencies` and `players` list what the
   * page holds; returns null when the text is not a view at all.
   */
  function decodeView(text, { currencies = [], players = [] } = {}) {
    if (typeof text !== 'string' || text.length > VIEW_LIMITS.text) return null;
    let data;
    try { data = JSON.parse(fromBase64url(text) ?? ''); } catch { return null; }
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.v !== VIEW_VERSION) return null;
    const short = value => typeof value === 'string' && value.length <= VIEW_LIMITS.value;
    const currency = currencies.includes(data.c) ? data.c : '';
    const scope = currency && VIEW_SCOPES.includes(data.s) ? data.s : 'converted';
    const sort = VIEW_SORTS.includes(data.o) ? data.o : defaultSort(currency);
    const player = players.includes(data.p) ? data.p : '';
    const rates = Object.create(null);
    if (currency && scope === 'converted' && data.r && typeof data.r === 'object' && !Array.isArray(data.r)) {
      for (const source of currencies) {
        if (source !== currency && Object.hasOwn(data.r, source) && short(data.r[source])) rates[source] = data.r[source];
      }
    }
    let count = 0;
    function items(list, depth) {
      if (!Array.isArray(list) || depth > VIEW_LIMITS.depth) return [];
      const out = [];
      for (const item of list) {
        if (count >= VIEW_LIMITS.items) break;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const join = item.j === 'or' ? 'or' : 'and';
        if (Array.isArray(item.g)) {
          const inner = items(item.g, depth + 1);
          if (inner.length) { count += 1; out.push({ join, items: inner }); }
        } else if (FILTER_FIELDS.includes(item.f) && short(item.v)) {
          const ops = item.f === 'currency' ? ['==', '!='] : FILTER_NUMBER_OPS;
          if (!ops.includes(item.o)) continue;
          const value = item.f === 'currency' && !currencies.includes(item.v) ? '' : item.v;
          count += 1;
          out.push({ join, field: item.f, op: item.o, value });
        }
      }
      return out;
    }
    return { currency, scope, sort, player, rates, filter: items(data.f, 1) };
  }

  const api = { parseRate, convertedRanking, rawRanking, bbRanking, selectRanking, drawdownRanking, amountText, hourlyText, fixedFraction,
    advancedFilter, FILTER_FIELDS, FILTER_NUMBER_OPS, encodeView, decodeView };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (!root.document) return;
  root.PokerRanking = api;

  const document = root.document;
  const pageScale = () => Number(root.getComputedStyle?.(document.documentElement)?.zoom) || 1;
  // The curves page uses the same ranking calculations for season replay.
  const source = document.getElementById('dashboard-data');
  if (!source) return;
  const i18n = root.PokerI18n;
  const t = i18n.t;
  const stats = JSON.parse(source.textContent);
  // BB/hour 95% intervals, calculated at build time from the sessions.
  const intervalSource = document.getElementById('bb-interval-data');
  const intervalData = intervalSource?.textContent.trim() ? JSON.parse(intervalSource.textContent) : { min_sessions: 5, intervals: [] };
  const intervals = new Map(intervalData.intervals.map(item => [`${item.currency || ''}\u0000${item.player_id}`, item]));
  const currency = document.getElementById('currency-filter');
  const scope = document.getElementById('ranking-scope');
  const player = document.getElementById('player-filter');
  const sort = document.getElementById('ranking-sort');
  const ratePanel = document.getElementById('exchange-panel');
  const rateFields = document.getElementById('exchange-fields');
  const status = document.getElementById('exchange-status');
  const body = document.querySelector('#stats-table tbody');
  const posterBtn = document.getElementById('ranking-poster');
  const reducedMotion = root.matchMedia?.('(prefers-reduced-motion: reduce)');
  const movingRows = new Map();
  let rankingReady = false;
  let currentRows = [];
  // The same rows ranked by results: a deep drawdown never earns a podium or poster place.
  let resultRows = [];
  const ratesByTarget = new Map();
  const currencies = [...new Set(stats.map(stat => stat.currency))].sort();
  const zero = value => Number(value) === 0;
  const sign = value => value.startsWith('-') || zero(value) ? value : `+${value}`;
  const ratio = value => i18n.number(sign((Math.abs(value) < 0.005 ? 0 : value).toFixed(2)));
  const duration = i18n.duration;
  const profile = root.PokerPlayerProfile?.attach({ document, i18n,
    getContext: () => ({ target: currency.value, scope: scope.value, rates: ratesByTarget.get(currency.value) || {} }),
  });

  // Win/loss ratios: worked out from the history in the chosen unit, or the few BB
  // ones over every currency that the redacted page publishes.
  const publishedRatios = !profile && intervalData.win_loss ? new Map(Object.entries(intervalData.win_loss)) : null;
  const ratioText = target => profile
    ? { label: t('common-win-loss-ratio'), note: t('common-win-loss-note', { unit: target || 'BB' }), none: '—' }
    : publishedRatios && { label: t('common-win-loss-ratio-bb'), note: t('common-win-loss-note-bb'), none: t('common-bb-interval-few') };

  // Drawdowns need the session history, which only the full site embeds.
  if (!profile) for (const option of [...sort.options]) if (DRAWDOWN_SORTS.includes(option.value)) option.remove();

  function stopRowMotion() {
    for (const [row, animation] of movingRows) {
      animation.cancel();
      row.classList.remove('rank-moving');
    }
    movingRows.clear();
  }

  function rowPositions() {
    const positions = new Map();
    if (rankingReady && !reducedMotion?.matches) {
      const top = body.getBoundingClientRect().top;
      const scale = pageScale();
      for (const row of body.children) {
        positions.set(row, (row.getBoundingClientRect().top - top) / scale);
      }
    }
    // Read the current visual positions before cancelling an interrupted move.
    stopRowMotion();
    return positions;
  }

  function animateRows(before) {
    rankingReady = true;
    if (!before.size || reducedMotion?.matches) return;
    const top = body.getBoundingClientRect().top;
    const scale = pageScale();
    // Batch layout reads before starting any animations. Relative positions
    // ignore page shifts caused by the FX panel, translated headings or scrolling.
    const moves = Array.from(body.children, row => ({
      row, delta: before.get(row) - (row.getBoundingClientRect().top - top) / scale,
    })).filter(({ row, delta }) => typeof row.animate === 'function' && Math.abs(delta) > 0.5);
    for (const { row, delta } of moves) {
      row.classList.add('rank-moving');
      const animation = row.animate([
        { transform: `translateY(${delta}px)` },
        { transform: 'translateY(0)' },
      ], { duration: 350, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
      movingRows.set(row, animation);
      const clear = () => {
        if (movingRows.get(row) !== animation) return;
        movingRows.delete(row);
        row.classList.remove('rank-moving');
      };
      animation.onfinish = clear;
      animation.oncancel = clear;
    }
  }

  reducedMotion?.addEventListener?.('change', () => {
    if (reducedMotion.matches) stopRowMotion();
  });
  root.addEventListener?.('resize', stopRowMotion);
  root.addEventListener?.('pagehide', stopRowMotion);

  const filterRows = document.getElementById('advanced-filter-rows');
  const filterStatus = document.getElementById('advanced-filter-status');
  const filterCount = document.getElementById('advanced-filter-count');
  const wrapButton = document.getElementById('advanced-filter-wrap');
  // The root list; a group is `{ join, items }` and renders as parentheses.
  const filterConditions = [];
  const selectedItems = new Set();
  let filterResult = { applied: 0, ignored: 0, shown: 0, total: 0 };
  const OP_LABELS = { '>': '>', '>=': '≥', '<': '<', '<=': '≤', '==': '=', '!=': '≠' };
  const isGroup = item => Array.isArray(item.items);

  function filterFieldLabel(field) {
    const target = currency.value;
    switch (field) {
      case 'currency': return t('home-filter-currency');
      case 'sessions': return t('common-sessions');
      case 'hours': return t('home-filter-hours');
      case 'pnl': return t('common-pnl-unit', { unit: target || 'BB' });
      default: return t('common-hourly', { unit: target || 'BB' });
    }
  }

  function filterSelect(role, label, choices, value) {
    const select = document.createElement('select');
    select.dataset.filterRole = role;
    select.setAttribute('aria-label', label);
    for (const choice of choices) {
      const option = document.createElement('option');
      option.value = choice.value;
      option.textContent = choice.text;
      option.disabled = !!choice.disabled;
      select.append(option);
    }
    select.value = value;
    return select;
  }

  function filterButton(role, text, label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.filterRole = role;
    button.textContent = text;
    if (label) button.setAttribute('aria-label', label);
    button.addEventListener('click', onClick);
    return button;
  }

  // The parent list holding an item, searched from the root.
  function parentOf(target, items = filterConditions) {
    for (const item of items) {
      if (item === target) return items;
      if (isGroup(item)) {
        const found = parentOf(target, item.items);
        if (found) return found;
      }
    }
    return null;
  }

  function contains(items, target) {
    return items.some(item => item === target || (isGroup(item) && contains(item.items, target)));
  }

  // Selected items that still exist; all must share one parent list to be wrapped.
  function selection() {
    for (const item of [...selectedItems]) if (!contains(filterConditions, item)) selectedItems.delete(item);
    const parents = new Set([...selectedItems].map(item => parentOf(item)));
    return { items: [...selectedItems], parent: parents.size === 1 ? [...parents][0] : null };
  }

  function joinControl(item, first) {
    if (first) {
      const where = document.createElement('span');
      where.className = 'advanced-filter-join';
      where.textContent = t('home-filter-where');
      return where;
    }
    const join = filterSelect('join', t('home-filter-join'), [
      { value: 'and', text: t('home-filter-and') }, { value: 'or', text: t('home-filter-or') },
    ], item.join);
    join.className = 'advanced-filter-join';
    join.addEventListener('change', () => { item.join = join.value; refreshRanking(); });
    return join;
  }

  function selectBox(item) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'advanced-filter-select';
    box.dataset.filterRole = 'select';
    box.checked = selectedItems.has(item);
    box.setAttribute('aria-label', t(isGroup(item) ? 'home-filter-select-group' : 'home-filter-select'));
    box.addEventListener('change', () => {
      if (box.checked) selectedItems.add(item); else selectedItems.delete(item);
      renderWrapButton();
    });
    return box;
  }

  function conditionRow(condition, first, focus) {
    const item = document.createElement('li');
    item.className = 'advanced-filter-row';
    const field = filterSelect('field', t('home-filter-field'), FILTER_FIELDS
      .map(value => ({ value, text: filterFieldLabel(value) })), condition.field);
    field.addEventListener('change', () => {
      const wasCurrency = condition.field === 'currency';
      condition.field = field.value;
      if (field.value === 'currency') { condition.op = '=='; condition.value = currencies[0] || ''; }
      else if (wasCurrency) { condition.op = '>='; condition.value = ''; }
      renderFilterRows({ node: condition, role: 'field' });
      refreshRanking();
    });
    const isCurrency = condition.field === 'currency';
    const op = filterSelect('op', t('home-filter-operator'), (isCurrency ? ['==', '!='] : FILTER_NUMBER_OPS)
      .map(value => ({ value, text: OP_LABELS[value] })), condition.op);
    op.addEventListener('change', () => { condition.op = op.value; refreshRanking(); });
    let value;
    if (isCurrency) {
      value = filterSelect('value', t('home-filter-value'), currencies.map(code => ({ value: code, text: code })), condition.value);
      value.addEventListener('change', () => { condition.value = value.value; refreshRanking(); });
    } else {
      value = document.createElement('input');
      value.type = 'text';
      value.inputMode = 'decimal';
      value.maxLength = 64;
      value.dataset.filterRole = 'value';
      value.placeholder = t('home-filter-placeholder');
      value.setAttribute('aria-label', t('home-filter-value'));
      value.value = condition.value;
      value.addEventListener('input', () => {
        condition.value = value.value;
        markFilterValue(value, condition);
        refreshRanking();
      });
      markFilterValue(value, condition);
    }
    const remove = filterButton('remove', '×', t('home-filter-remove'), () => removeItem(condition));
    remove.className = 'advanced-filter-remove';
    item.append(selectBox(condition), joinControl(condition, first), field, op, value, remove);
    if (focus?.node === condition) focus.element = [field, op, value, remove].find(control => control.dataset.filterRole === focus.role);
    return item;
  }

  function groupRow(group, first, focus) {
    const item = document.createElement('li');
    item.className = 'advanced-filter-group';
    item.setAttribute('aria-label', t('home-filter-group'));
    const head = document.createElement('div');
    head.className = 'advanced-filter-group-head';
    const open = document.createElement('span');
    open.className = 'advanced-filter-paren';
    open.setAttribute('aria-hidden', 'true');
    open.textContent = '(';
    const add = filterButton('group-add', t('home-filter-group-add'), '', () => addFilter(group.items));
    const unwrap = filterButton('unwrap', t('home-filter-unwrap'), '', () => unwrapGroup(group));
    const remove = filterButton('remove', '×', t('home-filter-group-remove'), () => removeItem(group));
    add.className = unwrap.className = 'advanced-filter-group-action';
    remove.className = 'advanced-filter-remove';
    head.append(selectBox(group), joinControl(group, first), open, add, unwrap, remove);
    const list = document.createElement('ol');
    list.className = 'advanced-filter-rows';
    renderItems(group.items, list, focus);
    const close = document.createElement('span');
    close.className = 'advanced-filter-paren advanced-filter-close';
    close.setAttribute('aria-hidden', 'true');
    close.textContent = ')';
    item.append(head, list, close);
    if (focus?.node === group) focus.element = [add, unwrap, remove].find(control => control.dataset.filterRole === focus.role);
    return item;
  }

  function renderItems(items, container, focus) {
    const fragment = document.createDocumentFragment();
    items.forEach((item, index) => fragment.append(isGroup(item) ? groupRow(item, !index, focus) : conditionRow(item, !index, focus)));
    container.replaceChildren(fragment);
  }

  // Rebuild every row from state; `focus` names the control to keep focused.
  function renderFilterRows(focus) {
    renderItems(filterConditions, filterRows, focus);
    renderWrapButton();
    (focus?.element || (focus?.add ? document.getElementById('advanced-filter-add') : null))?.focus?.();
  }

  function renderWrapButton() {
    const { items, parent } = selection();
    wrapButton.textContent = items.length ? t('home-filter-wrap-selected', { count: items.length }) : t('home-filter-wrap-all');
    wrapButton.disabled = items.length ? !parent : !filterConditions.length;
    wrapButton.title = items.length && !parent ? t('home-filter-wrap-mixed') : '';
  }

  function markFilterValue(input, condition) {
    input.setAttribute('aria-invalid', String(condition.value.trim() !== '' && filterNumber(condition.value) === null));
  }

  function addFilter(items = filterConditions) {
    const condition = { join: 'and', field: 'pnl', op: '>=', value: '' };
    items.push(condition);
    renderFilterRows({ node: condition, role: 'value' });
    refreshRanking();
  }

  // Remove a condition or a whole group; a group left empty disappears too.
  function removeItem(target) {
    const parent = parentOf(target);
    const index = parent.indexOf(target);
    parent.splice(index, 1);
    selectedItems.delete(target);
    let focus = parent[Math.min(index, parent.length - 1)];
    if (!parent.length && parent !== filterConditions) {
      const owner = findGroup(parent);
      return removeItem(owner);
    }
    renderFilterRows(focus ? { node: focus, role: 'remove' } : { add: true });
    refreshRanking();
  }

  function findGroup(items, list = filterConditions) {
    for (const item of list) {
      if (!isGroup(item)) continue;
      if (item.items === items) return item;
      const found = findGroup(items, item.items);
      if (found) return found;
    }
    return null;
  }

  // Wrap the selection (or everything) in parentheses at the first item's place.
  function wrapSelection() {
    const { items, parent } = selection();
    const list = items.length ? parent : filterConditions;
    if (!list || !list.length) return;
    const chosen = items.length ? list.filter(item => selectedItems.has(item)) : list.slice();
    const at = list.indexOf(chosen[0]);
    const group = { join: chosen[0].join, items: chosen };
    for (const item of chosen) list.splice(list.indexOf(item), 1);
    list.splice(at, 0, group);
    selectedItems.clear();
    renderFilterRows({ node: group, role: 'unwrap' });
    refreshRanking();
  }

  function unwrapGroup(group) {
    const parent = parentOf(group);
    const index = parent.indexOf(group);
    if (group.items.length) group.items[0].join = group.join;
    parent.splice(index, 1, ...group.items);
    selectedItems.delete(group);
    renderFilterRows(group.items.length ? { node: group.items[0], role: 'remove' } : { add: true });
    refreshRanking();
  }

  function renderFilterStatus() {
    const { applied, ignored, shown, total } = filterResult;
    filterCount.hidden = !applied;
    filterCount.textContent = applied ? t('home-filter-active', { count: applied }) : '';
    const parts = [];
    if (applied) parts.push(t('home-filter-status', { shown, total }));
    if (ignored) parts.push(t('home-filter-ignored', { count: ignored }));
    if (!filterConditions.length) parts.push(t('home-filter-empty'));
    filterStatus.textContent = parts.join(' ');
  }

  document.getElementById('advanced-filter-add').addEventListener('click', () => addFilter());
  wrapButton.addEventListener('click', wrapSelection);
  document.getElementById('advanced-filter-clear').addEventListener('click', () => {
    filterConditions.length = 0;
    selectedItems.clear();
    renderFilterRows();
    refreshRanking();
  });

  function textCell(row, text, className = '') {
    const cell = document.createElement('td');
    cell.textContent = text;
    cell.className = className;
    row.append(cell);
    return cell;
  }

  // The interval covers the same sessions as the row's BB: one currency only when
  // the scope is limited to it, otherwise every currency. With session history it is
  // in the chosen currency; the redacted page only has the BB bounds.
  let moneyIntervals = null;
  function intervalCell(row, playerId) {
    const only = currency.value && scope.value === 'selected' ? currency.value : '';
    const interval = moneyIntervals ? moneyIntervals.get(playerId) : intervals.get(`${only}\u0000${playerId}`);
    if (!interval) return textCell(row, t('common-bb-interval-few'), 'bb-interval interval-few');
    const verdict = interval.low > 0 ? 'winner' : interval.high < 0 ? 'loser' : 'unclear';
    const tone = { winner: 'gain', loser: 'loss', unclear: 'interval-unclear' }[verdict];
    const cell = textCell(row, `${ratio(interval.low)} ~ ${ratio(interval.high)}`, `bb-interval ${tone}`);
    cell.title = t(`common-bb-interval-${verdict}`);
    return cell;
  }

  function filtered(rows) {
    return player.value ? rows.filter(row => row.player_id === player.value) : rows;
  }

  function renderRows(rows) {
    const before = rowPositions();
    const existing = new Map(Array.from(body.children, row => [row.dataset.player, row]));
    const bbOnly = !currency.value;
    const ratios = ratioText(currency.value);
    const fragment = document.createDocumentFragment();
    const base = filtered(rows);
    const result = advancedFilter(base, filterConditions, { money: !!currency.value, stats });
    filterResult = { applied: result.applied, ignored: result.ignored, shown: result.rows.length, total: base.length };
    for (const record of result.rows) {
      const row = existing.get(record.player_id) || document.createElement('tr');
      row.dataset.player = record.player_id;
      row.dataset.rank = String(record.rank);
      row.setAttribute('data-row', '');
      row.replaceChildren();
      textCell(row, i18n.number(record.rank), 'rank');
      const nameCell = textCell(row, record.player_name, 'player');
      if (profile) {
        const button = document.createElement('button');
        button.className = 'player-profile-trigger';
        button.textContent = record.player_name;
        profile.bind(button, record.player_id);
        nameCell.replaceChildren(button);
      }
      if (!bbOnly) textCell(row, record.currency, 'currency-cell');
      textCell(row, i18n.number(record.sessions));
      textCell(row, duration(record.played_minutes));
      const bbTone = record.pnl_bb < 0 ? 'loss' : 'gain';
      if (bbOnly) {
        textCell(row, ratio(record.pnl_bb), bbTone);
        textCell(row, ratio(record.pnl_bb * 60 / record.played_minutes), bbTone);
      } else {
        const tone = record.amount < 0n ? 'loss' : 'gain';
        textCell(row, i18n.number(sign(scope.value === 'converted' ? amountText(record) : record.pnl)), tone);
        textCell(row, ratio(record.pnl_bb), bbTone);
        textCell(row, i18n.number(sign(hourlyText(record))), tone);
        textCell(row, ratio(record.pnl_bb * 60 / record.played_minutes), bbTone);
      }
      intervalCell(row, record.player_id);
      if (ratios) textCell(row, record.win_loss === null ? ratios.none : i18n.number(record.win_loss.toFixed(2)), record.win_loss === null && publishedRatios ? 'bb-interval interval-few' : '');
      if (profile) {
        if (!bbOnly) textCell(row, i18n.number(scope.value === 'converted' ? fixedFraction(record.drawdown, RATE_ONE) : String(record.drawdown / RATE_ONE)), record.drawdown > 0n ? 'loss' : '');
        textCell(row, i18n.number(record.bb_drawdown.toFixed(2)), record.bb_drawdown > 0 ? 'loss' : '');
      }
      fragment.append(row);
    }
    body.replaceChildren(fragment);
    return before;
  }

  function renderPodium(rows) {
    const bbOnly = !currency.value;
    const unit = currency.value || 'BB';
    // 取 rank <= 3 处理并列（rank 1, 1, 2, 3 → 冠军并列共用一张卡，共 3 张卡）
    const podium = rows.filter(row => row.rank <= 3);
    const places = [];
    for (const row of podium) {
      const last = places[places.length - 1];
      if (last && last[0].rank === row.rank) last.push(row); else places.push([row]);
    }
    const fragment = document.createDocumentFragment();

    function profitOf(row) {
      if (bbOnly) {
        return {
          value: ratio(row.pnl_bb),
          hourly: ratio(row.pnl_bb * 60 / row.played_minutes),
          tone: row.pnl_bb < 0 ? 'loss' : 'gain',
        };
      }
      const displayPnl = scope.value === 'converted' ? amountText(row) : row.pnl;
      return {
        value: i18n.number(sign(displayPnl)),
        hourly: i18n.number(sign(hourlyText(row))),
        tone: row.amount < 0n ? 'loss' : 'gain',
      };
    }

    // mvp-identity 内的名字（有 profile 时是按钮）
    function nameOf(row) {
      const name = document.createElement('strong');
      name.className = 'mvp-name';
      if (profile) {
        const btn = document.createElement('button');
        btn.className = 'player-profile-trigger';
        btn.textContent = row.player_name;
        profile.bind(btn, row.player_id);
        name.append(btn);
      } else {
        name.textContent = row.player_name;
      }
      return name;
    }

    // mvp-details（场次 + 时长 + BB/hr）
    function detailsOf(row) {
      const details = document.createElement('div');
      details.className = 'mvp-details';
      for (const text of [
        t('home-podium-details', { count: row.sessions, duration: duration(row.played_minutes) }),
        t('home-podium-hourly', { value: profitOf(row).hourly }),
      ]) {
        const line = document.createElement('span');
        line.textContent = text;
        details.append(line);
      }
      return details;
    }

    for (const place of places) {
      const [row] = place;
      const tied = place.length > 1;
      const key = tied
        ? row.rank === 1 ? 'home-podium-tied-first'
          : row.rank === 2 ? 'home-podium-tied-second'
          : 'home-podium-tied-third'
        : row.rank === 1 ? 'home-podium-first'
          : row.rank === 2 ? 'home-podium-second'
          : 'home-podium-third';
      const article = document.createElement('article');
      article.className = `mvp-card${tied ? ' mvp-tied' : ''} podium-${row.rank}`;
      if (!tied) article.dataset.mvpPlayer = row.player_id;
      article.dataset.mvpRank = String(row.rank);

      // mvp-currency 行（♛ + 冠军/亚军文案）
      const cur = document.createElement('div');
      cur.className = 'mvp-currency';
      cur.innerHTML = `<span aria-hidden="true">♛</span> ${t(key)}`;
      article.append(cur);

      // mvp-profit（主指标；并列玩家数值相同，只显示一次）
      const shared = profitOf(row);
      const profit = document.createElement('div');
      profit.className = `mvp-profit ${shared.tone}`;
      profit.innerHTML = `${shared.value} <span>${unit}</span>`;

      if (tied) {
        // 并列：一张卡，每位玩家一行（名字 + 各自场次/时长/时薪），各自点开 profile。
        article.append(profit);
        const list = document.createElement('ul');
        list.className = 'mvp-tied-list';
        for (const player of place) {
          const item = document.createElement('li');
          item.className = 'mvp-tied-player';
          item.dataset.mvpPlayer = player.player_id;
          item.dataset.mvpRank = String(player.rank);
          item.append(nameOf(player), detailsOf(player));
          list.append(item);
        }
        article.append(list);
        fragment.append(article);
        continue;
      }

      const identity = document.createElement('div');
      identity.className = 'mvp-identity';
      const name = nameOf(row);
      identity.append(name);
      article.append(identity);

      // 点整张卡 = 触发内部 profile trigger。
      // 按钮自身已有 click handler 会打开 profile；点卡面其他区域时
      // 代理触发按钮 click。需跳过按钮自身冒泡上来的事件，避免重复 toggle。
      if (profile) {
        const triggerButton = (name.children || [])[0] || name.querySelector?.('[data-profile-player]');
        article.addEventListener?.('click', (e) => {
          if (!triggerButton) return;
          if (e.target && (e.target === triggerButton || triggerButton.contains?.(e.target))) return;
          triggerButton.click?.();                       // 真实 DOM
          triggerButton.trigger?.('click');               // 测试 mock
        });
      }

      article.append(profit, detailsOf(row));
      fragment.append(article);
    }

    // 空态
    if (!podium.length) {
      const empty = document.createElement('div');
      empty.className = 'mvp-empty';
      empty.textContent = t('home-mvp-empty');
      fragment.append(empty);
    }

    const grid = document.getElementById('mvp-display');
    grid.replaceChildren(fragment);

    // label 行的单位文字也跟着走
    const label = document.getElementById('mvp-label');
    if (label) label.textContent = `TOP THREE · PNL IN ${unit}`;
  }

  function refreshRanking() {
    const target = currency.value;
    const selectedOnly = target && scope.value === 'selected';
    const rates = ratesByTarget.get(target) || {};
    const byDrawdown = DRAWDOWN_SORTS.includes(sort.value);
    const result = selectRanking(stats, target, scope.value, rates, byDrawdown ? defaultSort(target) : sort.value);
    moneyIntervals = profile && target ? profile.hourlyIntervals(target, scope.value, rates, intervalData.min_sessions) : null;
    if (profile && result.rows.length) {
      const drawdowns = profile.drawdowns(target, scope.value, rates);
      for (const row of result.rows) {
        const own = drawdowns.get(row.player_id);
        row.bb_drawdown = own?.bb ?? 0;
        row.drawdown = own?.amount ?? 0n;
      }
    }
    const ratios = publishedRatios || profile?.winLossRatios(target, scope.value, rates);
    if (ratios) for (const row of result.rows) row.win_loss = ratios.get(row.player_id) ?? null;
    resultRows = result.rows;
    currentRows = byDrawdown ? drawdownRanking(resultRows, sort.value) : resultRows;
    for (const input of rateFields.querySelectorAll('input')) {
      let message = '';
      try { parseRate(input.value); } catch (error) { message = t(error.message, { digits: RATE_DIGITS }); }
      input.setCustomValidity(message);
      input.setAttribute('aria-invalid', String(!!message));
    }
    const before = renderRows(currentRows);
    const empty = document.getElementById('stats-empty');
    empty.hidden = !!body.children.length;
    empty.textContent = t(result.missing.length ? 'home-rates-pending' : 'common-empty');
    status.textContent = !target || selectedOnly ? '' : result.missing.length
      ? t('home-rate-status-missing', { sources: i18n.list(result.missing), target })
      : t('home-rate-status-ready', { target, sort: sort.options[sort.selectedIndex].text });
    status.classList.toggle('pending', result.missing.length > 0);
    document.getElementById('ranking-description').textContent = selectedOnly
      ? t('home-description-selected', { unit: target })
      : target
      ? t('home-description-converted', { unit: target })
      : t('home-description-bb');
    document.getElementById('pnl-heading').textContent = t('common-pnl-unit', { unit: target || 'BB' });
    document.getElementById('hourly-heading').textContent = t('common-hourly', { unit: target || 'BB' });
    for (const [id, unit, shown] of [['drawdown-heading', target, target], ['bb-drawdown-heading', 'BB', true]]) {
      const heading = document.getElementById(id);
      heading.hidden = !profile || !shown;
      heading.textContent = heading.hidden ? '' : t('common-drawdown-unit', { unit });
    }
    const ratioHeading = document.getElementById('win-loss-heading');
    const ratioWords = ratioText(target);
    ratioHeading.hidden = !ratioWords;
    ratioHeading.textContent = ratioWords?.label || '';
    ratioHeading.title = ratioWords?.note || '';
    for (const id of ['currency-heading', 'bb-heading', 'bb-hourly-heading']) {
      document.getElementById(id).hidden = !target;
    }
    document.getElementById('stats-table').classList.toggle('bb-only', !target);
    document.getElementById('ranking-note').textContent = selectedOnly
      ? t('home-note-selected', { unit: target })
      : target
      ? t('home-note-converted')
      : t('home-note-bb');
    const intervalUnit = moneyIntervals ? target : 'BB';
    const intervalNote = t('common-bb-interval-note', { unit: intervalUnit, min: intervalData.min_sessions });
    const intervalHeading = document.getElementById('bb-interval-heading');
    intervalHeading.textContent = t('common-interval-unit', { unit: intervalUnit });
    intervalHeading.title = intervalNote;
    document.getElementById('ranking-note').textContent += ` ${intervalNote}`;
    if (ratioWords) document.getElementById('ranking-note').textContent += ` ${ratioWords.note}`;
    if (profile) document.getElementById('ranking-note').textContent += ` ${t('home-note-drawdown')}`;
    renderFilterStatus();
    writeViewHash(encodeView(currentView()));
    animateRows(before);
    profile?.refresh();
    renderPodium(filtered(resultRows));
  }

  function renderRateFields() {
    const target = currency.value;
    const convert = target && scope.value === 'converted';
    for (const option of sort.options) {
      option.disabled = !target && ['pnl', 'hourly', 'drawdown'].includes(option.value);
    }
    if (!target && sort.selectedOptions[0].disabled) sort.value = { hourly: 'bb_hourly', drawdown: 'bb_drawdown' }[sort.value] || 'bb';
    scope.disabled = !target;
    rateFields.replaceChildren();
    ratePanel.hidden = !convert;
    if (convert) {
      if (!ratesByTarget.has(target)) ratesByTarget.set(target, Object.create(null));
      const values = ratesByTarget.get(target);
      for (const source of currencies.filter(source => source !== target)) {
        const label = document.createElement('label');
        label.className = 'exchange-field';
        label.append(document.createTextNode(t('common-rate-prefix', { source }) + ' '));
        const input = document.createElement('input');
        input.type = 'text';
        input.inputMode = 'decimal';
        input.maxLength = 64;
        input.placeholder = t('common-rate-placeholder');
        input.setAttribute('aria-label', t('common-rate-label', { source, target }));
        input.setAttribute('aria-describedby', 'exchange-help exchange-status');
        input.value = values[source] || '';
        input.addEventListener('input', () => { values[source] = input.value; refreshRanking(); });
        label.append(input, document.createTextNode(` ${target}`));
        rateFields.append(label);
      }
      if (!rateFields.children.length) rateFields.textContent = t('common-rate-only', { target });
    }
    // Field labels follow the display unit (currency or BB) and language.
    renderFilterRows();
    refreshRanking();
  }

  // The view lives in the hash: `#view=…` here, or `#/index.html#view=…` inside the
  // single-file shell, which owns the top-level hash and exposes it to this frame.
  const VIEW_PREFIX = 'view=';
  const players = [...new Set(stats.map(stat => stat.player_id))];
  const shell = (() => {
    try { return root.parent && root.parent !== root ? root.parent.PokerStandaloneView || null : null; } catch { return null; }
  })();

  function currentView() {
    return { currency: currency.value, scope: scope.value, sort: sort.value, player: player.value,
      rates: ratesByTarget.get(currency.value) || {}, filter: filterConditions };
  }

  function readViewHash() {
    const hash = shell ? shell.read() : String(root.location?.hash || '').replace(/^#/, '');
    return hash.startsWith(VIEW_PREFIX) ? hash.slice(VIEW_PREFIX.length) : '';
  }

  function writeViewHash(text) {
    const anchor = text ? VIEW_PREFIX + text : '';
    if (shell) { shell.write(anchor); return; }
    const { location, history } = root;
    if (!location || !history?.replaceState) return;
    const current = String(location.hash || '').replace(/^#/, '');
    // Leave unrelated anchors alone when the view is the default one.
    if (current === anchor || (!anchor && !current.startsWith(VIEW_PREFIX))) return;
    try { history.replaceState(history.state, '', anchor ? `#${anchor}` : `${location.pathname}${location.search}`); } catch { /* unsupported URL */ }
  }

  // A missing or unusable view means the defaults, so a link always shows the same table.
  function applyView() {
    const view = decodeView(readViewHash(), { currencies, players })
      || { currency: '', scope: 'converted', sort: 'bb', player: '', rates: Object.create(null), filter: [] };
    currency.value = view.currency;
    scope.value = view.scope;
    // A drawdown link opened where there is no history falls back to the usual order.
    sort.value = !profile && DRAWDOWN_SORTS.includes(view.sort) ? defaultSort(view.currency) : view.sort;
    player.value = view.player;
    if (view.currency && view.scope === 'converted') ratesByTarget.set(view.currency, view.rates);
    filterConditions.splice(0, filterConditions.length, ...view.filter);
    selectedItems.clear();
    // Show a shared filter instead of hiding it in a collapsed panel.
    const panel = document.getElementById('advanced-filter');
    if (panel && view.filter.length) panel.open = true;
    renderRateFields();
  }

  currency.addEventListener('change', () => {
    sort.value = currency.value ? 'pnl' : 'bb';
    renderRateFields();
  });
  root.addEventListener?.('hashchange', applyView);
  root.addEventListener?.('poker:viewchange', applyView);
  scope.addEventListener('change', renderRateFields);
  player.addEventListener('change', refreshRanking);
  sort.addEventListener('change', refreshRanking);
  const time = document.getElementById('generated-at');
  // The redacted page has no build time to show.
  const refreshTime = () => { if (time) time.textContent = i18n.dateTime(time.dataset.timestamp); };
  refreshTime();
  i18n.subscribe(() => { renderRateFields(); refreshTime(); });
  applyView();

  // Ranking poster download
  posterBtn?.addEventListener('click', async () => {
    if (!resultRows.length) return;
    const poster = root.PokerRankingPoster;
    if (!poster) return;
    const target = currency.value;
    const context = {
      target,
      scope: scope.value,
      rates: ratesByTarget.get(target) || {},
      ratio: ratioText(target),
    };
    const converted = target && scope.value === 'converted';
    const posterRows = resultRows.map(row => {
      const out = {
        rank: row.rank,
        player_id: row.player_id,
        player_name: row.player_name,
        sessions: row.sessions,
        played_minutes: row.played_minutes,
        pnl_bb: row.pnl_bb,
      };
      out.win_loss = row.win_loss;
      if (!target) return out; // BB mode — no amount/hourly
      // Use display values matching what's rendered in the table.
      // amountText / hourlyText already carry the sign via fixedFraction.
      out.amount = row.amount;
      out.amountText = amountText(row);
      out.hourlyText = hourlyText(row);
      return out;
    });
    const data = poster.model({ rows: posterRows, context, i18n });
    posterBtn.disabled = true;
    try {
      const { blob, filename } = await poster.download(data, i18n);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } finally {
      posterBtn.disabled = false;
    }
  });
})(globalThis);
