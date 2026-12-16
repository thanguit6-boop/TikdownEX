// ===== [Settings-backup] Giữ cài đặt khi gỡ rồi cài lại extension =====
// Gỡ extension xóa sạch chrome.storage.local nên mọi công tắc / thông số trong popup mất theo. Giống key bản
// quyền (license.js), native host giữ 1 bản cài đặt ở %LOCALAPPDATA%\TikVideoToolkit\settings_backup.json
// (host version 10 trở lên):
// - Mỗi lần 1 khóa trong SETTINGS_KEYS đổi, sau ~1,5 giây gửi cả bộ cài đặt cho host (settings_save).
// - Lần chạy đầu của 1 bản cài mới (chưa có dấu SETTINGS_MARK_KEY) hỏi host (settings_load) và điền lại các
//   khóa còn thiếu. Khóa đã có trong extension luôn được giữ, không bị bản lưu ghi đè.
// - Chưa hỏi được host (chưa cài, host cũ, quá thời gian chờ) thì chưa đánh dấu và chưa sao lưu gì, để bản
//   lưu cũ không bị ghi đè bằng giá trị mặc định. Lần sau thử lại.
// Không lưu: key bản quyền (license.js đã có chỗ riêng), thư mục đã chọn trong "Video đã chọn" (Chrome không
// cho giữ lại quyền truy cập thư mục sau khi gỡ, phải chọn lại) và các trạng thái giao diện tạm
// (vị trí nút nổi, cỡ cửa sổ...).

const SETTINGS_HOST = 'com.tik_video_toolkit.editor_bridge';
const SETTINGS_MARK_KEY = 'tik_settings_backup_ready';      // storage.local: bản cài này đã khôi phục xong từ host
const SETTINGS_FAILED_KEY = 'tik_settings_backup_failed';   // storage.session: lần cuối host không trả lời được
const SETTINGS_NATIVE_TIMEOUT_MS = 15000;                   // lần mở đầu của host .exe có thể mất vài giây
const SETTINGS_RETRY_MS = 60000;                            // host thiếu / cũ: 1 phút sau mới hỏi lại
const SETTINGS_SAVE_DELAY_MS = 1500;

// Khóa chrome.storage.local cần giữ -> kiểu giá trị hợp lệ (bản lưu sai kiểu thì bỏ qua).
const SETTINGS_KEYS = {
  askWhereToSave: 'boolean',                       // Hỏi nơi lưu mỗi lần tải xuống
  advancedFolderMode: 'boolean',                   // Chọn thư mục nâng cao
  playerAlwaysOnTop: 'boolean',                    // Luôn hiển thị trên cùng
  subfolderContextMenu: 'boolean',                 // Menu chuột phải thư mục con
  autoPasteClipboard: 'boolean',                   // Tự động dán dữ liệu clipboard
  hoverPreview: 'boolean',                         // Preview khi rê chuột vào video
  volumeBalanceSettings: 'object',                 // Tự động cân bằng âm lượng (bật/tắt + mức %)
  playerSegmentSettings: 'object',                 // Chia đoạn video (bật/tắt, số đoạn, số cột)
  editorBridgeSettings: 'object',                  // Mở app sửa video (bật/tắt, file app, thư mục gốc)
  tikdownTPSettings: 'object',                     // File TikdownTP đã chọn
  __download_multi_concurrency: 'number',          // Số video tải cùng lúc
  __download_multi_editor_list_root_path: 'object', // Đường dẫn đầy đủ của thư mục gốc đã nhập
  'tvtCardLayout.v1': 'array'                      // Thứ tự kéo-thả các ô trong popup (card-reorder.js)
};
const settingsKeyList = Object.keys(SETTINGS_KEYS);
const settingsKeySet = new Set(settingsKeyList);

function settingsValueOk(key, value) {
  const type = SETTINGS_KEYS[key];
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return typeof value === type;
}

function settingsNativeCall(message) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), SETTINGS_NATIVE_TIMEOUT_MS);
    const finish = (value) => { clearTimeout(timer); resolve(value); };
    try {
      chrome.runtime.sendNativeMessage(SETTINGS_HOST, message, (resp) => {
        const err = chrome.runtime.lastError;   // phải đọc: Chrome ghi lỗi ra console nếu không ai đọc
        finish(!err && resp && resp.ok === true ? resp : null);
      });
    } catch (e) {
      finish(null);
    }
  });
}

let settingsReady = false;           // đã khôi phục xong (hoặc không cần) -> từ giờ mới được sao lưu
let settingsJustRestored = false;    // lần này vừa hỏi host xong -> đẩy ngay cài đặt hiện có lên host
let settingsInitPromise = null;      // các nơi gọi cùng lúc dùng chung 1 lần hỏi host
let settingsSaveTimer = 0;
let settingsSaving = false;
let settingsSaveAgain = false;
let settingsLastSent = '';           // bản đã gửi gần nhất, giống thì khỏi gửi lại

async function settingsRestoreOnce() {
  if (settingsReady) return true;
  const marked = (await chrome.storage.local.get(SETTINGS_MARK_KEY))[SETTINGS_MARK_KEY] === true;
  if (!marked) {
    let failedAt = 0;
    try { failedAt = Number((await chrome.storage.session.get(SETTINGS_FAILED_KEY))[SETTINGS_FAILED_KEY]) || 0; } catch (e) { /* hỏi host */ }
    if (Date.now() - failedAt < SETTINGS_RETRY_MS) return false;
    const resp = await settingsNativeCall({ action: 'settings_load' });
    if (!resp || !resp.settings || typeof resp.settings !== 'object') {
      try { await chrome.storage.session.set({ [SETTINGS_FAILED_KEY]: Date.now() }); } catch (e) { /* hỏi lại sớm hơn cũng không sao */ }
      return false;
    }
    const have = await chrome.storage.local.get(settingsKeyList);
    const fill = {};
    for (const key of settingsKeyList) {
      if (have[key] === undefined && settingsValueOk(key, resp.settings[key])) fill[key] = resp.settings[key];
    }
    if (Object.keys(fill).length) await chrome.storage.local.set(fill);
    await chrome.storage.local.set({ [SETTINGS_MARK_KEY]: true });
    settingsJustRestored = true;
  }
  settingsReady = true;
  return true;
}

function settingsEnsureReady() {
  if (settingsReady) return Promise.resolve(true);
  if (!settingsInitPromise) {
    settingsInitPromise = settingsRestoreOnce().catch(() => false).finally(() => { settingsInitPromise = null; });
  }
  return settingsInitPromise;
}

async function settingsReadSnapshot() {
  const all = await chrome.storage.local.get(settingsKeyList);
  const snapshot = {};
  for (const key of settingsKeyList) {
    if (settingsValueOk(key, all[key])) snapshot[key] = all[key];
  }
  return snapshot;
}

async function settingsSaveNow() {
  if (settingsSaving) { settingsSaveAgain = true; return; }
  settingsSaving = true;
  try {
    do {
      settingsSaveAgain = false;
      if (!(await settingsEnsureReady())) return;
      const snapshot = await settingsReadSnapshot();
      const json = JSON.stringify(snapshot);
      if (json === settingsLastSent) continue;
      if (await settingsNativeCall({ action: 'settings_save', settings: snapshot })) settingsLastSent = json;
    } while (settingsSaveAgain);
  } catch (e) {
    /* sao lưu chỉ là phần phụ: lỗi thì thôi, lần đổi cài đặt sau sẽ thử lại */
  } finally {
    settingsSaving = false;
  }
}

function settingsScheduleSave() {
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(settingsSaveNow, SETTINGS_SAVE_DELAY_MS);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const key of Object.keys(changes)) {
    if (settingsKeySet.has(key)) { settingsScheduleSave(); return; }
  }
});

// Mỗi lần service worker khởi động: bản cài mới thì khôi phục từ host; vừa khôi phục / đánh dấu xong thì
// đẩy luôn cài đặt đang có lên host (người dùng cũ nâng cấp lên bản này chưa từng sao lưu).
settingsEnsureReady().then((ok) => {
  if (ok && settingsJustRestored) {
    settingsJustRestored = false;
    settingsScheduleSave();
  }
});
// ===== [/Settings-backup] =====
