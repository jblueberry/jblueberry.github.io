// Client-side session JSON builder. No HTTP writes — builds JSON to copy
// matching data/README.md schema exactly.

((root) => {
  'use strict';

  // Exact minimum transfers are found by splitting players into the most zero-sum
  // groups (each group of k players then needs k - 1 transfers). The subset search
  // is exponential, so larger tables fall back to one group (at most n - 1).
  // Inside a group every loser pays exactly once and only the biggest winner pays
  // anything on, which keeps each group at k - 1 transfers. Among equally short
  // splits, the one that puts this extra work on the bigger winners is used.
  const EXACT_LIMIT = 16;
  // Names show in capitals (`display_name` in src/model.rs); inputs and the JSON keep what was entered.
  const shown = (name) => String(name).toUpperCase();
  const byPlayer = (a, b) => (a.player < b.player ? -1 : a.player > b.player ? 1 : 0);
  // Biggest amount first, so winners by rank and then losers from the smallest loss.
  const byAmount = (a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : byPlayer(a, b));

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
    // Items are ranked, so the lowest bit is the biggest winner left. Give that
    // winner the group with the most other winners, then the next one, and so on.
    const plans = new Map([[0, { groups: [], extra: [] }]]);
    const winners = mask => { let count = 0; for (; mask && items[31 - Math.clz32(mask & -mask)].amount > 0n; mask &= mask - 1) count += 1; return count; };
    const heavier = (a, b) => { const index = a.findIndex((value, at) => value !== b[at]); return index >= 0 && a[index] > b[index]; };
    function plan(mask) {
      if (plans.has(mask)) return plans.get(mask);
      const top = mask & -mask, others = mask ^ top;
      let chosen = null;
      for (let rest = others; ; rest = (rest - 1) & others) {
        // `rest` stays for later groups; the biggest winner's group is everything else.
        if (sums[rest] === 0n && best[rest] === best[mask] - 1) {
          const extra = new Array(items.length).fill(0), after = plan(rest);
          after.extra.forEach((value, at) => { extra[at] = value; });
          extra[31 - Math.clz32(top)] = winners(mask ^ rest) - 1;
          if (!chosen || heavier(extra, chosen.extra)) chosen = { groups: [mask ^ rest, ...after.groups], extra };
        }
        if (!rest) break;
      }
      plans.set(mask, chosen);
      return chosen;
    }
    return plan(full).groups.map(mask => items.filter((_, index) => mask & (1 << index)));
  }

  // Losers (largest first) each pay their whole debt to a smaller winner whose win
  // still has room for it, otherwise to the biggest winner, who then pays the
  // smaller winners whatever they still lack.
  function loserOnceTransfers(group) {
    const [top, ...others] = group.filter(item => item.amount > 0n).sort(byAmount).map(item => ({ ...item }));
    const losers = group.filter(item => item.amount < 0n).sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : byPlayer(a, b)));
    const payments = losers.map(loser => {
      const amount = -loser.amount;
      // The tightest fit leaves the most room for the next losers.
      const winner = others.filter(item => item.amount >= amount).at(-1) || top;
      winner.amount -= amount;
      others.sort(byAmount);
      return { from: loser.player, to: winner.player, amount };
    });
    const forwards = others.filter(item => item.amount > 0n).map(item => ({ from: top.player, to: item.player, amount: item.amount }));
    return { payments, forwards };
  }

  /** Settle one session: `net` is the recorded sum; `transfers` is null unless it is zero. */
  function settle(results) {
    const balances = results.map(({ player, pnl }) => ({ player, amount: BigInt(pnl) }));
    const net = balances.reduce((sum, item) => sum + item.amount, 0n);
    if (net !== 0n) return { net, transfers: null };
    const active = balances.filter(item => item.amount !== 0n).sort(byAmount);
    if (!active.length) return { net, transfers: [] };
    const groups = active.length <= EXACT_LIMIT ? zeroSumGroups(active) : [active];
    const settled = groups.map(loserOnceTransfers);
    const sorted = list => list.sort((a, b) => byPlayer({ player: a.from }, { player: b.from }) || byPlayer({ player: a.to }, { player: b.to }));
    // Losers' single payments come first, then what the biggest winners pay on.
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


  // --- checking a sheet ---
  // Pure, so every error state can be tested without a page. A message is
  // { id, args }: the page translates it when it draws, so switching language
  // redraws the same errors in the new language.
  const msg = (id, args) => (args ? { id, args } : { id });
  const positive = (s) => /^\d+$/.test(s) && Number(s) > 0;
  const atLeastZero = (s) => /^\d+$/.test(s);
  const MAX_BUYINS = 4294967295n;

  function checkSheet(sheet) {
    const text = (value) => (typeof value === 'string' ? value.trim() : '');
    const timed = sheet.timed === true;
    const freePlayers = sheet.freePlayers === true;
    const roster = sheet.roster || [];
    const meta = {};

    const date = text(sheet.date);
    const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    let day = null;
    if (parts) {
      const [y, mo, d] = parts.slice(1).map(Number);
      const candidate = new Date(y, mo - 1, d);
      if (candidate.getFullYear() === y && candidate.getMonth() === mo - 1 && candidate.getDate() === d) day = candidate;
    }
    if (!day) meta.date = msg('record-error-date');
    const currency = text(sheet.currency);
    if (!/^[A-Z]{3}$/.test(currency)) meta.currency = msg('record-error-currency');
    const sb = text(sheet.sb);
    const bb = text(sheet.bb);
    if (!positive(sb)) meta.small_blind = msg('record-error-blind-positive');
    else if (!positive(bb)) meta.big_blind = msg('record-error-blind-positive');
    else if (Number(sb) > Number(bb)) meta.big_blind = msg('record-error-blind-order');
    // PnL comes from buy-ins, so their size is required; it goes into the JSON as buyin_bb.
    const buyinBb = text(sheet.buyinBb);
    if (!positive(buyinBb) || BigInt(buyinBb) > BigInt(Number.MAX_SAFE_INTEGER)) meta.buyin_bb = msg('record-error-buyin-bb');

    const seen = new Set();
    const limit = BigInt(Number.MAX_SAFE_INTEGER);
    const rows = (sheet.rows || []).map((row) => {
      const player = text(row.player);
      const minutes = text(row.minutes);
      const buyins = text(row.buyins);
      const cashout = text(row.cashout);
      const errors = [];
      if (!player) errors.push(msg(freePlayers ? 'record-error-player-name-missing' : 'record-error-player-missing'));
      else if (!freePlayers && !roster.includes(player)) errors.push(msg('record-error-player-unknown', { id: player }));
      const key = playerKey(player);
      const duplicate = Boolean(key) && seen.has(key);
      if (key) seen.add(key);
      // A typed repeat is flagged beside the name as it is typed, not in the row's message.
      if (duplicate && !freePlayers) errors.push(msg('record-error-player-dup'));
      if (timed && !positive(minutes)) errors.push(msg('record-error-minutes'));
      // The record keeps each count as a 32-bit unsigned integer.
      if (!atLeastZero(buyins) || BigInt(buyins) > MAX_BUYINS) errors.push(msg('record-error-buyins'));
      if (!atLeastZero(cashout)) errors.push(msg('record-error-cashout'));
      // A missing buy-in size or big blind is reported once, on the session fields.
      const computed = buyinPnl({ buyins, cashout, buyinBb, bigBlind: bb });
      if (computed && (computed.pnl > limit || computed.pnl < -limit)) errors.push(msg('record-error-pnl'));
      let result = null;
      if (!errors.length && !duplicate && computed) {
        result = { player };
        if (timed) result.played_minutes = Number(minutes);
        result.buyins = Number(buyins);
        result.pnl = Number(computed.pnl);
      }
      return { errors, duplicate, result };
    });

    const results = rows.filter((row) => row.result).map((row) => row.result);
    const rowsOk = rows.length > 0 && results.length === rows.length;
    // Every session record needs played minutes: no time, no JSON.
    const ready = timed && rowsOk && Object.keys(meta).length === 0;
    let session = null;
    let net = 0;
    if (ready) {
      const weekday = day.toLocaleDateString('en', { weekday: 'long' }).toLowerCase();
      session = { schema_version: 1, id: `${date}-${weekday}`, date, currency, small_blind: Number(sb), big_blind: Number(bb), buyin_bb: Number(buyinBb), results };
      net = results.reduce((sum, result) => sum + result.pnl, 0);
    }
    return { meta, rows, results, rowsOk, timed, ready, session, net };
  }

  // When errors show. Nothing is red while a sheet is being filled in. The
  // first "validate" (or copy) turns errors on; from then on they follow every
  // edit, so a fixed field clears at once and a newly broken one shows at once.
  // Only "new session" and a fresh page load turn them off again.
  const ERROR_EVENTS = {
    validate: true, copy: true, reset: false, load: false,
    edit: null, add: null, remove: null, language: null,
  };
  function errorsShown(shown, event) {
    if (!Object.hasOwn(ERROR_EVENTS, event)) throw new Error(`unknown score sheet event: ${event}`);
    return ERROR_EVENTS[event] ?? shown;
  }

  // Everything the page draws about errors, from whether they show and the check.
  // A typed duplicate name is flagged beside the name at all times.
  function errorView(shown, check, freePlayers = false) {
    let status = null;
    if (shown && check.ready) {
      status = check.net !== 0
        ? { ...msg('record-status-net', { value: String(check.net), unit: check.session.currency }), tone: 'warn' }
        : { ...msg('record-status-ok'), tone: 'ok' };
    } else if (shown) {
      status = { ...msg(check.timed ? 'record-status-has-errors' : 'record-error-time-off'), tone: 'error' };
    }
    return {
      meta: shown ? check.meta : {},
      rows: check.rows.map((row) => ({
        messages: shown ? row.errors : [],
        duplicateHint: freePlayers && row.duplicate,
      })),
      status,
      json: shown ? check.session : null,
      copyable: check.ready,
    };
  }

  // --- shareable link: the sheet packed into a few bytes, base64url in the URL hash ---
  // Short and not readable at a glance, but not encrypted: anyone can unpack a link.
  // Bytes: version and play-time flag, date, currency, blinds, buy-in size, then each
  // row's player, buy-ins, cash-out (and minutes while timed), and a check byte that
  // catches cut or altered links. Values come back as typed, so an unfinished sheet
  // travels too; PnL is always derived and never sent.
  const SHEET_LIMITS = { text: 16384, rows: 60, value: 64 };
  const SHEET_VERSION = 0x10, SHEET_TIMED = 1;
  const DAY_ZERO = Date.UTC(2000, 0, 1), DAY = 86400000;
  const checkByte = (bytes) => bytes.reduce((sum, byte) => (sum * 31 + byte) % 251, 7);

  // Each kind turns its usual texts into a small number, and back.
  const plainNumber = {
    pack: (text) => (/^(?:0|[1-9]\d{0,14})$/.test(text) ? Number(text) : null),
    unpack: String,
  };
  const dayNumber = {
    pack(text) {
      const days = /^\d{4}-\d\d-\d\d$/.test(text) ? (Date.parse(`${text}T00:00:00Z`) - DAY_ZERO) / DAY : NaN;
      return days >= 0 && dayNumber.unpack(days) === text ? days : null;
    },
    unpack: (days) => new Date(DAY_ZERO + days * DAY).toISOString().slice(0, 10),
  };
  const currencyNumber = {
    pack: (text) => (/^[A-Z]{3}$/.test(text) ? [...text].reduce((sum, c) => sum * 26 + c.charCodeAt(0) - 65, 0) : null),
    unpack: (code) => String.fromCharCode(...[676, 26, 1].map((unit) => 65 + Math.floor(code / unit) % 26)),
  };

  function encodeSheet(sheet) {
    const bytes = [SHEET_VERSION | (sheet.timed ? SHEET_TIMED : 0)];
    const number = (value) => {
      for (; value > 127; value = Math.floor(value / 128)) bytes.push(value % 128 + 128);
      bytes.push(value);
    };
    const string = (text) => {
      const encoded = new TextEncoder().encode(text);
      number(encoded.length);
      bytes.push(...encoded);
    };
    // Zero announces a text the kind cannot shorten, such as an empty or invalid field.
    const field = (text, kind) => {
      const value = kind.pack(text);
      number(value === null ? 0 : value + 1);
      if (value === null) string(text);
    };
    field(sheet.date, dayNumber);
    field(sheet.currency, currencyNumber);
    for (const text of [sheet.sb, sheet.bb, sheet.buyinBb]) field(text, plainNumber);
    for (const row of sheet.rows) {
      string(row.player);
      for (const text of [row.buyins, row.cashout, ...(sheet.timed ? [row.minutes] : [])]) field(text, plainNumber);
    }
    bytes.push(checkByte(bytes));
    const text = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    // Never hand out a link that decodeSheet would refuse.
    return sheet.rows.length <= SHEET_LIMITS.rows && text.length <= SHEET_LIMITS.text ? text : '';
  }

  /** Restore a sheet from `encodeSheet` output; null when the text is not a sheet. */
  function decodeSheet(text) {
    if (typeof text !== 'string' || text.length > SHEET_LIMITS.text || !/^[\w-]+$/.test(text)) return null;
    try {
      const bytes = Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
      const check = bytes.pop();
      if (check !== checkByte(bytes) || (bytes[0] & ~SHEET_TIMED) !== SHEET_VERSION) return null;
      const timed = Boolean(bytes[0] & SHEET_TIMED);
      let at = 1;
      const number = () => {
        for (let value = 0, unit = 1; ; unit *= 128) {
          const byte = bytes[at++];
          value += (byte % 128) * unit;
          if (!Number.isSafeInteger(value)) throw new Error('Bad number');
          if (byte < 128) return value;
        }
      };
      const string = () => {
        const length = number();
        if (at + length > bytes.length) throw new Error('Cut text');
        const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes.slice(at, at += length)));
        if (value.length > SHEET_LIMITS.value) throw new Error('Long text');
        return value;
      };
      const field = (kind) => {
        const value = number();
        return value ? kind.unpack(value - 1) : string();
      };
      const sheet = { date: field(dayNumber), currency: field(currencyNumber),
        sb: field(plainNumber), bb: field(plainNumber), buyinBb: field(plainNumber), timed, rows: [] };
      while (at < bytes.length) {
        if (sheet.rows.length === SHEET_LIMITS.rows) return null;
        const player = string(), buyins = field(plainNumber), cashout = field(plainNumber);
        sheet.rows.push({ player, minutes: timed ? field(plainNumber) : '', buyins, cashout });
      }
      return sheet;
    } catch { return null; }
  }

  // --- result card: a JPG of the session for group chats ---
  // Needs a valid session header and every row valid, but never play time:
  // the card shows no minutes, so it works with "record play time" off.
  const cardReady = (check) => check.rowsOk && Object.keys(check.meta).length === 0;

  // value / divisor as an exact decimal with two places, halves away from zero.
  function ratio(value, divisor) {
    const negative = value < 0n;
    const hundredths = ((negative ? -value : value) * 200n + divisor) / (2n * divisor);
    const text = `${hundredths / 100n}.${String(hundredths % 100n).padStart(2, '0')}`;
    return negative && hundredths ? `-${text}` : text;
  }

  function cardModel(check, sheet, i18n) {
    if (!cardReady(check)) throw new Error('The sheet is not complete');
    const t = i18n.t;
    const field = (value) => String(value).trim();
    const currency = field(sheet.currency);
    const sb = BigInt(field(sheet.sb)), bb = BigInt(field(sheet.bb)), size = BigInt(field(sheet.buyinBb));
    const signed = (value) => (value > 0n ? `+${value}` : String(value));
    const signedDecimal = (text) => (!text.startsWith('-') && text !== '0.00' ? `+${text}` : text);
    const tone = (value) => (value > 0n ? 'gain' : value < 0n ? 'loss' : 'text');
    const rows = check.results.map((result) => {
      const pnl = BigInt(result.pnl), buyins = BigInt(result.buyins);
      return { player: result.player.trim(), buyins, pnl, cashout: pnl + buyins * size * bb };
    }).sort((a, b) => (b.pnl > a.pnl ? 1 : b.pnl < a.pnl ? -1 : playerKey(a.player) < playerKey(b.player) ? -1 : 1));
    const total = (key) => rows.reduce((sum, row) => sum + row[key], 0n);
    const net = total('pnl'), buyins = total('buyins');
    const { transfers } = settle(check.results);
    let settleNote;
    if (!transfers) settleNote = t('record-settle-unbalanced', { value: i18n.number(String(net)), unit: currency });
    else if (!transfers.length) settleNote = t('record-settle-even');
    else settleNote = t('record-settle-count', { count: transfers.length });
    return {
      date: field(sheet.date), currency,
      title: t('record-card-title'),
      dateLabel: i18n.date(field(sheet.date)),
      stakes: t('record-card-stakes', {
        currency, sb: i18n.number(String(sb)), bb: i18n.number(String(bb)),
        buyin: i18n.number(String(size)), amount: i18n.number(String(size * bb)),
      }),
      summary: t('record-card-summary', { players: rows.length, buyins: i18n.number(String(buyins)) }),
      resultsTitle: t('record-players-title'),
      columns: [t('common-player'), t('record-buyins'), t('record-cashout'), t('record-card-pnl')],
      rows: rows.map((row) => ({
        player: shown(row.player),
        buyins: `×${i18n.number(String(row.buyins))}`,
        cashout: i18n.number(String(row.cashout)),
        pnl: i18n.number(signed(row.pnl)),
        bb: `${i18n.number(signedDecimal(ratio(row.pnl, bb)))} BB`,
        tone: tone(row.pnl),
      })),
      total: {
        label: t('record-card-total'),
        buyins: `×${i18n.number(String(buyins))}`,
        cashout: i18n.number(String(total('cashout'))),
        pnl: i18n.number(signed(net)),
        tone: net === 0n ? 'text' : 'loss',
      },
      settleTitle: t('record-settle-title'),
      settleNote,
      settleWarn: !transfers,
      transfers: (transfers || []).map((transfer) => ({
        from: shown(transfer.from), to: shown(transfer.to),
        amount: `${i18n.number(String(transfer.amount))} ${currency}`,
      })),
    };
  }

  function cardFilename(card) {
    const slug = (value) => String(value).replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'session';
    return `poker-session-${slug(card.date)}-${slug(card.currency)}.jpg`;
  }

  function wrapText(ctx, text, width) {
    const lines = [];
    for (const paragraph of String(text).split('\n')) {
      let line = '';
      for (const character of paragraph) {
        if (line && ctx.measureText(line + character).width > width) {
          const space = line.lastIndexOf(' ');
          if (space > 0) { lines.push(line.slice(0, space)); line = line.slice(space + 1); } else { lines.push(line); line = ''; }
        }
        if (!line && character === ' ') continue;
        line += character;
      }
      lines.push(line);
    }
    return lines;
  }

  const CARD_COLORS = { background: '#f1eee6', surface: '#fffdf8', line: '#e2e4da', text: '#193c2d', muted: '#788479', gold: '#ac8c50', gain: '#246c50', loss: '#b75c50', cream: '#f7f4e9' };

  function renderCard(card, document) {
    const canvas = document.createElement('canvas');
    canvas.width = 1080; canvas.height = 1;
    let ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas is unavailable');
    // Japanese and Korean need their own CJK faces; Chinese fonts would draw kanji in Chinese forms.
    const lang = String(document?.documentElement?.lang || '');
    const cjk = /^ja\b/i.test(lang) ? '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Yu Gothic", Meiryo'
      : /^ko\b/i.test(lang) ? '"Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR"' : '"PingFang SC"';
    const font = (size, weight = 400) => `${weight} ${size}px -apple-system, BlinkMacSystemFont, "Segoe UI", ${cjk}, sans-serif`;
    const lines = (text, size, width, weight = 400) => { ctx.font = font(size, weight); return wrapText(ctx, text, width).length; };
    // Layout first, on a 1px canvas, then size the real one.
    const stakesTop = 232;
    const summaryTop = stakesTop + lines(card.stakes, 23, 936) * 32 + 4;
    const heroBottom = summaryTop + lines(card.summary, 21, 936) * 30 + 36;
    const tableTop = heroBottom + 22;
    const headerTop = tableTop + 26 + 32 + 20;
    const ROW = 86;
    const rowsTop = headerTop + 36;
    const totalTop = rowsTop + card.rows.length * ROW;
    const tableBottom = totalTop + ROW + 8;
    const settleTop = tableBottom + 22;
    const noteTop = settleTop + 26 + 32 + 10;
    const transfersTop = noteTop + lines(card.settleNote, 20, 936) * 28 + 14;
    const settleBottom = transfersTop + card.transfers.length * 58 + 22;
    canvas.height = settleBottom + 88;
    ctx = canvas.getContext('2d');
    ctx.textBaseline = 'top';

    const text = (value, x, y, size, width, color = CARD_COLORS.text, leading = size * 1.35, weight = 400) => {
      ctx.font = font(size, weight); ctx.fillStyle = color;
      for (const line of wrapText(ctx, value, width)) { ctx.fillText(line, x, y); y += leading; }
      return y;
    };
    // One line, shrunk (down to a floor) and then cut with an ellipsis to fit.
    const fitted = (value, size, width, weight, floor = Math.round(size * 0.7)) => {
      let current = size;
      ctx.font = font(current, weight);
      while (current > floor && ctx.measureText(value).width > width) { current -= 1; ctx.font = font(current, weight); }
      let shown = String(value);
      if (ctx.measureText(shown).width > width) {
        const characters = [...shown];
        while (characters.length > 1 && ctx.measureText(`${characters.join('')}…`).width > width) characters.pop();
        shown = `${characters.join('')}…`;
      }
      return { shown, size: current };
    };
    const left = (value, x, y, size, width, color, weight = 400) => {
      const fit = fitted(value, size, width, weight);
      ctx.fillStyle = color; ctx.fillText(fit.shown, x, y + (size - fit.size) / 2);
    };
    const right = (value, x, y, size, width, color, weight = 400) => {
      const fit = fitted(value, size, width, weight);
      ctx.fillStyle = color; ctx.fillText(fit.shown, x - ctx.measureText(fit.shown).width, y + (size - fit.size) / 2);
    };
    const line = (x1, y1, x2, y2, color, width = 1) => {
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke();
    };
    const rounded = (x, y, width, height, radius, fill) => {
      ctx.beginPath(); ctx.moveTo(x + radius, y); ctx.lineTo(x + width - radius, y);
      ctx.quadraticCurveTo(x + width, y, x + width, y + radius); ctx.lineTo(x + width, y + height - radius);
      ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height); ctx.lineTo(x + radius, y + height);
      ctx.quadraticCurveTo(x, y + height, x, y + height - radius); ctx.lineTo(x, y + radius);
      ctx.quadraticCurveTo(x, y, x + radius, y); ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
    };
    const toneColor = (tone) => CARD_COLORS[tone] || CARD_COLORS.text;

    // JPEG has no transparency: paint the whole page.
    ctx.fillStyle = CARD_COLORS.background; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const glow = ctx.createLinearGradient(40, 24, 1040, heroBottom);
    glow.addColorStop(0, '#244b35'); glow.addColorStop(1, '#10271f');
    rounded(24, 24, 1032, heroBottom - 24, 30, glow);
    text('♠', 814, 56, 190, 220, '#c6b77916');
    rounded(72, 59, 42, 42, 12, '#ffffff0d');
    text('♠', 82, 63, 30, 34, '#dfc991');
    text('PokerClub', 130, 67, 25, 878, '#e2d3ac', 32, 500);
    text(card.title, 72, 122, 20, 936, '#9caf9f');
    text(card.dateLabel, 72, 152, 60, 936, CARD_COLORS.cream, 72, 600);
    text(card.stakes, 72, stakesTop, 23, 936, '#c8b98f', 32);
    text(card.summary, 72, summaryTop, 21, 936, '#a6bca9', 30);

    // Results, biggest winner first.
    const columns = [
      { edge: 128, width: 330 }, // player: left edge, after the place number
      { edge: 590, width: 130 }, // buy-ins: right edge
      { edge: 790, width: 180 }, // cash-out
      { edge: 1008, width: 200 }, // PnL
    ];
    rounded(40, tableTop + 3, 1000, tableBottom - tableTop, 24, '#e5e4db');
    rounded(40, tableTop, 1000, tableBottom - tableTop, 24, CARD_COLORS.surface);
    text(card.resultsTitle, 72, tableTop + 26, 25, 936, CARD_COLORS.text, 32, 500);
    left(card.columns[0], columns[0].edge, headerTop, 17, columns[0].width, CARD_COLORS.muted);
    for (let index = 1; index < 4; index++) right(card.columns[index], columns[index].edge, headerTop, 17, columns[index].width, CARD_COLORS.muted);
    card.rows.forEach((row, index) => {
      const top = rowsTop + index * ROW;
      line(72, top, 1008, top, CARD_COLORS.line);
      left(String(index + 1), 72, top + 26, 24, 44, CARD_COLORS.gold, 600);
      left(row.player, columns[0].edge, top + 23, 30, columns[0].width, CARD_COLORS.text, 500);
      right(row.buyins, columns[1].edge, top + 25, 26, columns[1].width, CARD_COLORS.muted);
      right(row.cashout, columns[2].edge, top + 25, 26, columns[2].width, CARD_COLORS.text);
      right(row.pnl, columns[3].edge, top + 14, 32, columns[3].width, toneColor(row.tone), 600);
      right(row.bb, columns[3].edge, top + 54, 17, columns[3].width, CARD_COLORS.muted);
    });
    line(72, totalTop, 1008, totalTop, '#cfd5c7', 2);
    left(card.total.label, columns[0].edge, totalTop + 26, 24, columns[0].width, CARD_COLORS.muted, 500);
    right(card.total.buyins, columns[1].edge, totalTop + 26, 26, columns[1].width, CARD_COLORS.muted);
    right(card.total.cashout, columns[2].edge, totalTop + 26, 26, columns[2].width, CARD_COLORS.text);
    right(card.total.pnl, columns[3].edge, totalTop + 23, 32, columns[3].width, toneColor(card.total.tone), 600);

    // Settling up: who pays whom.
    rounded(40, settleTop, 1000, settleBottom - settleTop, 24, CARD_COLORS.surface);
    text(card.settleTitle, 72, settleTop + 26, 25, 936, CARD_COLORS.text, 32, 500);
    text(card.settleNote, 72, noteTop, 20, 936, card.settleWarn ? CARD_COLORS.loss : CARD_COLORS.muted, 28);
    card.transfers.forEach((transfer, index) => {
      const top = transfersTop + index * 58;
      if (index) line(72, top - 6, 1008, top - 6, CARD_COLORS.line);
      left(transfer.from, 72, top + 6, 28, 290, CARD_COLORS.loss, 500);
      left('→', 380, top + 6, 28, 40, CARD_COLORS.gold);
      left(transfer.to, 436, top + 6, 28, 290, CARD_COLORS.gain, 500);
      right(transfer.amount, 1008, top + 6, 28, 260, CARD_COLORS.text, 600);
    });

    line(72, canvas.height - 60, 1008, canvas.height - 60, '#d4d9cc');
    text('PokerClub', 72, canvas.height - 42, 16, 936, CARD_COLORS.gold);
    return canvas;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { settle, playerKey, buyinPnl, checkSheet, errorsShown, errorView, cardReady, cardModel, cardFilename, renderCard, encodeSheet, decodeSheet };
  }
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
  const linkBtn = get('record-link-copy');
  const linkNote = get('record-link-note');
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
      opt.textContent = shown(p);
      if (p === player) opt.selected = true;
      select.append(opt);
    }
    // A name from a link or an old draft that the roster lacks stays visible;
    // checkSheet rejects it as unknown.
    if (player && !playerList.includes(player)) {
      const opt = document.createElement('option');
      opt.value = player;
      opt.textContent = shown(player);
      opt.selected = true;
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
      refresh('remove');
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
  // Roster players chosen in other rows are disabled; checkSheet still rejects repeats.
  function playerSelects() {
    return [...rows.querySelectorAll('[data-record-role="player"]')];
  }

  function firstUnusedPlayer() {
    const used = new Set(playerSelects().map((select) => select.value));
    return playerList.find((player) => !used.has(player)) || '';
  }

  function syncPlayerOptions() {
    if (freePlayers) return;
    const selects = playerSelects();
    const used = new Set(selects.map((select) => select.value).filter(Boolean));
    for (const select of selects) {
      for (const option of select.options) {
        option.disabled = Boolean(option.value) && option.value !== select.value && used.has(option.value);
      }
    }
    addBtn.disabled = playerList.length > 0 && selects.length >= playerList.length;
  }

  // --- errors: drawn from checkSheet and errorView on every change ---
  const META_INPUTS = { date: dateInput, currency: currencyInput, small_blind: sbInput, big_blind: bbInput, buyin_bb: buyinInput };
  const say = (message) => t(message.id, message.args);
  let errorsOn = false;

  function readSheet() {
    return {
      date: dateInput.value, currency: currencyInput.value, sb: sbInput.value, bb: bbInput.value,
      buyinBb: buyinInput.value, timed: timeInput.checked, freePlayers, roster: playerList,
      rows: [...rows.children].map((row) => {
        const value = (role) => row.querySelector(`[data-record-role="${role}"]`).value;
        return { player: value('player'), minutes: value('minutes'), buyins: value('buyins'), cashout: value('cashout') };
      }),
    };
  }

  function showRowError(row, messages) {
    let box = row.querySelector('.record-row-error');
    row.classList.toggle('record-row-invalid', messages.length > 0);
    if (!messages.length) {
      box?.remove();
      return;
    }
    if (!box) {
      box = document.createElement('div');
      box.className = 'record-row-error';
      row.append(box);
    }
    box.textContent = messages.join(' · ');
  }

  // Checks the sheet and redraws every error, the status and the JSON preview.
  function refresh(event) {
    errorsOn = errorsShown(errorsOn, event);
    const check = checkSheet(readSheet());
    const view = errorView(errorsOn, check, freePlayers);
    for (const [key, input] of Object.entries(META_INPUTS)) {
      const message = view.meta[key];
      const box = document.querySelector(`[data-error-for="${key}"]`);
      if (box) box.textContent = message ? say(message) : '';
      if (message) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
    [...rows.children].forEach((row, index) => {
      const { messages, duplicateHint } = view.rows[index];
      showRowError(row, messages.map(say));
      const hint = row.querySelector('[data-record-role="player-dup"]');
      if (!hint) return;
      hint.textContent = duplicateHint ? t('record-error-player-dup') : '';
      const name = row.querySelector('[data-record-role="player"]');
      if (duplicateHint) name.setAttribute('aria-invalid', 'true');
      else name.removeAttribute('aria-invalid');
    });
    if (view.status) {
      statusEl.textContent = say(view.status);
      statusEl.classList.remove('record-status-error', 'record-status-warn', 'record-status-ok');
      statusEl.classList.add(`record-status-${view.status.tone}`);
    }
    if (errorsOn) {
      jsonOutput.textContent = view.json ? JSON.stringify(view.json, null, 2) : '';
      if (view.json) jsonOutput.removeAttribute('data-invalid');
      else jsonOutput.setAttribute('data-invalid', 'true');
    }
    copyJsonBtn.disabled = !view.copyable;
    renderSettlement(check);
    syncCard(check);
    return check;
  }

  // --- result card ---
  // Any edit or language switch drops a drawn card, so a shared image always
  // matches the sheet on screen.
  const cardButton = get('record-card-generate');
  const cardStatus = get('record-card-status');
  const cardPreview = get('record-card-preview');
  const cardImage = get('record-card-image');
  const cardShare = get('record-card-share');
  const cardDownload = get('record-card-download');
  let cardUrl = null, cardFile = null, cardVersion = 0;

  function clearCard() {
    cardVersion += 1;
    if (cardUrl) root.URL.revokeObjectURL(cardUrl);
    cardUrl = null; cardFile = null;
    cardPreview.hidden = true;
    cardImage.removeAttribute('src');
    cardButton.removeAttribute('aria-busy');
  }

  function syncCard(check) {
    clearCard();
    cardButton.disabled = !cardReady(check);
    cardStatus.textContent = cardReady(check) ? '' : t('record-card-pending');
  }

  async function generateCard() {
    const check = checkSheet(readSheet());
    if (!cardReady(check)) return;
    clearCard();
    const version = cardVersion;
    cardButton.disabled = true; cardButton.setAttribute('aria-busy', 'true');
    cardStatus.textContent = t('record-card-generating');
    try {
      const card = cardModel(check, readSheet(), i18n);
      await document.fonts?.ready;
      if (version !== cardVersion) return;
      const canvas = renderCard(card, document);
      const blob = await new Promise((resolve, reject) => canvas.toBlob((value) => (value ? resolve(value) : reject(new Error('JPEG encoding failed'))), 'image/jpeg', 0.92));
      if (version !== cardVersion) return;
      const name = cardFilename(card);
      cardUrl = root.URL.createObjectURL(blob);
      cardFile = typeof root.File === 'function' ? new root.File([blob], name, { type: 'image/jpeg' }) : null;
      cardImage.src = cardUrl;
      cardDownload.href = cardUrl;
      cardDownload.download = name;
      // Phones share straight into chat apps; elsewhere only the download shows.
      cardShare.hidden = !(cardFile && root.navigator.canShare?.({ files: [cardFile] }));
      cardPreview.hidden = false;
      cardStatus.textContent = t('record-card-ready');
    } catch {
      if (version === cardVersion) cardStatus.textContent = t('record-card-error');
    } finally {
      if (version === cardVersion) { cardButton.disabled = false; cardButton.removeAttribute('aria-busy'); }
    }
  }

  cardButton.addEventListener('click', generateCard);
  cardShare.addEventListener('click', async () => {
    if (!cardFile) return;
    try { await root.navigator.share({ files: [cardFile] }); } catch { /* Cancelled or refused: the download still works. */ }
  });

  // --- settlement ---
  // Uses only rows that already validate; never changes inputs, status or JSON preview.
  function renderSettlement(check) {
    if (!settleList) return;
    const currency = currencyInput.value.trim();
    const { results, rowsOk } = check;
    const amount = value => i18n ? i18n.number(String(value)) : String(value);
    settleLines = [];
    settleList.replaceChildren();
    settleSummary.classList.remove('record-status-warn', 'record-status-ok');
    if (!rowsOk || results.length < 2) {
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
          const line = t('record-settle-transfer', { from: shown(transfer.from), to: shown(transfer.to), amount: amount(transfer.amount), unit: currency });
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

  // The hash is `#s=…` here, or `#/record.html#s=…` inside the single-file
  // shell, which owns the top-level hash and exposes it to this frame.
  const SHEET_PREFIX = 's=';
  const shell = (() => {
    try { return root.parent && root.parent !== root ? root.parent.PokerStandaloneView || null : null; } catch { return null; }
  })();
  // True while showing someone else's link: this browser's own draft is then left alone.
  let linked = false;

  function readSheetHash() {
    const hash = shell ? shell.read() : String(root.location?.hash || '').replace(/^#/, '');
    return hash.startsWith(SHEET_PREFIX) ? hash.slice(SHEET_PREFIX.length) : '';
  }

  function writeSheetHash(text) {
    const anchor = text ? SHEET_PREFIX + text : '';
    if (shell) { shell.write(anchor); return; }
    const { location, history } = root;
    if (!location || !history?.replaceState) return;
    try { history.replaceState(history.state, '', anchor ? `#${anchor}` : `${location.pathname}${location.search}`); } catch { /* unsupported URL */ }
  }

  function saveDraft() {
    const { date, currency, sb, bb, buyinBb, timed, rows: entries } = readSheet();
    const sheet = { version: 2, date, currency, sb, bb, buyinBb, timed, rows: entries };
    writeSheetHash(encodeSheet(sheet));
    if (linked) return;
    try { root.localStorage.setItem(DRAFT_KEY, JSON.stringify(sheet)); } catch { /* Private mode may block storage. */ }
  }

  function readDraft() {
    let draft;
    try { draft = JSON.parse(root.localStorage.getItem(DRAFT_KEY)); } catch { return null; }
    const text = (value) => (typeof value === 'string' ? value : '');
    // Version 1 drafts kept a typed PnL; it is now always derived, so it is dropped.
    if (!draft || ![1, 2].includes(draft.version) || !Array.isArray(draft.rows)) return null;
    const sheet = { timed: draft.timed === true };
    for (const key of Object.keys(DRAFT_FIELDS)) sheet[key] = text(draft[key]);
    sheet.rows = draft.rows.filter((row) => row && typeof row === 'object').map((row) => ({
      player: text(row.player), minutes: text(row.minutes), buyins: text(row.buyins), cashout: text(row.cashout),
    }));
    return sheet;
  }

  function fillSheet(sheet) {
    for (const [key, input] of Object.entries(DRAFT_FIELDS)) input.value = sheet[key];
    timeInput.checked = sheet.timed;
    for (const row of sheet.rows) {
      // Names typed on the redacted site match the roster as records do.
      const known = playerList.includes(playerKey(row.player)) ? playerKey(row.player) : row.player;
      createRow(known, row.minutes, row.buyins, row.cashout);
    }
  }

  function clearDraft() {
    try { root.localStorage.removeItem(DRAFT_KEY); } catch { /* Nothing to clear. */ }
  }

  // --- wire events ---
  addBtn.addEventListener('click', () => {
    createRow(firstUnusedPlayer());
    saveDraft();
    syncPlayerOptions();
    refresh('add');
  });
  validateBtn.addEventListener('click', (e) => {
    e.preventDefault();
    refresh('validate');
  });

  function applyTimed() {
    form.classList.toggle('record-timed', timeInput.checked);
  }

  form.addEventListener('input', () => {
    applyTimed();
    fillFromBuyins();
    saveDraft();
    syncPlayerOptions();
    refresh('edit');
  });

  let copyJsonTimer;
  copyJsonBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    const { session } = refresh('copy');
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
  i18n?.subscribe(() => { fillFromBuyins(); refresh('language'); });

  let linkTimer;
  linkBtn.addEventListener('click', async () => {
    saveDraft();
    let key = 'record-settle-copied';
    try {
      if (!readSheetHash()) throw new Error('The sheet does not fit in a link');
      await root.navigator.clipboard.writeText((shell ? root.parent : root).location.href);
    } catch {
      key = 'record-link-failed';
    }
    linkBtn.textContent = t(key);
    clearTimeout(linkTimer);
    linkTimer = setTimeout(() => { linkBtn.textContent = t('record-link-copy'); }, 2500);
  });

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
    if (!linked) clearDraft();
    writeSheetHash('');
    clearSheet();
    seedRows();
    afterLoad('reset');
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

  function clearSheet() {
    rows.replaceChildren();
    dateInput.value = today;
    currencyInput.value = 'SGD';
    sbInput.value = '1';
    bbInput.value = '2';
    buyinInput.value = '';
    timeInput.checked = false;
    jsonOutput.textContent = '';
    jsonOutput.removeAttribute('data-invalid');
    statusEl.textContent = '';
    statusEl.classList.remove('record-status-error', 'record-status-warn', 'record-status-ok');
  }

  function afterLoad(event) {
    applyTimed();
    fillFromBuyins();
    syncPlayerOptions();
    refresh(event);
  }

  // A link wins over the draft. It is someone else's unless it repeats the draft
  // (a refresh of one's own sheet) or there is no draft to protect.
  function openSheet() {
    const draft = readDraft();
    const text = readSheetHash();
    const shared = decodeSheet(text);
    linked = Boolean(shared && draft && encodeSheet(draft) !== text);
    const sheet = linked ? shared : draft || shared;
    clearSheet();
    if (sheet) fillSheet(sheet);
    if (!rows.children.length) seedRows();
    if (draft && !linked) statusEl.textContent = t('record-draft-restored');
    // Without a draft the link's sheet becomes this browser's own; a kept draft gets its link back.
    if (sheet && !linked) saveDraft();
    linkNote.hidden = !linked;
    afterLoad('load');
  }
  root.addEventListener?.('hashchange', openSheet);
  root.addEventListener?.('poker:viewchange', openSheet);
  openSheet();
})(typeof window !== 'undefined' ? window : globalThis);
