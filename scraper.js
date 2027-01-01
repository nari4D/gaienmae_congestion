/**
 * 外苑前エリア イベントスクレイパー
 *
 * 取得対象: 神宮球場 / 国立競技場 / 秩父宮 / 青年館
 * 青年館の2026年以前の公演は index.html の MANUAL_EVENTS
 *
 * 使い方:
 *   node scraper.js              # 2ヶ月前から8ヶ月分
 *   node scraper.js 2026 5       # 2026年5月から4ヶ月分
 *   node scraper.js 2026 5 6     # 2026年5月から6ヶ月分
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { readHtmlTables, readImage } = require('./schedule_reader');

const OUT_FILE = path.join(__dirname, 'events.js');

// ── 対象月を決定 ─────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const now  = new Date();
// デフォルト: 2ヶ月前から8ヶ月分 (過去データが消えないよう)
let defaultYear  = now.getFullYear();
let defaultMonth = now.getMonth() + 1 - 2; // 2ヶ月前
if (defaultMonth <= 0) { defaultMonth += 12; defaultYear--; }
const startYear  = args[0] ? parseInt(args[0]) : defaultYear;
const startMonth = args[1] ? parseInt(args[1]) : defaultMonth;
const monthCount = args[2] ? parseInt(args[2]) : 8;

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
    signal: AbortSignal.timeout(30000),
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
      throw new Error('カレンダータブから1件も取得できません (ページ構造の変更の可能性)');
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

// ── 秩父宮 (月別ページ) ─────────────────────────────────────────────────────
async function scrapeChichibunomiya() {
  console.log('[秩父宮] HTML取得中...');
  const events = [];
  let fetched  = 0;

  for (const { year, month } of targetMonths) {
    const label = `${year}/${pad(month)}`;
    let html;
    try { html = await fetchText(`https://www.jpnsport.go.jp/rugby/event/${year}${pad(month)}.html`); }
    catch (e) { console.warn(`  ${label}: スキップ (${e.message})`); continue; }
    fetched++;

    const found = parseRugbyPage(html).filter(ev => {
      const [y, m] = ev.date.split('-').map(Number);
      return inTargetRange(y, m);
    });
    events.push(...found);
    console.log(`  ${label}: ${found.length}件`);
  }

  if (fetched === 0) throw new Error('月別ページを1つも取得できません (URL変更の可能性)');
  if (events.length === 0) throw new Error('予定を1件も読み取れません (ページ構造の変更の可能性)');
  console.log(`[秩父宮] 計${events.length}件`);
  return events;
}

function parseRugbyPage(html) {
  const events = [];
  for (const [raw] of html.matchAll(/<li class="event-list__item"[\s\S]*?<\/li>/g)) {
    const titleM = raw.match(/<h3 class="event-list__title"[^>]*>([\s\S]*?)<\/h3>/);
    const dateM  = raw.match(/<time[^>]*datetime="(\d{4}-\d{2}-\d{2})/);
    const title  = titleM ? htmlToText(titleM[1]) : '';
    if (!title || !dateM) continue;

    // "開場時間 10時30分 開始時間 12時00分" (どちらも未掲載のことがある)
    const text   = htmlToText(raw);
    const openM  = text.match(/開場時間\s*(\d{1,2}[：:時]\d{2})/);
    const startM = text.match(/開始時間\s*(\d{1,2}[：:時]\d{2})/);
    const start  = startM ? toH(startM[1]) : null;
    let   open   = openM ? toH(openM[1]) : null;
    if (start !== null && open === null) open = start - 0.5; // 開場時刻の掲載なし→30分前と推定

    // 試合ごとに1件ずつ載るため1試合2時間。7人制の大会は1日がかり
    const dur = start === null ? null : (/セブンズ|7人制/.test(title) ? 6.0 : 2.0);
    events.push({ date: dateM[1], venue: 'rugby', title, open, start, dur });
  }
  return events;
}

// ── 青年館 (公演案内ページ) ─────────────────────────────────────────────────
// 日程は公演案内ページから自動取得。開演時刻は同ページに載らないため、
// リンク先の公演公式ページから 表 → SEINEN_TIMES (確認済みの控え) → 画像 の順に読み取る。
// どれも読めなければ前回取れた時刻を使い、それもなければ「時刻未掲載」と表示する
const SEINEN_URL  = 'https://seinenkan-hall.com/performance';
const SEINEN_FROM = '2027-01-01'; // これより前は index.html の MANUAL_EVENTS
const SEINEN_OPEN_LEAD = 0.75;    // 開場時刻の掲載がなければ45分前と推定
const SEINEN_DUR       = 2.5;     // 上演時間の推定

// 公式で確認した時刻表の控え (自動で読めなかったときに使う)
// title: 公演名に含まれる文字列 / days: 日付 → 開演時刻。期間内で days にない日は休演日
const SEINEN_TIMES = [
  { title: 'SCORE!!', days: { // https://contentsbusiness.aoi-pro.com/aoistage/work/score2027/
    '2027-01-09': [18], '2027-01-10': [13, 18], '2027-01-11': [13, 18],
    '2027-01-13': [13, 18], '2027-01-14': [13], '2027-01-15': [13, 18],
  } },
  { title: '地雷グリコ', days: { // https://stage-guriko.com/
    '2027-01-22': [13.5, 18.5], '2027-01-23': [13, 18], '2027-01-24': [12, 17],
  } },
  { title: 'Lady Duke', days: { // https://ladyduke2027.com/schedule.html
    '2027-02-05': [18.5], '2027-02-06': [13, 17], '2027-02-07': [13], '2027-02-09': [18.5],
    '2027-02-10': [14], '2027-02-11': [13], '2027-02-12': [14], '2027-02-13': [13, 17], '2027-02-14': [13],
  } },
  { title: '9 to 5', days: { // https://9to5.jp/ (貸切公演を含む)
    '2027-02-23': [18], '2027-02-24': [13], '2027-02-25': [13], '2027-02-27': [12, 17], '2027-02-28': [13],
    '2027-03-01': [13], '2027-03-02': [13], '2027-03-03': [13, 18], '2027-03-05': [13], '2027-03-06': [12, 17],
    '2027-03-07': [12, 17], '2027-03-08': [13], '2027-03-09': [13, 18], '2027-03-10': [13],
  } },
  { title: 'EARTH MIND', open: 0.75, days: { // https://www.t-stone.com/news/detail/4VK5twpqYZjkVM6seoSd
    '2027-03-12': [18],
  } },
  { title: 'にぎたつの海に月出づ', days: { // https://kageki.hankyu.co.jp/revue/2027/nigitatsunoumi/schedule_seinenkan.html (貸切公演を含む)
    '2027-04-05': [15], '2027-04-06': [11, 15], '2027-04-07': [11, 15], '2027-04-09': [13], '2027-04-10': [11, 15],
    '2027-04-11': [11, 15], '2027-04-12': [13], '2027-04-13': [11, 15], '2027-04-14': [13],
  } },
];

async function scrapeSeinen() {
  console.log('[青年館] HTML取得中...');
  const cards = parseSeinenPage(await fetchText(SEINEN_URL));
  if (!cards.length) throw new Error('公演を1件も読み取れません (ページ構造の変更の可能性)');

  const first = dateStr(targetMonths[0].year, targetMonths[0].month, 1);
  const events = [];
  for (const card of cards) {
    if (!card.dates.length) { console.warn(`  日程を読み取れません: ${card.title} (${card.schedule})`); continue; }
    const dates = card.dates.filter(d => d >= SEINEN_FROM && d >= first);
    if (!dates.length) continue;

    const found = await findSeinenTimes(card);
    if (found) console.log(`  ${card.title}: ${found.from}`);

    const untimed = [];
    for (const date of dates) {
      const base = { date, venue: 'seinen', title: card.title };
      const shows = found && found.days[date];
      if (shows) { // 空配列は休演日
        shows.forEach((show, k) => events.push({
          ...base, title: card.title + (shows.length === 2 ? [' 昼', ' 夜'][k] : ''), ...show, dur: SEINEN_DUR,
        }));
        continue;
      }
      const prev = previousEvents().filter(ev => ev.venue === 'seinen' && ev.date === date && ev.start !== null
        && ev.title.replace(/ [昼夜]$/, '') === card.title);
      if (prev.length) { events.push(...prev); continue; }
      events.push({ ...base, open: null, start: null, dur: null });
      untimed.push(date);
    }
    if (untimed.length) console.warn(`  時刻未掲載 ${untimed.length}日: ${card.title} ${card.url}`);
  }
  console.log(`[青年館] 計${events.length}件`);
  return events;
}

// 公演の開演時刻を探す → { from, days: { 日付: [{ open, start }] } } または null
async function findSeinenTimes(card) {
  const { dates } = card;
  const pack = (from, days, lead = SEINEN_OPEN_LEAD) => ({
    from, days: Object.fromEntries(Object.entries(days).map(([d, hs]) => [d, hs.map(h => ({ open: h - lead, start: h }))])),
  });

  const pages = card.url ? await fetchShowPages(card) : [];
  for (const { html } of pages) {
    const days = readHtmlTables(html, dates);
    if (days) return pack('公式ページの表', days);
    if (dates.length === 1) {
      const show = findShowTime(htmlToText(html), dates[0]);
      if (show) return { from: '公式ページの本文', days: { [dates[0]]: [show] } };
    }
  }

  const table = SEINEN_TIMES.find(t => card.title.includes(t.title) && Object.keys(t.days).some(d => dates.includes(d)));
  if (table) {
    const known = Object.keys(table.days).sort();
    const days  = {};
    for (const d of dates) {
      if (table.days[d]) days[d] = table.days[d];
      else if (d > known[0] && d < known[known.length - 1]) days[d] = []; // 休演日
    }
    return pack('登録済みの時刻表', days, table.open);
  }

  const images = new Set();
  for (const { url, html } of pages) {
    for (const [tag] of html.matchAll(/<img[^>]+>/gi)) {
      const src = (tag.match(/\s(?:data-src|src)="([^"]+)"/i) || [])[1];
      if (src && /sche|hoshi|calendar|timetable|time_?table|nittei|日程|スケジュール|星取|公演/i.test(tag) && !/\.svg/i.test(src)) {
        try { images.add(new URL(src.replace(/&amp;/g, '&'), url).href); } catch { /* 不正なURL */ }
      }
    }
  }
  for (const src of [...images].filter(u => /^https?:/.test(u)).slice(0, 8)) {
    try {
      const res = await fetch(src, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 15e6) continue;
      const days = readImage(buf, dates);
      if (days) return pack('日程表の画像', days);
    } catch (e) { console.warn(`  ${card.title}: 画像を読めません (${src} ${e.message.split('\n')[0]})`); }
  }
  return null;
}

// 公演ページと、そこからリンクされた同じサイトの日程・チケットのページ
async function fetchShowPages(card) {
  let html;
  try { html = await fetchText(card.url); }
  catch (e) { console.warn(`  ${card.title}: 公演ページを読めません (${e.message})`); return []; }

  const links = new Set();
  for (const [, href, body] of html.matchAll(/<a[^>]+href="([^"#]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)) {
    if (!/sche|ticket|stage|outline|calendar|日程|スケジュール|公演|チケット/i.test(href + htmlToText(body))) continue;
    try {
      const u = new URL(href.replace(/&amp;/g, '&'), card.url);
      if (u.host === new URL(card.url).host && u.href !== card.url && !/\.(?:pdf|jpe?g|png|webp|zip)$/i.test(u.pathname)) links.add(u.href);
    } catch { /* 不正なURL */ }
  }
  // 公演ページと同じ階層にあるものを優先する
  const base = card.url.replace(/[^/]*$/, '');
  const subs = [...links].sort((a, b) => b.startsWith(base) - a.startsWith(base)).slice(0, 6);
  const rest = await Promise.all(subs.map(async url => {
    try { return { url, html: await fetchText(url) }; } catch { return null; }
  }));
  return [{ url: card.url, html }, ...rest.filter(Boolean)];
}

// 公開中・終了の両方のカードを読む
function parseSeinenPage(html) {
  const cards = [];
  for (const [raw] of html.matchAll(/<li class="performanceCard">[\s\S]*?<\/li>/g)) {
    const titleM = raw.match(/<h3 class="performanceCard-tit"[^>]*>([\s\S]*?)<\/h3>/);
    const timeM  = raw.match(/<div class="performanceCard-time"[^>]*>([\s\S]*?)<\/div>/);
    const urlM   = raw.match(/<a[^>]*href="(https?:[^"]+)"/);
    if (!titleM || !timeM) continue;
    // 「⽉」「⼼」など見た目が同じ別文字 (康熙部首) を通常の漢字に直す
    const title    = htmlToText(titleM[1]).replace(/[\u2E80-\u2FDF]/g, c => c.normalize('NFKC'));
    const schedule = htmlToText(timeM[1]);
    cards.push({ title, schedule, url: urlM ? urlM[1].replace(/&amp;/g, '&') : '', dates: parseSeinenDates(schedule) });
  }
  return cards;
}

// "2027年1月9日(土)〜1月15日(金)" は間の日も埋め、"11月17日（火）・18日（水）" は列挙された日だけにする
function parseSeinenDates(text) {
  const t = text.normalize('NFKC');
  const dates = [];
  let y = null, m = null, end = 0;
  for (const k of t.matchAll(/(?:(\d{4})年\s*)?(?:(\d{1,2})月\s*)?(\d{1,2})日/g)) {
    const month = k[2] ? +k[2] : m;
    if (k[1]) y = +k[1];
    else if (y && m && month < m) y++; // 年またぎ
    m = month;
    if (!y || !m) return [];
    const date = dateStr(y, m, +k[3]);
    const isRange = dates.length && /[~〜\-–—−ー]/.test(t.slice(end, k.index));
    if (isRange) dates.push(...daysBetween(dates[dates.length - 1], date).slice(1));
    else dates.push(date);
    end = k.index + k[0].length;
  }
  return [...new Set(dates)];
}

// 公演ページの本文から、その日付の直後にある開演時刻を読む。会場が青年館と確認できなければ採用しない
function findShowTime(text, date) {
  const t = text.normalize('NFKC');
  const [, mo, da] = date.split('-').map(Number);
  for (const k of t.matchAll(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)) {
    if (+k[1] !== mo || +k[2] !== da) continue;
    const near = t.slice(k.index + k[0].length, k.index + k[0].length + 200).split(/\d{1,2}\s*月\s*\d{1,2}\s*日/)[0];
    const startM = near.match(/(?:開演|START)\s*:?\s*(\d{1,2}:\d{2})/i);
    if (!startM || !near.includes('青年館')) continue;
    const openM = near.match(/(?:開場|OPEN)\s*:?\s*(\d{1,2}:\d{2})/i);
    const start = toH(startM[1]);
    return { open: openM ? toH(openM[1]) : start - SEINEN_OPEN_LEAD, start, dur: SEINEN_DUR };
  }
  return null;
}

// ── 祝日 (内閣府のCSV) ───────────────────────────────────────────────────────
const HOLIDAY_URL  = 'https://www8.cao.go.jp/chosei/shukujitsu/syukujitsu.csv';
const HOLIDAY_FROM = '2026-01-01';

async function scrapeHolidays() {
  try {
    const res = await fetch(HOLIDAY_URL, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const holidays = parseHolidays(new TextDecoder('shift_jis').decode(await res.arrayBuffer()));
    const count = Object.keys(holidays).length;
    if (!count) throw new Error('祝日を1件も読み取れません');
    console.log(`[祝日] ${count}日`);
    return holidays;
  } catch (e) {
    console.error(`警告: 祝日の取得に失敗。前回のデータを残します (${e.message})`);
    const m = fs.readFileSync(OUT_FILE, 'utf8').match(/window\.HOLIDAYS = (\{[^}]*\});/);
    return m ? JSON.parse(m[1]) : {};
  }
}

function parseHolidays(csv) {
  const holidays = {};
  for (const [, y, m, d, name] of csv.matchAll(/^(\d{4})\/(\d{1,2})\/(\d{1,2}),([^\r\n]+)/gm)) {
    holidays[dateStr(+y, +m, +d)] = name.trim();
  }
  // CSVでは振替休日も国民の休日も「休日」とだけ書かれる。日曜の祝日から続いていれば振替休日
  for (const date of Object.keys(holidays).filter(d => holidays[d] === '休日')) {
    let t = Date.parse(date), isSubstitute = false;
    while (holidays[new Date(t -= 86400000).toISOString().slice(0, 10)]) {
      if (new Date(t).getUTCDay() === 0) isSubstitute = true;
    }
    holidays[date] = isSubstitute ? '振替休日' : '国民の休日';
  }
  return Object.fromEntries(Object.entries(holidays).filter(([d]) => d >= HOLIDAY_FROM));
}

// ── メイン ──────────────────────────────────────────────────────────────────
// 1会場の取得に失敗しても他会場の更新は止めず、その会場は前回のデータを残す
async function orPrevious(venue, scrape) {
  try { return await scrape(); }
  catch (e) {
    const prev = previousEvents().filter(ev => ev.venue === venue);
    console.error(`警告: ${venue} の取得に失敗。前回の${prev.length}件を残します (${e.message})`);
    return prev;
  }
}

function previousEvents() {
  const m = fs.readFileSync(OUT_FILE, 'utf8').match(/window\.SCRAPED_EVENTS = (\[[\s\S]*\]);/);
  return m ? JSON.parse(m[1]) : [];
}

async function main() {
  console.log('=== 外苑前 スクレイパー ===\n');
  const t0 = Date.now();

  const holidaysTask = scrapeHolidays();
  const all = (await Promise.all([
    orPrevious('jingu', scrapeJingu),
    orPrevious('mufg',  scrapeMUFG),
    orPrevious('rugby', scrapeChichibunomiya),
    orPrevious('seinen', scrapeSeinen),
  ])).flat();
  all.sort((a, b) => a.date.localeCompare(b.date));

  const holidays = await holidaysTask;
  const generated = new Date().toLocaleString('ja-JP');
  const js = `// 自動生成 — ${generated}
// 青年館の2026年以前は index.html の MANUAL_EVENTS
window.SCRAPED_EVENTS_UPDATED = "${generated}";
window.SCRAPED_EVENTS = ${JSON.stringify(all, null, 2)};
window.HOLIDAYS = ${JSON.stringify(holidays, null, 2)};
`;
  fs.writeFileSync(OUT_FILE, js, 'utf8');

  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n✓ ${all.length}件を events.js に書き出し (${sec}秒)`);
}

if (require.main === module) {
  main().catch(err => { console.error('エラー:', err.message); process.exit(1); });
}

module.exports = { parseMufgPage, parseMufgTime, scrapeMUFG, parseRugbyPage, scrapeChichibunomiya, parseSeinenPage, parseSeinenDates, findShowTime, parseHolidays };
