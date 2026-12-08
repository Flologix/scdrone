// The one thing the page may ask of the app: to quit. Exposed as window.scdroneDesktop,
// so the menu's Exit runs the main process's shutdown (flight stack first) rather than
// relying on window.close(). CommonJS: a sandboxed preload cannot be an ES module.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("scdroneDesktop", {
  quit: () => ipcRenderer.invoke("scdrone:quit"),
});
