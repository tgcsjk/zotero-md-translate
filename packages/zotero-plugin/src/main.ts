import { safeDiagnostic } from './prefs';
import { LocalServer } from './localServer';
import { ReaderController } from './readerController';

interface StartupParams {
  id: string;
  version: string;
  rootURI: string;
}

class ZoteroMdTranslateAddon {
  private pluginID = '';
  private rootURI = '';
  private prefPaneID?: string;
  private controller?: ReaderController;
  private server?: LocalServer;

  public async startup({ id, version, rootURI }: StartupParams): Promise<void> {
    this.pluginID = id;
    this.rootURI = rootURI;

    try {
      this.prefPaneID = await Zotero.PreferencePanes.register({
        pluginID: this.pluginID,
        src: `${this.rootURI}content/preferences.xhtml`,
        label: 'MD 译文',
        image: `${this.rootURI}content/icons/favicon-48.png`,
        scripts: [`${this.rootURI}content/scripts/prefsPane.js`],
      });
    } catch (err) {
      Zotero.logError(new Error(safeDiagnostic(err)));
    }

    this.controller = new ReaderController(this.pluginID, this.rootURI, () => {
      this.openPreferences();
    });
    this.controller.register();

    this.server = new LocalServer(this.controller, version);
    this.server.register();

    Zotero.debug(`[ZoteroMDTranslate] Ready (${id} v${version})`);
  }

  public onMainWindowLoad(_params: { window: Window }): void {
    // Toolbar and context menus are registered via global Zotero APIs
  }

  public onMainWindowUnload({ window }: { window: Window }): void {
    this.controller?.disposeWindow(window);
  }

  public openPreferences(): void {
    const win = Zotero.getMainWindow() as
      | (Window & { openPreferences?: (paneID?: string) => void; ZoteroPane?: { openPreferences?: (paneID?: string) => void } })
      | undefined;
    try {
      if (Zotero.Utilities?.Internal?.openPreferences) {
        Zotero.Utilities.Internal.openPreferences(this.prefPaneID);
      } else if (win?.openPreferences) {
        win.openPreferences(this.prefPaneID);
      } else if (win?.ZoteroPane?.openPreferences) {
        win.ZoteroPane.openPreferences(this.prefPaneID);
      }
    } catch (err) {
      Zotero.logError(new Error(safeDiagnostic(err)));
    }
  }

  public shutdown(): void {
    this.server?.unregister();
    this.server = undefined;
    this.controller?.unregister();
    this.controller = undefined;
    if (this.prefPaneID && Zotero.PreferencePanes.unregister) {
      try {
        Zotero.PreferencePanes.unregister(this.prefPaneID);
      } catch {
        // ignore
      }
    }
    this.prefPaneID = undefined;
  }
}

Zotero.ZoteroMdTranslate = new ZoteroMdTranslateAddon();
