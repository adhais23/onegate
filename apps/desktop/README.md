# OneGate Desktop

A starter Electron shell for the OneGate dashboard. It opens the OneGate
web UI in a desktop window — it does **not** run the gateway itself.

## What you need

- The OneGate server (this project), running on your machine.
- Electron, installed on **your own desktop**. Electron is **not**
  installed in this repo and was not installed here — install it where
  you plan to run the app.

## Setup

```bash
cd apps/desktop
npm install
```

## Run

1. Start the OneGate server first, from the project root:

   ```bash
   node server.js
   ```

   The dashboard should be reachable at http://localhost:8080.

2. Then start the desktop app:

   ```bash
   npm start
   ```

## If the server is not running

The app shows a small message: *"Start the OneGate server first:
`node server.js`"*, with a Retry button. Start the server, then press
Retry — the dashboard will load.

The dashboard needs the server running; the desktop app is only a window
around it.
