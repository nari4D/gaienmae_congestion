/**
 * 外苑前エリア イベントスクレイパー
 *
 * 取得対象: 神宮球場 / 国立競技場 / 秩父宮
 * 青年館は公式サイトに公演時刻がないため手動管理 (index.html の MANUAL_EVENTS)
 *
 * 使い方:
 *   node scraper.js              # 今月から4ヶ月分
 *   node scraper.js 2026 5       # 2026年5月から4ヶ月分
 *   node scraper.js 2026 5 6     # 2026年5月から6ヶ月分
 */

'use strict';

const fs   = require('fs');
const path = require('path');

const OUT_FILE = path.join(__dirname, 'events.js');

// ── 対象月を決定 ─────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const now  = new Date();
// デフォルト: 2ヶ月前から6ヶ月分 (過去データが消えないよう)
let defaultYear  = now.getFullYear();
let defaultMonth = now.getMonth() + 1 - 2; // 2ヶ月前
if (defaultMonth <= 0) { defaultMonth += 12; defaultYear--; }
const startYear  = args[0] ? parseInt(args[0]) : defaultYear;
const startMonth = args[1] ? parseInt(args[1]) : defaultMonth;
const monthCount = args[2] ? parseInt(args[2]) : 6;

const targetMonths = [];
for (let i = 0; i < monthCount; i++) {
  let y = startYear, m = startMonth + i;
  while (m > 12) { m -= 12; y++; }
  targetMonths.push({ year: y, month: m });
}

console.log('対象月:', targetMonths.map(t => `${t.year}/${pad(t.month)}`).join(' '));
console.log();

// ── ユーティリティ ──────────────────────────────────────────────────────────
function pad(n) { return String(n).padStart(2, '0'); }

function toH(timeStr) {
  const m = String(timeStr).match(/(\d{1,2})[：:時](\d{2})/);
  if (!m) return null;
  return parseInt(m[1]) + parseInt(m[2]) / 60;
}

function dateStr(y, m, d) { return `${y}-${pad(m)}-${pad(d)}`; }

function inTargetRange(y, m) {
  return targetMonths.some(t => t.year === y && t.month === m);
}

async function fetchText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GaienmaeBot/1.0)' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res.text();
}

// ── 神宮球場 (JSON) ──────────────────────────────────────────────────────────
async function scrapeJingu() {
  console.log('[神宮球場] JSON取得中...');
  const data = await fetch('https://www.jingu-stadium.com/event/json/data.json').then(r => r.json());
  const events = [];

  for (const block of data.flat()) {
    const year = block.year;
    for (const ym of (block.yearData || [])) {
      const month = ym.month;
      if (!inTargetRange(year, month)) continue;   // 対象月のみ

      for (const dm of (ym.monthData || [])) {
        const day = dm.day;
        for (const ev of (dm.dayData || [])) {
          const [hh, mm] = ev.time.split(':').map(Number);
          const startH = hh + mm / 60;
          const cat = ev.category || '';

          let title = cat;
          if (ev.value && ev.value[0]) {
            const v = ev.value[0];
            const m1 = (v.team1 || '').match(/alt='([^']+)'/);
            const m2 = (v.team2 || '').match(/alt='([^']+)'/);
            if (m1 && m2) title = `${m1[1]} vs ${m2[1]}`;
            else if (v.title) title = v.title;
          }

          const { openOffset, dur } = jinguDur(cat);
          events.push({ date: dateStr(year, month, day), venue: 'jingu', title, open: startH - openOffset, start: startH, dur });
        }
      }
    }
  }
  console.log(`[神宮球場] ${events.length}件`);
  return events;
}

function jinguDur(cat) {
  if (cat === 'プロ野球')        return { openOffset: 1.0, dur: 3.0 };
  if (cat.includes('大学野球'))  return { openOffset: 0.5, dur: 4.0 };
  return { openOffset: 0.5, dur: 1.5 };
}

// ── 国立競技場 (JNS-E HTML) ──────────────────────────────────────────────────
// 試合・大会・公演は「カレンダー」タブ、場内企画などは「イベント」タブに載るため両方を取得する
const MUFG_TABS = ['calendar', 'event'];
const MUFG_FROM = '2027-01-01'; // これより前の国立競技場の予定は載せない

async function scrapeMUFG() {
  const events = [];
  const seen   = new Set();
  console.log('[国立競技場] HTML取得中...');

  // カレンダーを先に処理し、イベントタブ側の同日・同名の予定を重複として除く
  for (const tab of MUFG_TABS) {
    let tabCount = 0;
    for (const { year, month } of targetMonths) {
      if (dateStr(year, month, 31) < MUFG_FROM) continue;
      const label = `${tab} ${year}/${pad(month)}`;
      let html;
      try { html = await fetchText(`https://jns-e.com/${tab}/page/${year}${pad(month)}/`); }
      catch (e) { console.warn(`  ${label}: スキップ (${e.message})`); continue; }

      let count = 0;
      for (const ev of parseMufgPage(html, tab)) {
        const [y, m] = ev.date.split('-').map(Number);
        const key = `${ev.date}|${ev.title.normalize('NFKC').replace(/\s+/g, '')}`;
        if (ev.date < MUFG_FROM || !inTargetRange(y, m) || seen.has(key)) continue;
        seen.add(key);
        events.push(ev);
        count++;
      }
      tabCount += count;
      console.log(`  ${label}: ${count}件`);
    }
    if (tab === 'calendar' && tabCount === 0) {
      console.warn('  警告: カレンダータブから1件も取得できませんでした (ページ構造の変更の可能性)');
    }
  }
  console.log(`[国立競技場] 計${events.length}件`);
  return events;
}

function htmlToText(html) {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
}

// 一覧ページ1枚分 → イベント配列 (両タブとも <li><a> の中に 日程/開始時間 の dt/dd を持つ)
function parseMufgPage(html, tab) {
  const events = [];
  const itemRe = new RegExp(`<li[^>]*>\\s*<a href="/${tab}/[^"]+"[\\s\\S]*?</a>\\s*</li>`, 'g');

  for (const [raw] of html.matchAll(itemRe)) {
    const titleM = raw.match(/<p class="p-(?:event-list__head|schedule-calendar-list__title)"[^>]*>([\s\S]*?)<\/p>/);
    const title  = titleM ? htmlToText(titleM[1]) : '';
    if (!title) continue;

    let schedule = '', timeText = '';
    for (const [, dt, dd] of raw.matchAll(/<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g)) {
      const name = htmlToText(dt);
      if (name === '日程')     schedule = htmlToText(dd);
      if (name === '開始時間') timeText = htmlToText(dd);
    }

    // "2026 10/10 土 2026 10/11 日"
    let dates = [...schedule.matchAll(/(\d{4})\s*(\d{1,2})\/(\d{1,2})/g)]
      .map(m => dateStr(+m[1], +m[2], +m[3]));
    // カレンダーの2つの日付は開催期間の初日と最終日なので、間の日も埋める
    if (tab === 'calendar' && dates.length === 2) dates = daysBetween(dates[0], dates[1]);

    const baseDur = raw.includes('スポーツ') ? 2.0 : 2.5;
    for (const date of new Set(dates)) {
      events.push({ date, venue: 'mufg', title, ...parseMufgTime(timeText, date, baseDur) });
    }
  }
  return events;
}

function daysBetween(from, to) {
  const days = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += 86400000) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  return days;
}

// 開始時間欄の自由記述 → { open, start, dur }。読み取れなければ全て null (時刻未掲載として表示)
function parseMufgTime(text, date, baseDur) {
  const none = { open: null, start: null, dur: null };
  let t = text.normalize('NFKC');

  // "11/28(土)開場15:30/開演17:30 11/29(日)開場15:00/開演17:00" のような日付別の指定
  const marks = [...t.matchAll(/(?:\d{4}年)?(\d{1,2})(?:月(\d{1,2})日|\/(\d{1,2})(?!\d))(?:\([^)]*\))?/g)];
  if (marks.length) {
    const [, mo, da] = date.split('-').map(Number);
    const i = marks.findIndex(m => +m[1] === mo && +(m[2] || m[3]) === da);
    if (i < 0) return none;
    t = t.slice(marks[i].index + marks[i][0].length, marks[i + 1]?.index);
  }

  // 時刻ごとに見出しを対応付ける。"開場 15:00" (前置き) と "19:00 キックオフ" (後置き) がある
  const found = [...t.matchAll(/\d{1,2}:\d{2}/g)];
  if (!found.length) return none;
  const labelAfter = !/[^\s(\[・/]/.test(t.slice(0, found[0].index));
  const times = found.map((m, i) => {
    const end    = m.index + m[0].length;
    const before = t.slice(i ? found[i - 1].index + found[i - 1][0].length : 0, m.index);
    const after  = t.slice(end, found[i + 1]?.index);
    return { h: toH(m[0]), label: labelAfter ? after : before, isRangeEnd: i > 0 && /^\s*[~〜\-–ー]\s*$/.test(before) };
  }).filter(x => !x.isRangeEnd);

  const isEntry = x => /開場|受付/.test(x.label);
  const main    = times.filter(x => !isEntry(x) && /開演|キックオフ|競技開始|試合/.test(x.label));
  const starts  = main.length ? main : times.filter(x => !isEntry(x));
  const entry   = times.find(x => x.label.includes('開場')) || times.find(isEntry);

  if (!starts.length) {
    // 受付時刻だけの催しは受付開始を開始とみなす。開場時刻だけなら開始は未掲載のまま
    const reception = times.find(x => x.label.includes('受付'));
    return reception ? { open: reception.h, start: reception.h, dur: baseDur } : none;
  }

  const start = starts[0].h;
  const last  = Math.max(...starts.map(x => x.h));
  // 開場時刻の掲載がなければ1時間前と推定
  const open  = entry && entry.h <= start ? entry.h : start - 1.0;
  // 第2試合などがあれば最後の開始時刻から終了を推定
  return { open, start, dur: last - start + baseDur };
}

// ── 秩父宮 (HTML リスト + 個別ページ) ──────────────────────────────────────
async function scrapeChichibunomiya() {
  console.log('[秩父宮] リスト取得中...');
  const html  = await fetchText('https://www.jpnsport.go.jp/chichibunomiya/event/tabid/59/Default.aspx');
  const rows  = [...html.matchAll(/<tr[\s\S]*?<\/tr>/g)];
  const links = [];

  for (const row of rows) {
    const dateM = row[0].match(/(\d{4})\/(\d{2})\/(\d{2})/);
    const linkM = row[0].match(/href="([^"]+(?:&amp;|&)?eid=\d+[^"]*)"/);
    const nameM = row[0].match(/<a[^>]*>([\s\S]*?)<\/a>/);
    if (!dateM || !linkM) continue;

    const [, y, m, d] = dateM;
    const evY = parseInt(y), evM = parseInt(m), evD = parseInt(d);
    if (!inTargetRange(evY, evM)) continue;

    const title  = nameM ? nameM[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';
    const rawUrl = linkM[1].replace(/&amp;/g, '&');
    const url    = rawUrl.startsWith('http') ? rawUrl : `https://www.jpnsport.go.jp${rawUrl}`;
    links.push({ date: dateStr(evY, evM, evD), url, title });
  }

  console.log(`[秩父宮] ${links.length}件の個別ページを並列取得中...`);

  const results = await Promise.all(links.map(async ({ date, url, title }) => {
    try {
      const detail = await fetchText(url);
      const text   = detail.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

      const openM  = text.match(/開場時間\s*([\d：:時]+|未定)/);
      const startM = text.match(/開始時間[\s\S]*?(\d{1,2}[：:]\d{2})/);

      const start = startM ? toH(startM[1]) : null;
      let   open  = openM && openM[1] !== '未定' ? toH(openM[1]) : null;
      if (start !== null && open === null) open = start - 0.5;

      // 開始時間以降に複数試合がある場合は最後の時刻を終了推定に使う
      let lastStart = start;
      if (startM) {
        const afterStart = text.substring(text.indexOf(startM[0]));
        const allTimes = [...afterStart.matchAll(/\d{1,2}[：:]\d{2}/g)].map(m => toH(m[0])).filter(h => h !== null);
        if (allTimes.length > 0) lastStart = Math.max(...allTimes);
      }

      return { date, venue: 'rugby', title, open, start, lastStart };
    } catch { return null; }
  }));

  const events = [];
  for (const ev of results) {
    if (!ev || ev.start === null) continue;
    const isUniversity = ev.title.includes('大学') || ev.title.includes('セブンズ');
    const baseDur = isUniversity ? 6.0 : 2.0;
    const dur = ev.lastStart > ev.start ? (ev.lastStart - ev.start + 2.0) : baseDur;
    events.push({ date: ev.date, venue: 'rugby', title: ev.title, open: ev.open, start: ev.start, dur });
  }
  console.log(`[秩父宮] ${events.length}件`);
  return events;
}

// ── メイン ──────────────────────────────────────────────────────────────────
async function main() {
  console.log('=== 外苑前 スクレイパー ===\n');
  const t0 = Date.now();

  const [jingu, mufg, rugby] = await Promise.all([
    scrapeJingu(),
    scrapeMUFG(),
    scrapeChichibunomiya(),
  ]);

  const all = [...jingu, ...mufg, ...rugby];
  all.sort((a, b) => a.date.localeCompare(b.date));

  const generated = new Date().toLocaleString('ja-JP');
  const js = `// 自動生成 — ${generated}
// 青年館は手動管理 (index.html の MANUAL_EVENTS)
window.SCRAPED_EVENTS_UPDATED = "${generated}";
window.SCRAPED_EVENTS = ${JSON.stringify(all, null, 2)};
`;
  fs.writeFileSync(OUT_FILE, js, 'utf8');

  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n✓ ${all.length}件を events.js に書き出し (${sec}秒)`);
}

if (require.main === module) {
  main().catch(err => { console.error('エラー:', err.message); process.exit(1); });
}

module.exports = { parseMufgPage, parseMufgTime, scrapeMUFG };
