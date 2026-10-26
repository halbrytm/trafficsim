// "Import z mapy" dialog: pick an area on a map and import its streets from OpenStreetMap.
// STUB — implemented by cloud task `.ai/cloud/import-dialog.md`. Keep the exported signature.
import type { App } from './main';

export function openImportDialog(app: App): void {
  app.toast('Import z mapy — w budowie', true);
}
