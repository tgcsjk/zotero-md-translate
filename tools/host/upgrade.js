// This test helper belongs only to the disposable profile created by upgrade.py.
function install() {}
function uninstall() {}
function shutdown() {}
function onMainWindowLoad() {}
function onMainWindowUnload() {}
function startup() {
  if (typeof zmtRun === 'undefined' || PathUtils.profileDir !== zmtRun.profile) return;
  Zotero.initializationPromise.then(async () => {
    if (Zotero.DataDirectory.dir !== zmtRun.data) return;
    const file = name => PathUtils.join(zmtRun.profile, name);
    const save = (name, obj) => IOUtils.writeUTF8(file(name), JSON.stringify(obj), {tmpPath:file(name+'.tmp')});
    const read = async name => JSON.parse(await IOUtils.readUTF8(file(name)));
    const ensure = condition => { if (!condition) throw Error('failed check'); };
    const waitFor = async (test, seconds = 20) => {
      for (let i = 0; i < seconds * 10; i++) {
        if (await test()) return;
        await Zotero.Promise.delay(100);
      }
      throw Error('timeout');
    };
    const pref = 'extensions.zotero.zmt.';
    const result = {host:Zotero.version, stage:'startup'};
    const controller = () => Zotero.ZoteroMdTranslate?.controller;
    const endpoint = name => new Zotero.Server.Endpoints['/zmt/'+name]();
    const status = async () => JSON.parse((await endpoint('status').init({method:'GET'}))[2]);
    const next = await IOUtils.exists(file('seed.json'));
    try {
      const {AddonManager} = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
      const pluginID = 'zotero-md-translate@local.dev';
      const installCandidate = async () => {
        // Let Zotero update the add-on metadata and invalidate cached scripts.
        result.stage = 'install candidate';
        const candidate = await AddonManager.getInstallForFile(Zotero.File.pathToFile(file('candidate.xpi')));
        ensure(candidate.addon?.id === pluginID && candidate.version === zmtRun.version);
        await candidate.install();
        await waitFor(async () => controller() && Zotero.Server.Endpoints['/zmt/status'] &&
          (await status()).version === zmtRun.version);
        result.installed = (await status()).version;
      };
      await Zotero.uiReadyPromise;
      if (next && zmtRun.recover) {
        result.stage = 'verify disabled legacy package';
        const old = await AddonManager.getAddonByID(pluginID);
        ensure(old?.version === zmtRun.previous && old.appDisabled && !old.isActive);
        result.legacyDisabled = true;
        await installCandidate();
      }
      await waitFor(() => controller() && Zotero.getMainWindow()?.ZoteroPane);
      result.plugin = (await status()).version;
      ensure(result.plugin === (next ? zmtRun.version : zmtRun.previous));
      const libraryID = Zotero.Libraries.userLibraryID;
      if (!next) {
        result.stage = 'seed legacy attachment';
        Zotero.Prefs.set(pref+'copyMode', 'markdown', true);
        const pdf = await Zotero.Attachments.importFromFile({file:file('fixture.pdf'), libraryID, contentType:'application/pdf'});
        const response = await endpoint('import').init({method:'POST', data:{
          itemKey:pdf.key, openSplitView:false,
          blocks:[{id:'b0', type:'text', page:0, src:'Regression paper sample', translated:'Legacy translation'}]
        }});
        ensure(response[0] === 200);
        const {attachmentKey, filePath} = JSON.parse(response[2]);
        const text = (await IOUtils.readUTF8(filePath)) + '\nZMT personal note\n';
        await IOUtils.writeUTF8(filePath, text);
        await save('seed.json', {pdf:pdf.key, attachmentKey, text});
        if (!zmtRun.recover) await installCandidate();
      } else {
        result.stage = 'upgrade metadata and read legacy translation';
        const seed = await read('seed.json');
        const pdf = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, seed.pdf);
        const att = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, seed.attachmentKey);
        const path = await att.getFilePathAsync();
        ensure(await IOUtils.readUTF8(path) === seed.text && Zotero.Prefs.get(pref+'copyMode',true) === 'markdown');
        const reader = await Zotero.Reader.open(pdf.id);
        await waitFor(() => controller().toolbarMenuCleanups.has(reader.tabID));
        await controller().openOrTranslateForReader(reader, false);
        const view = controller().splitManager.sessions.get(reader.tabID)?.view;
        ensure(view?.contentEl.textContent.includes('Legacy translation') && (await status()).activePaper?.pdfItemKey === pdf.key);
        result.stage = 'CLI loopback';
        Zotero.Prefs.set(pref+'localApiToken', zmtRun.token, true);
        await Zotero.Server.init(zmtRun.port);
        await save('ready.json', {pdf:pdf.key, attachmentKey:att.key});
        await waitFor(() => IOUtils.exists(file('imported')), 60);
        const updated = await IOUtils.readUTF8(path);
        ensure(updated.includes('Updated translation') && updated.includes('ZMT personal note'));
        Zotero.Prefs.set(pref+'enableLocalApi', false, true);
        await save('disabled.json', {ok:true});
        await waitFor(() => IOUtils.exists(file('checked')));
        Zotero.Server.close();
        result.stage = 'disable and re-enable plugin';
        Zotero.Prefs.set(pref+'enableLocalApi', true, true);
        Zotero.Prefs.set(pref+'localApiToken', '', true);
        const plugin = await AddonManager.getAddonByID(pluginID);
        ensure(plugin.isActive && plugin.version === zmtRun.version);
        await plugin.disable();
        await waitFor(() => !controller() && !Zotero.Server.Endpoints['/zmt/status']);
        await plugin.enable();
        await waitFor(() => controller() && Zotero.Server.Endpoints['/zmt/status']);
        ensure((await status()).version === zmtRun.version && (await IOUtils.readUTF8(path)) === updated);
      }
      result.stage = 'complete';
      result.ok = true;
    } catch (err) {
      result.lines = [...String(err.stack).matchAll(/bootstrap\.js:(\d+):/g)].map(m => Number(m[1])-1);
    } finally {
      await save(next ? 'after.json' : 'before.json', result);
      if (PathUtils.profileDir === zmtRun.profile) Services.startup.quit(Services.startup.eAttemptQuit);
    }
  });
}
