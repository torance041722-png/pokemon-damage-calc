// Electronのメインプロセス
const { app, BrowserWindow, ipcMain, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');
const fetch = require('node-fetch');
const { GoogleGenerativeAI } = require('@google/generative-ai');

// ==================== 設定ファイル (config.json) ====================
// APIキー等は config.json から読み込む（gitignore対象）
// 優先順: ① プロジェクトルートの config.json
//        ② userData/config.json（配布版用）
//        ③ 環境変数 GEMINI_API_KEY
let _config = null;
function getConfig() {
  if (_config) return _config;
  _config = {};
  const candidates = [
    path.join(__dirname, 'config.json'),
    path.join(app.getPath('userData'), 'config.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        Object.assign(_config, JSON.parse(fs.readFileSync(p, 'utf8')));
        console.log('Loaded config from:', p);
        break;
      }
    } catch (e) {
      console.error('config load error:', p, e.message);
    }
  }
  return _config;
}

function getGenAI() {
  const apiKey = getConfig().geminiApiKey || process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'YOUR_GEMINI_API_KEY_HERE') {
    throw new Error(
      'Gemini APIキーが設定されていません。\n' +
      '・開発時: プロジェクトルートに config.json を作成し geminiApiKey を入れてください\n' +
      '・配布版: %APPDATA%/pokemon-damage-calc/config.json に同様の設定を置いてください\n' +
      '・テンプレート: config.example.json を参照'
    );
  }
  return new GoogleGenerativeAI(apiKey);
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    title: 'ポケモンチャンピオンズ ダメージ計算機',
    backgroundColor: '#f0f4f8'
  });
  win.loadFile('index.html');
}

// ==================== スプライトキャッシュ（アイコン表示用） ====================
let _spritesDir = null;
function getSpritesDir() {
  if (!_spritesDir) {
    _spritesDir = path.join(app.getPath('userData'), 'sprites');
    if (!fs.existsSync(_spritesDir)) fs.mkdirSync(_spritesDir, { recursive: true });
  }
  return _spritesDir;
}

ipcMain.handle('sprites:get-dir', () => getSpritesDir());
ipcMain.handle('sprites:list-cached', (_event, nos) => {
  const dir = getSpritesDir();
  const set = new Set();
  for (const no of nos) {
    const file = path.join(dir, `${no}.png`);
    if (fs.existsSync(file) && fs.statSync(file).size > 0) set.add(no);
  }
  return Array.from(set);
});

async function downloadSpritesParallel(event, nos, concurrency = 6) {
  const dir = getSpritesDir();
  const queue = nos.slice();
  const total = nos.length;
  let completed = 0, downloaded = 0, skipped = 0, failed = 0;
  async function worker() {
    while (queue.length > 0) {
      const no = queue.shift();
      if (no == null) break;
      const file = path.join(dir, `${no}.png`);
      try {
        if (fs.existsSync(file) && fs.statSync(file).size > 0) {
          skipped++;
        } else {
          const url = `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/${no}.png`;
          const res = await fetch(url, { timeout: 15000 });
          if (res.ok) {
            fs.writeFileSync(file, await res.buffer());
            downloaded++;
          } else failed++;
        }
      } catch (err) { failed++; }
      completed++;
      event.sender.send('sprites:progress', { current: completed, total, no, downloaded, skipped, failed });
    }
  }
  const workers = [];
  for (let i = 0; i < concurrency; i++) workers.push(worker());
  await Promise.all(workers);
  event.sender.send('sprites:done', { total, downloaded, skipped, failed });
}
ipcMain.on('sprites:download', async (event, nos) => {
  try { await downloadSpritesParallel(event, nos); }
  catch (err) { event.sender.send('sprites:done', { error: err.message }); }
});

// ==================== 画面キャプチャ ====================
ipcMain.handle('capture:get-sources', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['window', 'screen'],
    thumbnailSize: { width: 320, height: 180 }
  });
  return sources.map(s => ({
    id: s.id, name: s.name, display_id: s.display_id,
    thumbnail: s.thumbnail.toDataURL()
  }));
});

// ==================== Gemini Vision でポケモン認識 ====================
ipcMain.handle('gemini:analyze', async (_event, dataUrl) => {
  try {
    if (!dataUrl || !dataUrl.startsWith('data:image/')) {
      return { ok: false, error: '画像データが不正です' };
    }
    const commaIdx = dataUrl.indexOf(',');
    const meta = dataUrl.substring(5, commaIdx);  // "image/png;base64"
    const mimeType = meta.split(';')[0];          // "image/png"
    const base64 = dataUrl.substring(commaIdx + 1);

    const model = getGenAI().getGenerativeModel({ model: 'gemini-2.5-flash' });
    const prompt =
`これはポケモンチャンピオンズ（Pokemon Champions）の選出画面のスクリーンショットです。
画面左側の自分のチーム（最大6匹）と、右側の相手のチーム（最大6匹）のポケモン名を、
それぞれ上から順番に日本語のカタカナ名で読み取ってください。

回答は必ず以下のJSON形式のみで返してください（説明文や前置きは不要、コードブロック禁止）：
{"left":["ポケモン1","ポケモン2","ポケモン3","ポケモン4","ポケモン5","ポケモン6"],"right":["ポケモン1","ポケモン2","ポケモン3","ポケモン4","ポケモン5","ポケモン6"]}

ルール:
- 識別できないスロットは null としてください
- メガ進化や地方フォルムは正確に（例：メガガブリアス、ガラルヤドラン、アローラキュウコン）
- 配列は必ず長さ6（足りない場合は null で埋める）`;

    const result = await model.generateContent([
      prompt,
      { inlineData: { data: base64, mimeType } }
    ]);
    const text = result.response.text();
    return { ok: true, text };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
