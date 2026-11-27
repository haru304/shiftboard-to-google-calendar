/**
 * シフトボード → Googleカレンダー（メイン）自動反映
 *
 * しくみ：iPhoneの「シフトボード」カレンダー（iCloudの公開カレンダー）のURLを
 * 15分ごとに読みに行き、今日以降のシフトをメインカレンダーにそろえる。
 *   - シフトボードで増えた → メインに足す
 *   - 時間・場所が変わった → メインも直す
 *   - シフトボードで消えた → メインからも消す
 * メインに入れた予定には目印（タグ）を付けるので、自分で入れた私的な予定には触らない。
 * 読めなくなったら（公開カレンダーが切れた等）Gmailに知らせる（1日1通まで）。
 *
 * 使い方は README.md を見る。
 */

// ▼ ここにiPhoneで出した共有リンク（webcal://… のままでよい）を貼る
const ICS_URL = 'ここに共有リンクを貼る';

// ▼ 設定
const CONFIG = {
  calendarId: '',        // 入れ先のカレンダーID。空ならメインのカレンダー
  colorId: '8',          // シフトの色（8＝グラファイト）。1〜11。空にするとカレンダーの色のまま
                         // ※シラカバ・コバルトなどの新しい色はAPIで指定できない
  reminders: false,      // 通知なし
  daysAhead: 400,        // 今日から何日先までそろえるか
  tagKey: 'shiftboardUid',
  notifyOnFailure: true, // 読めなくなったらGmailに知らせる
};

const TZ_OFFSET = '+09:00'; // シフトは日本時間で扱う

// ─────────────── 入口 ───────────────

/** 最初に1回だけ手で実行する：15分ごとの自動実行を登録して、そのまま1回同期する */
function setup() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'syncShifts')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncShifts').timeBased().everyMinutes(15).create();
  syncShifts();
}

/** 自動実行の本体 */
function syncShifts() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30 * 1000)) return;
  try {
    let shifts;
    try {
      shifts = fetchShifts_();
    } catch (e) {
      reportFailure_(String(e && e.message || e));
      return;
    }
    const cal = CONFIG.calendarId
      ? CalendarApp.getCalendarById(CONFIG.calendarId)
      : CalendarApp.getDefaultCalendar();
    if (!cal) throw new Error('カレンダーが見つかりません: ' + CONFIG.calendarId);
    const result = applyShifts_(cal, shifts, new Date());
    clearFailure_();
    console.log(JSON.stringify(result));
  } finally {
    lock.releaseLock();
  }
}

// ─────────────── 読み込み ───────────────

function fetchShifts_() {
  if (!ICS_URL || ICS_URL.indexOf('://') < 0) throw new Error('ICS_URL が未設定です');
  const url = ICS_URL.replace(/^webcal:\/\//i, 'https://');
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
  const code = res.getResponseCode();
  if (code !== 200) throw new Error('共有リンクが読めません（HTTP ' + code + '）。iPhoneの「公開カレンダー」が切れた可能性があります');
  const text = res.getContentText('UTF-8');
  if (text.indexOf('BEGIN:VCALENDAR') < 0) throw new Error('共有リンクの中身がカレンダーではありません');
  const shifts = parseIcs(text);
  // 公開が切れても空のカレンダーが返ることがあるので、0件も「止まった」として扱う
  if (shifts.length === 0) throw new Error('共有リンクにシフトが1件もありません。iPhoneの「公開カレンダー」が切れた可能性があります');
  return shifts;
}

/** ICSの文字列 → [{uid, title, location, description, start: Date, end: Date, allDay}] */
function parseIcs(text) {
  // 折り返し行（先頭が空白・タブ）をつなげる
  const lines = text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const events = [];
  let cur = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = {}; continue; }
    if (line === 'END:VEVENT') {
      if (cur && cur.uid && cur.start) {
        if (!cur.end) cur.end = cur.allDay ? new Date(cur.start.getTime() + 86400000) : cur.start;
        events.push(cur);
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const head = line.slice(0, idx);
    const value = line.slice(idx + 1);
    const name = head.split(';')[0].toUpperCase();
    const params = head.toUpperCase();
    switch (name) {
      case 'UID': cur.uid = value.trim(); break;
      case 'SUMMARY': cur.title = unescape_(value); break;
      case 'LOCATION': cur.location = unescape_(value); break;
      case 'DESCRIPTION': cur.description = unescape_(value); break;
      case 'STATUS': cur.status = value.trim().toUpperCase(); break;
      case 'DTSTART': {
        const d = parseIcsDate_(value, params);
        cur.start = d.date; cur.allDay = d.allDay; break;
      }
      case 'DTEND': cur.end = parseIcsDate_(value, params).date; break;
    }
  }
  return events.filter(e => e.status !== 'CANCELLED').map(e => ({
    uid: e.uid,
    title: e.title || 'シフト',
    location: e.location || '',
    description: e.description || '',
    start: e.start,
    end: e.end,
    allDay: !!e.allDay,
  }));
}

function unescape_(s) {
  return s.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1').trim();
}

/** 20261201T180000Z / TZID=Asia/Tokyo:20261201T180000 / VALUE=DATE:20261201 を読む */
function parseIcsDate_(value, params) {
  const v = value.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) throw new Error('日付が読めません: ' + v);
  const [, y, mo, d, h, mi, s, z] = m;
  if (h === undefined) {
    return { date: new Date(y + '-' + mo + '-' + d + 'T00:00:00' + TZ_OFFSET), allDay: true };
  }
  const iso = y + '-' + mo + '-' + d + 'T' + h + ':' + mi + ':' + (s || '00');
  // Z付きはUTC。TZID付き・時刻だけ（浮動）は日本時間とみなす
  return { date: new Date(iso + (z ? 'Z' : TZ_OFFSET)), allDay: false };
}

// ─────────────── メインカレンダーへの反映 ───────────────

/**
 * shifts を cal にそろえる。今日0時〜daysAhead日先の範囲だけを触る。
 * 戻り値：{added, updated, recolored, deleted, kept}
 */
function applyShifts_(cal, shifts, now) {
  const from = startOfDayJst_(now);
  const to = new Date(from.getTime() + CONFIG.daysAhead * 86400000);
  const wanted = shifts.filter(s => s.end > from && s.start < to);

  // メインにある「目印つき」の予定（＝前にこのスクリプトが入れたもの）
  const existing = {};
  const dupes = [];
  cal.getEvents(from, to).forEach(ev => {
    const uid = ev.getTag(CONFIG.tagKey);
    if (!uid) return;
    if (existing[uid]) dupes.push(ev); else existing[uid] = ev;
  });

  const result = { added: 0, updated: 0, recolored: 0, deleted: 0, kept: 0 };
  const seen = {};
  for (const s of wanted) {
    if (seen[s.uid]) continue;
    seen[s.uid] = true;
    const ev = existing[s.uid];
    if (!ev) {
      createEvent_(cal, s);
      result.added++;
    } else if (needsUpdate_(ev, s)) {
      ev.deleteEvent();          // 終日⇔時間つきの切り替えにも対応できるよう作り直す
      createEvent_(cal, s);
      result.updated++;
    } else if (CONFIG.colorId && ev.getColor() !== CONFIG.colorId) {
      ev.setColor(CONFIG.colorId); // 色の設定を変えたとき・画面で色を変えられたときは色だけ直す
      result.recolored++;
    } else {
      result.kept++;
    }
  }
  // シフトボードから消えたもの・重複を消す。
  // ただし読み込んだシフトが0件のときは、読み込みの不具合かもしれないので消さない
  if (wanted.length > 0) {
    Object.keys(existing).forEach(uid => {
      if (!seen[uid]) { existing[uid].deleteEvent(); result.deleted++; }
    });
  }
  dupes.forEach(ev => { ev.deleteEvent(); result.deleted++; });
  return result;
}

function createEvent_(cal, s) {
  const opts = { location: s.location, description: s.description };
  const ev = s.allDay
    ? cal.createAllDayEvent(s.title, s.start, s.end, opts)
    : cal.createEvent(s.title, s.start, s.end, opts);
  ev.setTag(CONFIG.tagKey, s.uid);
  if (CONFIG.colorId) ev.setColor(CONFIG.colorId);
  if (!CONFIG.reminders) ev.removeAllReminders();
  return ev;
}

function needsUpdate_(ev, s) {
  return ev.getTitle() !== s.title
    || (ev.getLocation() || '') !== s.location
    || (ev.getDescription() || '') !== s.description
    || ev.isAllDayEvent() !== s.allDay
    || ev.getStartTime().getTime() !== s.start.getTime()
    || ev.getEndTime().getTime() !== s.end.getTime();
}

function startOfDayJst_(now) {
  const jst = new Date(now.getTime() + 9 * 3600000);
  const ymd = jst.toISOString().slice(0, 10);
  return new Date(ymd + 'T00:00:00' + TZ_OFFSET);
}

// ─────────────── 止まったときの知らせ ───────────────

function reportFailure_(message) {
  console.error(message);
  if (!CONFIG.notifyOnFailure) return;
  const props = PropertiesService.getScriptProperties();
  const today = startOfDayJst_(new Date()).toISOString().slice(0, 10);
  if (props.getProperty('lastFailureMail') === today) return; // 1日1通まで
  MailApp.sendEmail(
    Session.getEffectiveUser().getEmail(),
    '【シフト自動反映】止まっています',
    message + '\n\n直し方：iPhoneの標準カレンダー →「シフトボード」の編集 →「公開カレンダー」をON。'
      + '共有リンクが変わったら、Apps Scriptの ICS_URL を新しいリンクに貼り替えて保存する。\n'
      + '直るまで、この知らせは1日1通届きます。'
  );
  props.setProperty('lastFailureMail', today);
  props.setProperty('failing', '1');
}

function clearFailure_() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('failing') === '1' && CONFIG.notifyOnFailure) {
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(),
      '【シフト自動反映】直りました', 'シフトボードの共有リンクがまた読めるようになりました。');
  }
  props.deleteProperty('failing');
  props.deleteProperty('lastFailureMail');
}

// Node でのテスト用（Apps Script では無視される）
if (typeof module !== 'undefined') {
  module.exports = { parseIcs, applyShifts_, startOfDayJst_, CONFIG };
}
