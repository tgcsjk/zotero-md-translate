/* global Zotero, Services, Components */

var zmtInitialized = false;
var zmtChromeHandle = null;

function zmtLog(msg) {
  try {
    Zotero.debug("[ZoteroMDTranslate] " + msg);
  } catch (_e) {
    // ignore
  }
}

function install() {
  zmtLog("Installed");
}

function uninstall() {
  zmtLog("Uninstalled");
}

async function startup({ id, version, rootURI }) {
  zmtLog("Starting " + id + " v" + version);
  try {
    var aomStartup = Components.classes["@mozilla.org/addons/addon-manager-startup;1"].getService(
      Components.interfaces.amIAddonManagerStartup
    );
    var manifestURI = Services.io.newURI(rootURI + "manifest.json");
    zmtChromeHandle = aomStartup.registerChrome(manifestURI, [
      ["content", "zmt", rootURI + "content/"],
    ]);
    zmtLog("Registered chrome://zmt/ -> " + rootURI + "content/");
  } catch (err) {
    zmtLog("registerChrome warning: " + err);
  }

  try {
    // Only load the bundled entry point from this add-on's own root.
    const entry = rootURI + "content/scripts/main.js";
    const loader = Services.scriptloader;
    if (typeof loader.loadSubScriptWithOptions === "function") {
      loader.loadSubScriptWithOptions(entry, { target: globalThis, allowUnsafeURL: true });
    } else {
      loader.loadSubScript(entry, globalThis);
    }
    if (Zotero.ZoteroMdTranslate && typeof Zotero.ZoteroMdTranslate.startup === "function") {
      await Zotero.ZoteroMdTranslate.startup({ id, version, rootURI });
      zmtInitialized = true;
    } else {
      zmtLog("ERROR: Zotero.ZoteroMdTranslate not found after loading main.js");
    }
  } catch (err) {
    zmtLog("Startup error: " + err);
    if (Zotero && typeof Zotero.logError === "function") {
      Zotero.logError(err);
    }
  }
}

function onMainWindowLoad({ window }) {
  if (zmtInitialized && Zotero.ZoteroMdTranslate && typeof Zotero.ZoteroMdTranslate.onMainWindowLoad === "function") {
    Zotero.ZoteroMdTranslate.onMainWindowLoad({ window });
  }
}

function onMainWindowUnload({ window }) {
  if (zmtInitialized && Zotero.ZoteroMdTranslate && typeof Zotero.ZoteroMdTranslate.onMainWindowUnload === "function") {
    Zotero.ZoteroMdTranslate.onMainWindowUnload({ window });
  }
}

function shutdown() {
  zmtLog("Shutting down");
  try {
    if (Zotero.ZoteroMdTranslate && typeof Zotero.ZoteroMdTranslate.shutdown === "function") {
      Zotero.ZoteroMdTranslate.shutdown();
    }
  } catch (err) {
    zmtLog("Shutdown error: " + err);
  } finally {
    zmtInitialized = false;
    if (zmtChromeHandle) {
      try {
        zmtChromeHandle.destruct();
      } catch (_e) {
        // ignore
      }
      zmtChromeHandle = null;
    }
    try {
      delete Zotero.ZoteroMdTranslate;
    } catch (_e) {
      // ignore
    }
  }
}
