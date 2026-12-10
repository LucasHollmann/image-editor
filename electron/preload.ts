import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("pixelStudio", {
  saveImage: (dataUrl: string, documentName: string): Promise<{ saved: boolean }> =>
    ipcRenderer.invoke("image:save-png", dataUrl, documentName),
  openImage: (): Promise<{ canceled: boolean; dataUrl?: string; name?: string }> =>
    ipcRenderer.invoke("image:open"),
  onMenuAction: (callback: (action: "new-canvas" | "save-image" | "import-image") => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, action: unknown) => {
      if (action === "new-canvas" || action === "save-image" || action === "import-image") callback(action);
    };

    ipcRenderer.on("menu:action", listener);
    return () => ipcRenderer.removeListener("menu:action", listener);
  },
});
