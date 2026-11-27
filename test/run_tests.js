// shift_sync.gs のロジックを Node で確かめるテスト（Googleには接続しない）。
// 実行： node test/run_tests.js
// カレンダーは下の FakeCalendar（メモリ上の模型）に差し替える。シフトは作り物のデータ（fixtures/sample.ics）。

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { parseIcs, applyShifts_, CONFIG } = require('../src/shift_sync.gs');

// ─── カレンダーの模型（CalendarApp の Calendar / CalendarEvent のうち使う部分だけ） ───

class FakeEvent {
  constructor(cal, title, start, end, opts, allDay) {
    this.cal = cal;
    this.title = title;
    this.start = start;
    this.end = end;
    this.location = (opts && opts.location) || '';
    this.description = (opts && opts.description) || '';
    this.allDay = allDay;
    this.tags = {};
    this.color = '';
    this.reminders = true;
  }
  getTag(k) { return this.tags[k] || null; }
  setTag(k, v) { this.tags[k] = v; return this; }
  getTitle() { return this.title; }
  getLocation() { return this.location; }
  getDescription() { return this.description; }
  isAllDayEvent() { return this.allDay; }
  getStartTime() { return this.start; }
  getEndTime() { return this.end; }
  getColor() { return this.color; }
  setColor(c) { this.color = c; return this; }
  removeAllReminders() { this.reminders = false; return this; }
  deleteEvent() { this.cal.events = this.cal.events.filter(e => e !== this); }
}

class FakeCalendar {
  constructor() { this.events = []; }
  createEvent(title, start, end, opts) {
    const ev = new FakeEvent(this, title, start, end, opts, false);
    this.events.push(ev);
    return ev;
  }
  createAllDayEvent(title, start, end, opts) {
    const ev = new FakeEvent(this, title, start, end, opts, true);
    this.events.push(ev);
    return ev;
  }
  getEvents(from, to) { return this.events.filter(e => e.end > from && e.start < to); }
}

// ─── テスト ───

const ics = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample.ics'), 'utf8').replace(/\n/g, '\r\n');
const NOW = new Date('2030-01-10T12:00:00+09:00');
const jst = d => new Date(d.getTime() + 9 * 3600000).toISOString().slice(0, 16).replace('T', ' ');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('ICSを読む（日本時間・UTC・終日・折り返し行・エスケープ・取り消し）', () => {
  const shifts = parseIcs(ics);
  const byUid = Object.fromEntries(shifts.map(s => [s.uid, s]));
  assert.strictEqual(shifts.length, 5, '取り消し（CANCELLED）は入れない');
  assert.ok(!byUid['shift-0005']);
  assert.strictEqual(jst(byUid['shift-0001'].start), '2030-01-10 18:00');
  assert.strictEqual(jst(byUid['shift-0002'].start), '2030-01-12 09:00', 'Z付きはUTCとして読む');
  assert.strictEqual(byUid['shift-0002'].description, '早番\nレジ担当, 品出し');
  assert.strictEqual(byUid['shift-0003'].title, '書店B（棚卸し・長め）', '折り返し行をつなげる');
  assert.strictEqual(byUid['shift-0004'].allDay, true);
  assert.strictEqual(jst(byUid['shift-0004'].start), '2030-01-15 00:00');
});

test('1回目：今日以降だけ入れ、自分の予定には触らない', () => {
  const cal = new FakeCalendar();
  cal.createEvent('自分の予定', new Date('2030-01-12T19:00:00+09:00'), new Date('2030-01-12T21:00:00+09:00'));
  const r = applyShifts_(cal, parseIcs(ics), NOW);
  assert.deepStrictEqual(r, { added: 4, updated: 0, recolored: 0, deleted: 0, kept: 0 });
  assert.ok(cal.events.some(e => e.title === '自分の予定'));
  const shifts = cal.events.filter(e => e.getTag(CONFIG.tagKey));
  assert.ok(!shifts.some(e => e.getTag(CONFIG.tagKey) === 'past-0001'), '過去のシフトは入れない');
  assert.ok(shifts.every(e => e.color === CONFIG.colorId && e.reminders === false), '色を付け、通知は消す');
});

test('2回目：何も変わっていなければ何もしない（重複しない）', () => {
  const cal = new FakeCalendar();
  applyShifts_(cal, parseIcs(ics), NOW);
  const r = applyShifts_(cal, parseIcs(ics), NOW);
  assert.deepStrictEqual(r, { added: 0, updated: 0, recolored: 0, deleted: 0, kept: 4 });
  assert.strictEqual(cal.events.length, 4);
});

test('時間の変更・削除・追加をそろえる', () => {
  const cal = new FakeCalendar();
  applyShifts_(cal, parseIcs(ics), NOW);
  const changed = ics
    .replace('20300113T170000', '20300113T150000')                     // shift-0003 の終わりを早める
    .replace(/BEGIN:VEVENT\r\nUID:shift-0004[\s\S]*?END:VEVENT\r\n/, '') // shift-0004 を消す
    .replace('END:VCALENDAR', 'BEGIN:VEVENT\r\nUID:shift-0006\r\nDTSTART;TZID=Asia/Tokyo:20300120T100000\r\nDTEND;TZID=Asia/Tokyo:20300120T150000\r\nSUMMARY:カフェA\r\nEND:VEVENT\r\nEND:VCALENDAR');
  const r = applyShifts_(cal, parseIcs(changed), NOW);
  assert.deepStrictEqual(r, { added: 1, updated: 1, recolored: 0, deleted: 1, kept: 2 });
  const s3 = cal.events.find(e => e.getTag(CONFIG.tagKey) === 'shift-0003');
  assert.strictEqual(jst(s3.end), '2030-01-13 15:00');
});

test('色が設定と違えば色だけ直す（画面で色を変えられたとき・設定を変えたとき）', () => {
  const cal = new FakeCalendar();
  applyShifts_(cal, parseIcs(ics), NOW);
  cal.events[0].setColor('6');
  const r = applyShifts_(cal, parseIcs(ics), NOW);
  assert.deepStrictEqual(r, { added: 0, updated: 0, recolored: 1, deleted: 0, kept: 3 });
  assert.strictEqual(cal.events[0].color, CONFIG.colorId);
});

test('シフトが0件のときは何も消さない（読み込みの不具合かもしれないため）', () => {
  const cal = new FakeCalendar();
  applyShifts_(cal, parseIcs(ics), NOW);
  const r = applyShifts_(cal, [], NOW);
  assert.strictEqual(r.deleted, 0);
  assert.strictEqual(cal.events.length, 4);
});

test('同じシフトが2件あれば1件にする', () => {
  const cal = new FakeCalendar();
  applyShifts_(cal, parseIcs(ics), NOW);
  const dup = cal.events[0];
  cal.createEvent(dup.title, dup.start, dup.end, {}).setTag(CONFIG.tagKey, dup.getTag(CONFIG.tagKey));
  const r = applyShifts_(cal, parseIcs(ics), NOW);
  assert.strictEqual(r.deleted, 1);
  assert.strictEqual(cal.events.length, 4);
});

let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log('OK   ' + t.name);
  } catch (e) {
    failed++;
    console.log('FAIL ' + t.name + '\n     ' + e.message);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} 件合格`);
process.exit(failed ? 1 : 0);
