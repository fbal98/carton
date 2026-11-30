const { app, BrowserWindow, Menu } = require("electron");
const path = require("node:path");
app.setName("Carton");
app.setPath("userData", process.env.CARTON_PROFILE);
app.commandLine.appendSwitch("force-renderer-accessibility");
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 800,
    minHeight: 540,
    title: "Carton",
    icon: path.join(__dirname, "../assets/icon.svg"),
    backgroundColor: "#eceef2",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  Menu.setApplicationMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (ev, url) => {
    if (new URL(url).origin !== new URL(process.env.CARTON_WINDOW).origin)
      ev.preventDefault();
  });
  win.loadURL(process.env.CARTON_WINDOW);
});
app.on("window-all-closed", () => app.quit());
