/**
 * NEOのむら 野村訪問info — イベント単位のデータ操作
 *
 * 既存GASプロジェクトへこのファイルを追加し、既存のdoPost/APIディスパッチャーから
 * deleteEventData_(eventId) を「既存の管理者認証に成功した後」に呼び出す。
 *
 * 注意:
 * - このファイル単体では公開APIにならない。既存の認証・APIディスパッチャーへの接続が必要。
 * - 登録シートのイベントIDは現行ブックの O列(15列目)。
 * - イベントに紐づかない設定_ルート / 設定_宿泊先 は削除しない。
 * - イベントIDが空欄の行は推測で削除しない。
 */

var EVENT_ISOLATION_SCHEMA_ = {
  '設定_イベント': { eventIdCol: 1, headerRows: 1 },
  '設定_日程': { eventIdCol: 3, headerRows: 1 },
  '登録': { eventIdCol: 15, headerRows: 1 },
  '進捗': { eventIdCol: 1, headerRows: 0 },
  '設定_責任者': { eventIdCol: 1, headerRows: 1 },
  '変更リクエスト': { eventIdCol: 2, headerRows: 1 }
};

/**
 * 指定イベントのデータをバックアップしたうえで削除する。
 * 必ず呼び出し元で管理者認証を済ませること。
 *
 * @param {string} eventId 削除対象のイベントID
 * @return {{ok:boolean,eventId:string,deletedRows:Object,backupSheet:string}}
 */
function deleteEventData_(eventId) {
  eventId = String(eventId || '').trim();
  if (!eventId) throw new Error('イベントIDが指定されていません。');

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var eventSheet = ss.getSheetByName('設定_イベント');
    if (!eventSheet) throw new Error('設定_イベント シートがありません。');

    var eventRow = findEventRow_(eventSheet, eventId);
    if (!eventRow) throw new Error('指定されたイベントは存在しません。');

    var eventName = String(eventSheet.getRange(eventRow, 2).getDisplayValue() || '');
    var backup = getOrCreateEventBackupSheet_(ss);
    var timestamp = new Date();
    var pending = [];
    var deletedRows = {};

    // 先に関連行をすべて退避。イベント一覧行は最後に処理する。
    Object.keys(EVENT_ISOLATION_SCHEMA_).forEach(function(sheetName) {
      if (sheetName === '設定_イベント') return;
      var schema = EVENT_ISOLATION_SCHEMA_[sheetName];
      var sh = ss.getSheetByName(sheetName);
      if (!sh || sh.getLastRow() <= schema.headerRows) {
        deletedRows[sheetName] = 0;
        return;
      }
      var values = sh.getRange(schema.headerRows + 1, 1,
        sh.getLastRow() - schema.headerRows, sh.getLastColumn()).getValues();
      values.forEach(function(row, index) {
        if (String(row[schema.eventIdCol - 1] || '').trim() === eventId) {
          pending.push({
            sheetName: sheetName,
            rowNumber: schema.headerRows + 1 + index,
            values: row
          });
        }
      });
    });

    // バックアップが完了するまでは元データを変更しない。
    if (pending.length) {
      var archiveRows = pending.map(function(item) {
        return [timestamp, eventId, eventName, item.sheetName,
          item.rowNumber, JSON.stringify(item.values)];
      });
      backup.getRange(backup.getLastRow() + 1, 1, archiveRows.length, 6)
        .setValues(archiveRows);
    }

    // 下から削除し、行番号のずれを防ぐ。
    pending.sort(function(a, b) {
      if (a.sheetName !== b.sheetName) return a.sheetName.localeCompare(b.sheetName);
      return b.rowNumber - a.rowNumber;
    });
    pending.forEach(function(item) {
      var sh = ss.getSheetByName(item.sheetName);
      sh.deleteRow(item.rowNumber);
      deletedRows[item.sheetName] = (deletedRows[item.sheetName] || 0) + 1;
    });

    // イベント本体を最後に削除。
    eventSheet.deleteRow(eventRow);
    deletedRows['設定_イベント'] = 1;

    return {
      ok: true,
      eventId: eventId,
      eventName: eventName,
      deletedRows: deletedRows,
      backupSheet: 'イベント削除バックアップ'
    };
  } finally {
    lock.releaseLock();
  }
}

function findEventRow_(sheet, eventId) {
  if (sheet.getLastRow() < 2) return 0;
  var ids = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getDisplayValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').trim() === eventId) return i + 2;
  }
  return 0;
}

function getOrCreateEventBackupSheet_(ss) {
  var name = 'イベント削除バックアップ';
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, 6).setValues([[
      '退避日時', 'イベントID', 'イベント名', '元シート', '元行番号', '行データJSON'
    ]]);
    sh.setFrozenRows(1);
  }
  return sh;
}

/**
 * イベントIDで行を絞り込む共通ヘルパー。
 * eventId が空の場合は全件返却せず、必ずエラーにする。
 */
function getEventScopedRows_(sheetName, eventId) {
  eventId = String(eventId || '').trim();
  if (!eventId) throw new Error('イベントIDが必要です。');
  var schema = EVENT_ISOLATION_SCHEMA_[sheetName];
  if (!schema || sheetName === '設定_イベント') {
    throw new Error('イベント単位の読み取り対象外シートです: ' + sheetName);
  }
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sh || sh.getLastRow() <= schema.headerRows) return [];
  var values = sh.getRange(schema.headerRows + 1, 1,
    sh.getLastRow() - schema.headerRows, sh.getLastColumn()).getValues();
  return values.filter(function(row) {
    return String(row[schema.eventIdCol - 1] || '').trim() === eventId;
  });
}

/**
 * 進捗シートの重複キー検査。
 * 同一イベント・同一キーの重複があれば、値を勝手に選ばず明示的に停止する。
 */
function assertUniqueEventProgressKeys_(eventId) {
  var rows = getEventScopedRows_('進捗', eventId);
  var seen = {};
  var duplicates = [];
  rows.forEach(function(row) {
    var key = String(row[1] || '');
    if (Object.prototype.hasOwnProperty.call(seen, key)) duplicates.push(key);
    else seen[key] = true;
  });
  if (duplicates.length) {
    throw new Error('進捗に同一イベント内の重複キーがあります。手動確認が必要です: ' +
      Array.from(new Set(duplicates)).join(', '));
  }
  return true;
}
