/* Canvas-rendered ranking poster (PNG download). Pure frontend — no server round-trip. */
((root) => {
  'use strict';

  const palette = {
    background: '#f1eee6',
    surface: '#fffdf8',
    line: '#e2e4da',
    text: '#193c2d',
    muted: '#788479',
    gold: '#ac8c50',
    gain: '#246c50',
    loss: '#b75c50',
    hero: '#132e23',
    cream: '#f7f4e9',
    rank1: '#c9a647',
    rank2: '#9ea0a2',
    rank3: '#b87333',
    stripe: '#f7f4e9',
  };

  function wrap(ctx, text, width) {
    const lines = [];
    for (const paragraph of String(text).split('\n')) {
      let line = '';
      for (const character of paragraph) {
        if (line && ctx.measureText(line + character).width > width) {
          const space = line.lastIndexOf(' ');
          if (space > 0) { lines.push(line.slice(0, space)); line = line.slice(space + 1); }
          else { lines.push(line); line = ''; }
          if (line && ctx.measureText(line + character).width > width) { lines.push(line); line = ''; }
        }
        if (!line && character === ' ') continue;
        line += character;
      }
      lines.push(line);
    }
    return lines;
  }

  function model({ rows, context, i18n }) {
    const t = i18n.t;
    const bbMode = !context.target;
    const converted = context.target && context.scope === 'converted';
    const unit = context.target || 'BB';

    const title = bbMode
      ? t('home-ranking') + ' · BB'
      : converted
      ? t('home-ranking') + ' · ' + t('home-converted-scope') + ' ' + unit
      : t('home-ranking') + ' · ' + unit;

    let scopeNote = bbMode
      ? t('home-description-bb')
      : converted
      ? t('home-description-converted', { unit })
      : t('home-description-selected', { unit });

    const rateNotes = converted
      ? Object.entries(context.rates || {}).map(([source, rate]) =>
          t('poster-rate', { source, target: unit, rate: i18n.number(rate) })
        )
      : [];
    // The page's words for its win/loss ratio column: label, note and what stands for none.
    const winLoss = context.ratio || null;
    const notes = winLoss ? [...rateNotes, winLoss.note] : rateNotes;

    // Compute date range from dashboard data if available, else skip
    // (we don't have sessions here; caller can pass it)
    return { title, scopeNote, rateNotes, notes, winLoss, bbMode, rows, unit, converted };
  }

  function filename(data) {
    const slug = value => String(value).replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'ranking';
    const scope = data.bbMode ? 'bb' : (data.converted ? 'conv-' : '') + data.unit.toLowerCase();
    const today = new Date();
    const date = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    return `poker-stats-${slug(scope)}-${date}.png`;
  }

  function render(data, i18n, doc) {
    const t = i18n.t;
    const document = doc || (typeof globalThis !== 'undefined' && globalThis.document);
    // Japanese and Korean need their own CJK faces; Chinese fonts would draw kanji in Chinese forms.
    const lang = String(document?.documentElement?.lang || '');
    const cjk = /^ja\b/i.test(lang) ? '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Yu Gothic", Meiryo'
      : /^ko\b/i.test(lang) ? '"Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR"' : '"PingFang SC"';
    const font = (size, weight = 400) => `${weight} ${size}px -apple-system, BlinkMacSystemFont, "Segoe UI", ${cjk}, sans-serif`;

    // Column definitions
    const bbMode = data.bbMode;
    const columns = bbMode
      ? [
          { key: 'rank', label: '#', width: 64, align: 'center' },
          { key: 'player', label: t('common-player'), width: 220, align: 'left' },
          { key: 'sessions', label: t('common-sessions'), width: 90, align: 'right' },
          { key: 'hours', label: t('common-duration'), width: 110, align: 'right' },
          { key: 'pnl', label: 'BB', width: 120, align: 'right' },
          { key: 'hourly', label: 'BB / ' + t('common-hourly', { unit: 'BB' }), width: 120, align: 'right' },
        ]
      : [
          { key: 'rank', label: '#', width: 64, align: 'center' },
          { key: 'player', label: t('common-player'), width: 200, align: 'left' },
          { key: 'sessions', label: t('common-sessions'), width: 80, align: 'right' },
          { key: 'hours', label: t('common-duration'), width: 100, align: 'right' },
          { key: 'pnl', label: t('common-pnl-unit', { unit: data.unit }), width: 130, align: 'right' },
          { key: 'bb', label: 'BB', width: 100, align: 'right' },
          { key: 'hourly', label: t('common-hourly', { unit: data.unit }), width: 130, align: 'right' },
          { key: 'bb_hourly', label: 'BB / ' + t('common-hourly', { unit: 'BB' }), width: 110, align: 'right' },
        ];

    const tmpCanvas = document.createElement('canvas');
    tmpCanvas.width = 1; tmpCanvas.height = 1;
    const tmpCtx = tmpCanvas.getContext('2d');
    if (data.winLoss) {
      // Its name varies a lot in length between languages.
      const { label, none } = data.winLoss;
      tmpCtx.font = font(16, 500);
      const widest = Math.max(...[label, none].map(word => tmpCtx.measureText(word).width));
      columns.push({ key: 'win_loss', label, width: Math.max(100, Math.ceil(widest) + 28), align: 'right' });
    }

    const colTotal = columns.reduce((sum, c) => sum + c.width, 0);
    const marginX = 40;
    const marginY = 32;
    const innerW = marginX * 2 + colTotal;

    // Font sizes
    const H1_SIZE = 32;
    const H2_SIZE = 18;
    const BODY_SIZE = 16;
    const FOOTER_SIZE = 13;
    const ROW_H = 34;
    const HEADER_H = 40;
    const HERO_H = 120;  // dark teal header area
    const FOOTER_H = 50;

    // Measure wrapping text
    const measure = (text, size, width) => {
      // We need a context, but we'll set up canvas first and retry
      return null;
    };

    function measureLines(text, size, width) {
      tmpCtx.font = font(size);
      return wrap(tmpCtx, text, width);
    }

    // Hero section heights
    const titleLines = measureLines(data.title, H1_SIZE, innerW - marginX * 2);
    const titleH = titleLines.length * (H1_SIZE * 1.3);
    const scopeLines = measureLines(data.scopeNote, BODY_SIZE, innerW - marginX * 2);
    const scopeH = scopeLines.length * (BODY_SIZE * 1.4);
    const rateLines = data.notes.flatMap(n => measureLines(n, FOOTER_SIZE, innerW - marginX * 2 - 48));
    const ratesH = rateLines.length * (FOOTER_SIZE * 1.4);

    const heroTotal = Math.max(HERO_H, 60 + titleH + 12 + scopeH + (ratesH ? 12 + ratesH : 0));

    const rowCount = data.rows.length;
    const tableH = HEADER_H + rowCount * ROW_H;

    const totalH = marginY * 2 + heroTotal + tableH + FOOTER_H + 20;

    const canvas = document.createElement('canvas');
    canvas.width = innerW;
    canvas.height = Math.max(totalH, 400);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Error('Canvas unavailable');

    ctx.textBaseline = 'top';

    // Helper to draw wrapped text
    function text(value, x, y, size, width, color = palette.text, leading, weight = 400) {
      ctx.font = font(size, weight);
      ctx.fillStyle = color;
      const lines = wrap(ctx, value, width);
      const lead = leading || size * 1.4;
      for (const line of lines) { ctx.fillText(line, x, y); y += lead; }
      return y;
    }

    function line(x1, y1, x2, y2, color, width = 1) {
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke();
    }

    function rounded(x, y, w, h, r, fill) {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + w - r, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + r);
      ctx.lineTo(x + w, y + h - r);
      ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      ctx.lineTo(x + r, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - r);
      ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    }

    // --- Background ---
    ctx.fillStyle = palette.background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // --- Hero header (dark gradient bar) ---
    const heroTop = marginY;
    const gradient = ctx.createLinearGradient(marginX, heroTop, innerW - marginX, heroTop + heroTotal);
    gradient.addColorStop(0, '#2a4f37');
    gradient.addColorStop(1, '#0e2518');
    rounded(marginX, heroTop, innerW - marginX * 2, heroTotal, 24, gradient);

    // Club brand mark
    ctx.fillStyle = '#ffffff18';
    ctx.beginPath(); ctx.arc(marginX + 34, heroTop + 34, 14, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#e2d3ac';
    ctx.font = font(20, 500);
    ctx.fillText('♠', marginX + 27, heroTop + 16);
    ctx.font = font(14, 500);
    ctx.fillStyle = '#d4c28a';
    ctx.fillText('PokerClub', marginX + 60, heroTop + 22);

    // Title
    text(data.title, marginX + 24, heroTop + 56, H1_SIZE, innerW - marginX * 2 - 48, palette.cream, H1_SIZE * 1.3, 600);

    // Scope note
    text(data.scopeNote, marginX + 24, heroTop + 56 + titleH + 8, BODY_SIZE, innerW - marginX * 2 - 48, '#a6bca9', BODY_SIZE * 1.4);

    // FX and column notes
    if (rateLines.length) {
      let ry = heroTop + 56 + titleH + 8 + scopeH + 8;
      for (const rl of rateLines) {
        text(rl, marginX + 24, ry, FOOTER_SIZE, innerW - marginX * 2 - 48, '#8ca493', FOOTER_SIZE * 1.4);
        ry += FOOTER_SIZE * 1.4;
      }
    }

    // --- Table area ---
    const tableTop = heroTop + heroTotal + 12;

    // Column headers (dark teal bar)
    rounded(marginX, tableTop, colTotal, HEADER_H, 12, '#1e3f2b');

    let cx = marginX;
    ctx.font = font(BODY_SIZE, 500);
    ctx.fillStyle = palette.cream;
    for (const col of columns) {
      let tx;
      const tw = ctx.measureText(col.label).width;
      if (col.align === 'center') tx = cx + (col.width - tw) / 2;
      else if (col.align === 'right') tx = cx + col.width - tw - 12;
      else tx = cx + 12;
      ctx.fillText(col.label, tx, tableTop + (HEADER_H - BODY_SIZE) / 2);
      cx += col.width;
    }

    // --- Data rows ---
    const duration = i18n.duration;
    const ratio = v => {
      const abs = Math.abs(v);
      return i18n.number((abs < 0.005 ? 0 : v).toFixed(2));
    };
    const sign = (v, always = false) => {
      const s = i18n.number(v);
      if (always && !s.startsWith('-') && s !== '0.00') return '+' + s;
      return s;
    };

    for (let i = 0; i < data.rows.length; i++) {
      const row = data.rows[i];
      const ry = tableTop + HEADER_H + i * ROW_H;

      // Stripe
      if (i % 2 === 1) {
        rounded(marginX, ry, colTotal, ROW_H, 0, palette.stripe);
      }

      // Top border
      if (i > 0) {
        line(marginX, ry, marginX + colTotal, ry, '#d8ddd3', 1);
      }

      // Rank color
      const rankColor = row.rank === 1 ? palette.rank1
        : row.rank === 2 ? palette.rank2
        : row.rank === 3 ? palette.rank3
        : palette.text;

      // Build values
      let values;
      if (bbMode) {
        values = [
          String(row.rank),
          row.player_name || row.player_id,
          i18n.number(row.sessions),
          duration(row.played_minutes),
          ratio(row.pnl_bb),
          ratio(row.pnl_bb * 60 / row.played_minutes),
        ];
      } else {
        values = [
          String(row.rank),
          row.player_name || row.player_id,
          i18n.number(row.sessions),
          duration(row.played_minutes),
          row.amountText || row.pnl || '',
          ratio(row.pnl_bb),
          row.hourlyText || '',
          ratio(row.pnl_bb * 60 / row.played_minutes),
        ];
      }

      if (data.winLoss) values.push(row.win_loss == null ? data.winLoss.none : ratio(row.win_loss));

      cx = marginX;
      for (let ci = 0; ci < columns.length; ci++) {
        const col = columns[ci];
        const val = values[ci];
        ctx.font = font(BODY_SIZE, ci === 0 ? 600 : 400);
        const tw = ctx.measureText(val).width;
        let tx;
        if (col.align === 'center') tx = cx + (col.width - tw) / 2;
        else if (col.align === 'right') tx = cx + col.width - tw - 12;
        else tx = cx + 12;

        let color = palette.text;
        if (ci === 0) color = rankColor;
        if (bbMode) {
          if (ci === 4) color = row.pnl_bb < 0 ? palette.loss : palette.gain;
          if (ci === 5) color = row.pnl_bb * 60 / row.played_minutes < 0 ? palette.loss : palette.gain;
        } else {
          if (ci === 4 && row.amount !== undefined) color = row.amount < 0n ? palette.loss : palette.gain;
          if (ci === 5) color = row.pnl_bb < 0 ? palette.loss : palette.gain;
          if (ci === 6 && row.amount !== undefined) color = row.amount < 0n ? palette.loss : palette.gain;
          if (ci === 7) color = row.pnl_bb * 60 / row.played_minutes < 0 ? palette.loss : palette.gain;
        }

        ctx.fillStyle = color;
        ctx.fillText(val, tx, ry + (ROW_H - BODY_SIZE) / 2);
        cx += col.width;
      }
    }

    // --- Footer ---
    const footerTop = tableTop + HEADER_H + rowCount * ROW_H + 8;
    line(marginX, footerTop + 12, marginX + colTotal, footerTop + 12, '#d4d9cc', 1);
    ctx.font = font(FOOTER_SIZE);
    ctx.fillStyle = palette.gold;
    ctx.fillText('PokerClub', marginX + 12, footerTop + 20);
    ctx.fillStyle = palette.muted;
    const dateStr = i18n.dateTime ? i18n.dateTime(Math.floor(Date.now() / 1000)) : new Date().toISOString().slice(0, 10);
    ctx.fillText(dateStr, canvas.width - marginX - ctx.measureText(dateStr).width, footerTop + 20);

    return canvas;
  }

  async function download(data, i18n) {
    const canvas = render(data, i18n);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw Error('PNG encoding failed');
    return { blob, filename: filename(data) };
  }

  const api = { model, filename, render, download };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PokerRankingPoster = api;
})(globalThis);
