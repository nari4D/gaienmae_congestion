/**
 * 公演公式ページの時刻表 (HTMLの表・画像) から開演時刻を読む
 *
 * 結果は { 'YYYY-MM-DD': [開演時刻, ...] }。休演日は空配列。
 * 公演期間の全日付がそろい、初日と最終日に公演がある場合だけ採用し、怪しければ null を返す。
 */

'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const CLOSED = /休/;
const BLANK  = /^[\s\-‐–—―ー−×✕/]*$/;

function textOf(html) {
  return html.replace(/<!--[\s\S]*?-->/g, '').replace(/<img[^>]*alt="([^"]*)"[^>]*>/gi, ' $1 ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .normalize('NFKC').replace(/\s+/g, ' ').trim();
}

const toHour = s => { const m = s.match(/(\d{1,2}):(\d{2})/); return +m[1] + +m[2] / 60; };

// "1月9日" "4/5" "01.22" "5日" → 公演期間内の日付。それ以外は null
function toDate(text, dates) {
  const t = text.replace(/\(.*?\)/g, '').trim();
  let m = t.match(/^(?:20\d{2}[年./]\s*)?(\d{1,2})\s*[月/.]\s*(\d{1,2})\s*日?(?!\d)/);
  if (m) return dates.find(d => +d.slice(5, 7) === +m[1] && +d.slice(8) === +m[2]) || null;
  m = t.match(/^(\d{1,2})\s*日?(?:\s*[月火水木金土日].*)?$/);
  if (!m) return null;
  const hit = dates.filter(d => +d.slice(8) === +m[1]);
  return hit.length === 1 ? hit[0] : null;
}

function validate(days, dates) {
  if (!days || dates.some(d => !days[d])) return null;
  for (const d of dates) {
    days[d] = [...new Set(days[d])].sort((a, b) => a - b);
    if (days[d].length > 3 || days[d].some(h => h < 9 || h > 21)) return null;
  }
  if (!days[dates[0]].length || !days[dates[dates.length - 1]].length) return null;
  return days;
}

// ── HTMLの表 ────────────────────────────────────────────────────────────────
function expandTable(html) {
  const grid = [];
  [...html.matchAll(/<tr[\s\S]*?<\/tr>/gi)].forEach(([tr], r) => {
    grid[r] = grid[r] || [];
    let c = 0;
    for (const [, attr, body] of tr.matchAll(/<t[hd]([^>]*)>([\s\S]*?)<\/t[hd]>/gi)) {
      while (grid[r][c] !== undefined) c++;
      const span = k => Math.min(60, +(attr.match(new RegExp(k + '="?(\\d+)', 'i')) || [0, 1])[1] || 1);
      const text = textOf(body);
      for (let i = 0; i < span('rowspan'); i++) {
        for (let j = 0; j < span('colspan'); j++) (grid[r + i] = grid[r + i] || [])[c + j] = text;
      }
      c += span('colspan');
    }
  });
  const width = Math.max(0, ...grid.map(r => r.length));
  return grid.map(r => Array.from({ length: width }, (_, i) => r[i] || ''));
}

function readGrid(grid, dates) {
  const n = grid.length, w = n ? grid[0].length : 0;
  // 日付が縦に並ぶ形にそろえる
  const inCol = c => grid.filter(r => toDate(r[c], dates)).length;
  const col = [...Array(w).keys()].find(c => inCol(c) === dates.length);
  if (col === undefined) return null;

  const isTime = s => /^\d{1,2}:\d{2}/.test(s);
  const head   = grid.find(r => !toDate(r[col], dates) && r.some(isTime)) || [];
  const days   = {};
  for (const row of grid) {
    const date = toDate(row[col], dates);
    if (!date) continue;
    if (days[date]) return null;
    days[date] = [];
    for (let c = 0; c < w; c++) {
      const s = row[c];
      if (c === col || BLANK.test(s) || CLOSED.test(s)) continue;
      if (isTime(s)) days[date].push(...s.match(/\d{1,2}:\d{2}/g).map(toHour));
      else if (isTime(head[c] || '')) days[date].push(toHour(head[c]));
      else if (/貸切/.test(s)) {
        // 時刻の書かれていない貸切公演は、同じ列の他の公演がすべて同時刻ならその時刻とみなす
        const same = [...new Set(grid.map(r => r[c]).filter(isTime))];
        if (same.length !== 1) return null;
        days[date].push(toHour(same[0]));
      }
    }
    if (!days[date].length && !row.some(s => CLOSED.test(s))) return null; // 公演も休演の記載もない
  }
  return validate(days, dates);
}

function readHtmlTables(html, dates) {
  for (const [table] of html.matchAll(/<table[\s\S]*?<\/table>/gi)) {
    const grid = expandTable(table);
    if (!grid.length) continue;
    const flipped = grid[0].map((_, c) => grid.map(r => r[c]));
    const days = readGrid(grid, dates) || readGrid(flipped, dates);
    if (days) return days;
  }
  return null;
}

// ── 画像 ────────────────────────────────────────────────────────────────────
// Windows標準の文字認識で日付と時刻の位置を読み、交点に印があるかを画素で判定する
function ocr(buffer) {
  if (process.platform !== 'win32') return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaienmae-ocr-'));
  const img = path.join(dir, 'image.bin'), out = path.join(dir, 'out');
  try {
    fs.writeFileSync(img, buffer);
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'ocr_image.ps1'),
      '-Image', img, '-OutBase', out], { timeout: 30000, stdio: 'pipe', windowsHide: true });
    return { ...JSON.parse(fs.readFileSync(out + '.json', 'utf8')), raw: fs.readFileSync(out + '.raw') };
  } finally {
    for (const f of [img, out + '.json', out + '.raw']) if (fs.existsSync(f)) fs.unlinkSync(f);
    fs.rmdirSync(dir);
  }
}

// 同じ行で隣り合う語をつなげて "12" ":" "00" → "12:00" にする
function joinWords(words) {
  const out = [];
  for (const w of words) {
    const p = out[out.length - 1];
    const gap = p ? w.x - (p.x + p.w) : 0;
    if (p && p.lang === w.lang && p.line === w.line && gap > -5 && gap < Math.max(p.h, w.h) * 0.45) {
      const right = w.x + w.w, top = Math.min(p.y, w.y), bottom = Math.max(p.y + p.h, w.y + w.h);
      Object.assign(p, { text: p.text + w.text, w: right - p.x, y: top, h: bottom - top });
    } else out.push({ ...w });
  }
  return out.map(t => ({ ...t, text: t.text.normalize('NFKC'), cx: t.x + t.w / 2, cy: t.y + t.h / 2 }));
}

const median = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

function readScan(scan, dates) {
  const all = [];
  for (const lang of new Set(scan.words.map(w => w.lang))) {
    const own = scan.words.filter(w => w.lang === lang);
    all.push(...joinWords(own), ...own.map(w => ({ ...w, text: w.text.normalize('NFKC'), cx: w.x + w.w / 2, cy: w.y + w.h / 2 })));
  }
  // 同じ場所の重複した読み取り (言語違い・"01.22" と "01.22FRI") は、いちばん短い範囲のものにまとめる
  // ただし日付は "22" より "1/22(金)" のほうが列の中心を正しく表すので、いちばん長い範囲を使う
  const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const uniq = (list, sign) => [...list].sort((a, b) => sign * (a.w - b.w)).filter((a, i, l) => !l.slice(0, i).some(b => b.key === a.key && overlap(a, b)));
  const times  = uniq(all.filter(t => /^\d{1,2}:\d{2}[~〜]?$/.test(t.text)).map(t => ({ ...t, key: toHour(t.text) })), 1);
  const closed = all.filter(t => CLOSED.test(t.text));
  // "01.22" の右隣にある "FRI" "(金)" などを日付の範囲に含める
  const withWeekday = t => {
    const next = all.filter(o => o.lang === t.lang && /^\(?(?:SUN|MON|TUE|WED|THU|FRI|SAT|[月火水木金土日])/i.test(o.text)
      && Math.abs(o.cy - t.cy) < t.h * 0.6 && o.x >= t.x + t.w - 5 && o.x - (t.x + t.w) < t.h).sort((a, b) => a.x - b.x)[0];
    return next ? { ...t, w: next.x + next.w - t.x, cx: (t.x + next.x + next.w) / 2 } : t;
  };
  const ds     = uniq(all.map(t => ({ ...t, key: toDate(t.text, dates) })).filter(t => t.key).map(withWeekday), -1);
  if (!times.length || !ds.length) return null;

  // 日付が1列または1行に1回ずつそろう並びを探す
  for (const [along, across, size] of [['cx', 'cy', 'h'], ['cy', 'cx', 'w']]) {
    const lines = ds.map(a => ds.filter(b => Math.abs(a[across] - b[across]) < Math.max(a[size], 30)));
    const ordered = lines.map(g => alignDates(g, dates, along)).find(Boolean);
    if (!ordered) continue;

    // 日付と同じ行に時刻が直接書かれている形
    if (along === 'cy') {
      const days = {};
      for (const t of ordered) {
        const same = times.filter(x => x.cx > t.cx && Math.abs(x.cy - t.cy) < t.h * 0.7);
        days[t.key] = same.map(x => x.key);
        if (!same.length && !closed.some(x => Math.abs(x.cy - t.cy) < t.h)) { days[t.key] = null; break; }
      }
      const ok = validate(days, dates);
      if (ok) return ok;
    }

    // 時刻の見出しは日付の並びと直交して1列に並ぶ
    const head = times.map(a => times.filter(b => Math.abs(a[along] - b[along]) < Math.max(a[along === 'cx' ? 'w' : 'h'], 30)))
      .sort((a, b) => b.length - a.length)[0].sort((a, b) => a[across] - b[across]);
    if (new Set(head.map(t => t.key)).size !== head.length || head.length > 8) continue;
    const ok = validate(readMarks(scan, ordered, head, along, across, closed), dates);
    if (ok) return ok;
  }
  return null;
}

// 日付は連続した日が等間隔に並ぶ。6割以上 (最低2つ) がその並びに乗れば、読み落とした日付の位置を補う
function alignDates(line, dates, along) {
  const pts = line.map(t => ({ t, i: dates.indexOf(t.key) }));
  if (dates.length === 1) return line.length === 1 ? line : null;
  let best = null;
  for (const a of pts) for (const b of pts) {
    if (b.i <= a.i) continue;
    const step = (b.t[along] - a.t[along]) / (b.i - a.i);
    if (step < 15) continue;
    const fit = pts.filter(p => Math.abs(p.t[along] - (a.t[along] + step * (p.i - a.i))) < step * 0.15);
    if (!best || fit.length > best.fit.length) best = { fit, at: i => a.t[along] + step * (i - a.i) };
  }
  const found = best ? new Set(best.fit.map(p => p.i)).size : 0;
  if (found < 2 || found < dates.length * 0.6 || best.fit.length < pts.length * 0.7) return null;
  const sample = best.fit[0].t;
  return dates.map((key, i) => {
    const hit = best.fit.find(p => p.i === i);
    return hit ? hit.t : { ...sample, key, text: key, [along]: best.at(i) };
  });
}

function readMarks(scan, ds, head, along, across, closed) {
  const gaps = list => list.slice(1).map((v, i) => v - list[i]);
  const dGap = ds.length > 1 ? median(gaps(ds.map(t => t[along]))) : 120;
  const hGap = head.length > 1 ? Math.min(...gaps(head.map(t => t[across]))) : 120;
  const r = Math.floor(Math.min(dGap, hGap) * 0.3);
  if (r < 6) return null;

  const gray = (x, y) => { const i = (y * scan.width + x) * 4; return [scan.raw[i], scan.raw[i + 1], scan.raw[i + 2]]; };
  const patch = (a, b) => { // a: 日付の並び方向の位置, b: 時刻の並び方向の位置
    const cx = Math.round(along === 'cx' ? a : b), cy = Math.round(along === 'cx' ? b : a);
    const px = [];
    for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
      if (x >= 0 && y >= 0 && x < scan.width && y < scan.height) px.push(gray(x, y));
    }
    return px;
  };
  const cells = [];
  for (const d of ds) for (const h of head) cells.push({ d: d.key, h: h.key, px: patch(d[along], h[across]) });
  // 背景色は全セルの枠ぎわではなく、セル内で最も多い色で決める (塗りつぶしの丸と区別するため全体で1色)
  const count = new Map();
  for (const c of cells) for (const p of c.px) { const k = p.map(v => v >> 4).join(); count.set(k, (count.get(k) || 0) + 1); }
  const bgs = [...count].sort((a, b) => b[1] - a[1]).slice(0, 1).map(([k]) => k.split(',').map(v => v * 16 + 8));
  const inkOf = px => px.filter(p => bgs.every(b => Math.max(...p.map((v, i) => Math.abs(v - b[i]))) > 60)).length / px.length;
  for (const c of cells) c.ink = inkOf(c.px);

  // 印あり・なしがはっきり二分されない画像は採用しない
  const s = cells.map(c => c.ink).sort((a, b) => a - b);
  let cut = 0, best = 0;
  for (let i = 1; i < s.length; i++) if (s[i] - s[i - 1] > best) { best = s[i] - s[i - 1]; cut = i; }
  if (!cut || s[cut] < 0.04 || s[cut - 1] > s[cut] * 0.5) return null;
  const limit = (s[cut] + s[cut - 1]) / 2;
  // 同じ記号なら濃さはほぼそろう。そろわなければ「休演日」などの文字を印と取り違えている恐れがある
  const mid = median(s.slice(cut));
  if (s[cut] < mid * 0.8 || s[s.length - 1] > mid * 1.25) return null;
  // 印なしのセルに印の端が写り込んでいれば、位置がずれている
  if (s[cut - 1] - s[0] > (mid - s[0]) * 0.2) return null;
  // 時刻の見出しと対応しない位置に印があれば、時刻を読み落としている
  const from = head[0][across] - hGap * 1.5, to = head[head.length - 1][across] + hGap * 1.5;
  for (const d of ds) {
    if (closed.some(t => Math.abs(t[along] - d[along]) < dGap * 0.5)) continue;
    for (let b = from; b <= to; b += r / 2) {
      if (b - r < d[across] + (along === 'cx' ? d.h * 2 : d.w) || head.some(h => Math.abs(h[across] - b) < r * 1.6)) continue;
      const px = patch(d[along], b);
      if (px.length === (2 * r + 1) ** 2 && inkOf(px) > mid * 0.85 && inkOf(px) < mid * 1.2) return null;
    }
  }

  const days = {};
  for (const d of ds) {
    const isClosed = closed.some(t => Math.abs(t[along] - d[along]) < dGap * 0.5);
    days[d.key] = isClosed ? [] : cells.filter(c => c.d === d.key && c.ink > limit).map(c => c.h);
    if (!isClosed && !days[d.key].length) return null;
  }
  return days;
}

function readImage(buffer, dates) {
  const scan = ocr(buffer);
  return scan ? readScan(scan, dates) : null;
}

module.exports = { readHtmlTables, readImage, ocr };
