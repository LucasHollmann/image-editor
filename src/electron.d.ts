export {};

declare global {
  interface Window {
    pixelStudio: {
      saveImage(dataUrl: string, documentName: string): Promise<{ saved: boolean }>;
      openImage(): Promise<{ canceled: boolean; dataUrl?: string; name?: string }>;
      onMenuAction(callback: (action: "new-canvas" | "save-image" | "import-image") => void): () => void;
    };
  }
}
