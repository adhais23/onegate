// OneGate desktop shell — minimal Electron main process.
// Loads the OneGate dashboard (http://localhost:8080) in a window.
// The server must already be running; if it is not reachable, a small
// local page explains how to start it and offers a retry button.

const { app, BrowserWindow } = require('electron');

const GATEWAY_URL = 'http://localhost:8080';

let mainWindow = null;

function showFallback(win) {
  win.loadURL(
    'data:text/html;charset=utf-8,' +
      encodeURIComponent(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>OneGate — server not running</title>
<style>
  body { font-family: system-ui, sans-serif; background: #f8f7ff; color: #1f2430;
         display: flex; align-items: center; justify-content: center;
         height: 100vh; margin: 0; }
  .card { background: #fff; border: 1px solid #e5e3f2; border-radius: 12px;
          padding: 32px 36px; max-width: 460px; text-align: center;
          box-shadow: 0 4px 24px rgba(60, 50, 140, 0.08); }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p { color: #5b6172; line-height: 1.5; margin: 8px 0; }
  code { background: #f0eefb; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
  button { margin-top: 16px; background: #4f46e5; color: #fff; border: 0;
           border-radius: 8px; padding: 10px 22px; font-size: 14px; cursor: pointer; }
  button:hover { background: #4338ca; }
</style>
</head>
<body>
<div class="card">
  <h1>OneGate server is not running</h1>
  <p>Start the OneGate server first: <code>node server.js</code></p>
  <p>Run it from the OneGate project root, then press Retry.</p>
  <button onclick="location.reload()">Retry</button>
</div>
</body>
</html>`)
  );
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    title: 'OneGate',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.loadURL(GATEWAY_URL);

  // If the server is unreachable (e.g. not started yet), show the
  // friendly local fallback page instead of Electron's error screen.
  mainWindow.webContents.on('did-fail-load', (_event, _errorCode, _errorDescription, _validatedURL, isMainFrame) => {
    if (isMainFrame && mainWindow) {
      showFallback(mainWindow);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
