/**
 * タイムカード バックエンド（Google Apps Script）
 *
 * 使い方は timecard-gas/README.md を参照。
 * 1. スプレッドシートの「拡張機能 > Apps Script」にこのファイルを貼り付け
 * 2. 関数 setup を一度実行（シートが作られます）
 * 3. 「デプロイ > 新しいデプロイ > ウェブアプリ」で公開（アクセス: 全員）
 */

const SHEET_PUNCH = '打刻';
const SHEET_STAFF = 'スタッフ';
const SHEET_CONFIG = '設定';
const PUNCH_HEADERS = ['ID', '日時', '日付', 'スタッフ', '種別', 'タイムスタンプ', '登録方法', 'メモ', '削除'];
const TYPES = { in: '出勤', out: '退勤', break_start: '休憩開始', break_end: '休憩終了' };
// 現在の状態 → 次に許される打刻
const ALLOWED = {
  off: ['in'],
  working: ['out', 'break_start'],
  break: ['break_end'],
};

/** 初回に一度だけ実行：シートを作成し、サンプルを入れる */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_PUNCH);
  if (!sh) {
    sh = ss.insertSheet(SHEET_PUNCH);
    sh.appendRow(PUNCH_HEADERS);
    sh.setFrozenRows(1);
  }
  let st = ss.getSheetByName(SHEET_STAFF);
  if (!st) {
    st = ss.insertSheet(SHEET_STAFF);
    st.appendRow(['名前', 'PIN（4桁）', '有効']);
    st.appendRow(['スタッフA', "'1111", true]);
    st.appendRow(['スタッフB', "'2222", true]);
    st.setFrozenRows(1);
  }
  let cf = ss.getSheetByName(SHEET_CONFIG);
  if (!cf) {
    cf = ss.insertSheet(SHEET_CONFIG);
    cf.appendRow(['項目', '値']);
    cf.appendRow(['管理者PIN', "'0000"]);
    cf.setFrozenRows(1);
  }
}

function doGet(e) {
  return respond_(e && e.parameter ? e.parameter : {});
}

function doPost(e) {
  let p = {};
  try { p = JSON.parse(e.postData.contents); } catch (_) {}
  return respond_(p);
}

function respond_(p) {
  let out;
  try {
    out = Object.assign({ ok: true }, route_(p));
  } catch (err) {
    out = { ok: false, error: String(err && err.message ? err.message : err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function route_(p) {
  switch (p.action) {
    case 'staff':
      return { staff: listStaff_().map(s => s.name) };
    case 'status': {
      checkStaff_(p.name, p.pin);
      return statusOf_(p.name);
    }
    case 'punch': {
      checkStaff_(p.name, p.pin);
      return withLock_(() => {
        addPunch_(p.name, p.type, Date.now(), 'スマホ', '');
        return statusOf_(p.name);
      });
    }
    case 'admin_punches': {
      checkAdmin_(p.adminPin);
      const from = Number(p.from), to = Number(p.to);
      if (!from || !to) throw new Error('期間が不正です');
      return {
        staff: listStaff_().map(s => s.name),
        punches: readPunches_().filter(r => r.ts >= from && r.ts < to),
      };
    }
    case 'admin_add': {
      checkAdmin_(p.adminPin);
      if (!TYPES[p.type]) throw new Error('種別が不正です');
      const ts = Number(p.ts);
      if (!ts) throw new Error('日時が不正です');
      if (!listStaff_().some(s => s.name === p.name)) throw new Error('スタッフが見つかりません');
      return withLock_(() => ({ punch: appendRow_(p.name, p.type, ts, '管理者修正', p.note || '') }));
    }
    case 'admin_delete': {
      checkAdmin_(p.adminPin);
      return withLock_(() => {
        const sh = sheet_(SHEET_PUNCH);
        const ids = sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 1).getValues();
        for (let i = 0; i < ids.length; i++) {
          if (String(ids[i][0]) === String(p.id)) {
            sh.getRange(i + 2, 9).setValue(true); // 削除フラグ（行は残す）
            return { deleted: p.id };
          }
        }
        throw new Error('打刻が見つかりません');
      });
    }
    default:
      throw new Error('不明な操作です');
  }
}

function sheet_(name) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('シート「' + name + '」がありません。setup を実行してください');
  return sh;
}

function listStaff_() {
  const sh = sheet_(SHEET_STAFF);
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, 3).getValues()
    .filter(r => String(r[0]).trim() && r[2] !== false && String(r[2]).toUpperCase() !== 'FALSE')
    .map(r => ({ name: String(r[0]).trim(), pin: String(r[1]).trim() }));
}

function checkStaff_(name, pin) {
  const s = listStaff_().find(x => x.name === name);
  if (!s || s.pin !== String(pin || '').trim()) throw new Error('名前またはPINが違います');
}

function checkAdmin_(pin) {
  const sh = sheet_(SHEET_CONFIG);
  const rows = sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 2).getValues();
  const row = rows.find(r => String(r[0]).trim() === '管理者PIN');
  if (!row || String(row[1]).trim() === '' || String(row[1]).trim() !== String(pin || '').trim()) {
    throw new Error('管理者PINが違います');
  }
}

function readPunches_() {
  const sh = sheet_(SHEET_PUNCH);
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, PUNCH_HEADERS.length).getValues()
    .filter(r => r[0] && r[8] !== true && String(r[8]).toUpperCase() !== 'TRUE')
    .map(r => ({ id: String(r[0]), name: String(r[3]), type: String(r[4]), ts: Number(r[5]), via: String(r[6]), note: String(r[7]) }));
}

function stateFrom_(punches) {
  if (!punches.length) return 'off';
  const t = punches[punches.length - 1].type;
  return t === 'in' || t === 'break_end' ? 'working' : t === 'break_start' ? 'break' : 'off';
}

function statusOf_(name) {
  const mine = readPunches_().filter(r => r.name === name).sort((a, b) => a.ts - b.ts);
  const dayAgo = Date.now() - 36 * 3600 * 1000;
  return { state: stateFrom_(mine), recent: mine.filter(r => r.ts >= dayAgo) };
}

function addPunch_(name, type, ts, via, note) {
  if (!TYPES[type]) throw new Error('種別が不正です');
  const state = statusOf_(name).state;
  if (ALLOWED[state].indexOf(type) < 0) {
    throw new Error('今は「' + TYPES[type] + '」できません（現在: ' + { off: '未出勤', working: '勤務中', break: '休憩中' }[state] + '）');
  }
  return appendRow_(name, type, ts, via, note);
}

function appendRow_(name, type, ts, via, note) {
  const tz = Session.getScriptTimeZone();
  const d = new Date(ts);
  const id = Utilities.getUuid().slice(0, 8);
  sheet_(SHEET_PUNCH).appendRow([
    id,
    Utilities.formatDate(d, tz, 'yyyy/MM/dd HH:mm:ss'),
    Utilities.formatDate(d, tz, 'yyyy/MM/dd'),
    name, type, ts, via, note, false,
  ]);
  return { id, name, type, ts, via, note };
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return fn(); } finally { lock.releaseLock(); }
}
