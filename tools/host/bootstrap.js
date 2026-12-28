// Only run.py supplies zmtRun. Even if manually copied, the helper stays inert
// outside the exact per-run profile and data directory.
function install() {}
function uninstall() {}
function shutdown() {}
function onMainWindowLoad() {}
function onMainWindowUnload() {}
function startup() {
  if (typeof zmtRun === 'undefined' || PathUtils.profileDir !== zmtRun.profile) return;
  Zotero.initializationPromise.then(() => runChecks());
}
async function runChecks() {
  const dir = PathUtils.profileDir;
  const report = { version: Zotero.version, steps: [] };
  const output = PathUtils.join(dir, 'smoke.json');
  const store = async () => IOUtils.writeUTF8(output, JSON.stringify(report), {tmpPath:output+'.tmp'});
  async function pass(step) {
    report.steps.push(step);
    await store();
  }
  try {
    if (Zotero.DataDirectory.dir !== zmtRun.data) throw Error('unexpected data directory');
    await pass('isolated profile and data');
    const delay = ms => Zotero.Promise.delay(ms);
    let addon;
    for (let i=0; i<80; i++) {
      addon = Zotero.ZoteroMdTranslate;
      if (addon?.controller && Zotero.getMainWindow()?.ZoteroPane) break;
      await delay(250);
    }
    await delay(1200);
    if (!addon?.controller) throw Error('plugin did not load');
    const ctl = addon.controller;
    const endpoint = name => new Zotero.Server.Endpoints['/zmt/'+name]();
    const invoke = async (name, body) => endpoint(name).init({ method:'POST', data:body });
    const status = JSON.parse((await endpoint('status').init({method:'GET'}))[2]);
    report.installed = status.version;
    if (status.version !== zmtRun.version) throw Error('wrong version');
    await pass('XPI startup and status');
    if ((await invoke('translate',{force:'false'}))[0] !== 400) throw Error('invalid boolean');
    await pass('invalid flags rejected');
    const mainWindow = Zotero.getMainWindow();
    const libraryTabID = mainWindow.Zotero_Tabs.selectedID;
    const pdf = await Zotero.Attachments.importFromFile({ file: PathUtils.join(dir,'fixture.pdf'), libraryID: Zotero.Libraries.userLibraryID, contentType: 'application/pdf' });
    const reader = await Zotero.Reader.open(pdf.id);
    await delay(1700);
    const blocks = Array.from({length:36},(_,i)=>({id:'b'+i, page:0, type:'text', src:'sample '+i, translated:'译文示例 '+i+' 公式 $x^2$。'}));
    const tableText = '合成表 $t$。\n\n<table><thead><tr><th colspan="2">材料</th>' +
      '<th>单位</th><th>分类</th><th>来源</th><th>备注</th></tr></thead>' +
      '<tbody><tr><td rowspan="2">合并项</td><td>$x^2$</td><td></td><td>H<sub>2</sub>O</td>' +
      '<td>表内检索</td><td>![图](' + zmtRun.resource + 'table)</td></tr>' +
      '<tr><td>$\\beta$</td><td>b</td><td>c</td><td>d</td><td>e</td></tr></tbody></table>';
    blocks[12] = { ...blocks[12], type: 'table', src: tableText, translated: tableText,
      bbox: [80, 120, 900, 550] };
    const response = await invoke('import',{ itemKey:pdf.key, blocks, openSplitView:true });
    if (response[0]!==200) throw Error(response[2]);
    const path = JSON.parse(response[2]).filePath;
    await pass('PDF and indexed translation imported');
    await delay(350);
    const view = ctl.splitManager.sessions.get(reader.tabID).view;
    const content = view.contentEl;
    const win = content.ownerDocument.defaultView;
    if (content.querySelectorAll('.zmt-block').length !== 36 || !content.querySelector('.katex')) throw Error('missing blocks or KaTeX');
    await pass('36 blocks and offline KaTeX');


    const root=view.shadow;
    const assert=(ok,msg)=>{if(!ok)throw Error(msg)};
    if (Zotero.MenuManager?.registerMenu) {
      // Populate a fresh XUL popup through Zotero's menu manager. Intercept
      // only the final command so the next test starts on the same tab.
      const popup = mainWindow.document.createXULElement('menupopup');
      const originalOpen = ctl.openForItem;
      const commands = [];
      const counts = report.menu = {commands:0, events:0, contextCalls:0};
      mainWindow.document.documentElement.appendChild(popup);
      try {
        ctl.openForItem = async (item, owner) => commands.push({item, owner});
        Zotero.MenuManager.updateMenuPopup(popup, 'main/library/item', {
          event:new mainWindow.Event('popupshowing'), skipGrouping:true,
          getContext:() => { counts.contextCalls++; return {items:[pdf]}; },
        });
        const entries = [...popup.querySelectorAll('menuitem')].filter(item =>
          item.getAttribute('label')?.includes('MD 译文') && !item.hidden);
        assert(entries.length === 1, 'library menu missing or duplicated');
        // Native chrome listeners reject untrusted dispatchEvent('command').
        entries[0].addEventListener('command', () => counts.events++, {capture:true, wantsUntrusted:true});
        entries[0].doCommand();
        await delay(550);
        counts.commands = commands.length;
        assert(commands.length === 1, 'unexpected number of menu commands');
        assert(commands[0].item.id === pdf.id, 'menu ignored selected item');
        assert(commands[0].owner === mainWindow, 'menu ignored window context');
      } finally {
        ctl.openForItem = originalOpen;
        popup.remove();
      }
      await pass('Zotero library popup label and command use the supplied item and window');
    }
    const badge = root.querySelector('.zmt-meta-badge');
    assert(badge.textContent.includes('正式译文') && badge.title.includes(PathUtils.filename(path)) &&
      badge.title.includes(pdf.key) && badge.title.includes('fixture.pdf') &&
      !badge.title.includes(dir) && !badge.title.includes(zmtRun.data), 'attachment names');
    assert(!content.textContent.includes(pdf.key), 'metadata in body');
    await pass('standalone PDF and actual attachment names outside the body');
    const input=root.querySelector('.zmt-search');
    const counter=root.querySelector('.zmt-search-count');
    const nav=root.querySelector('.zmt-math-nav');
    const btns=nav.querySelectorAll('button');
    const hit=()=>content.querySelector('.zmt-block-search-current')?.dataset.blockId;
    const search=(q)=>{input.value=q;input.dispatchEvent(new win.Event('input',{bubbles:true}));};
    const key=(key='Enter',flags={})=>{
      const e=new win.KeyboardEvent('keydown',{bubbles:true,composed:true,cancelable:true,key,...flags});
      input.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const render=(list,name=path)=>view.showDocument({blocks:list,meta:{}},{filePath:name});
    const sample=Array.from({length:600},(_,i)=>({ ...blocks[0],id:'l'+i,translated: '第'+i+'段 '+ (i%3===0?'理论 Spin Spin':'普通文本')+' 基态能量 '.repeat(8)+' $x_i^2 + y_j^2$ 和 $\\alpha$。'}));
    render(sample);
    input.focus();
    const times=[];
    for(let q of ['理论','spin','s','sp','spi','spin','spin','理论','alpha','alpha','词','不存在']){
       let start=win.performance.now();
       search(q);
       times.push(Math.round((win.performance.now()-start)*100)/100);
       if(q==='理论'||q==='spin')assert(counter.textContent==='1 / 200','count '+q+' '+counter.textContent);
    }
    report.timing={n:sample.length,ms:times};
    search('理论');key('Enter',{shiftKey:true});
    assert(hit()==='l597','reverse key '+hit()+' '+root.activeElement?.outerHTML);
    key(); assert(hit()==='l0','cycle');
    key('Escape');assert(!input.value&&counter.hidden,'esc');
    await pass('600 blocks / 1200 formula search timing and keyboard');

    const up=root.querySelector('.zmt-search-prev');
    const down=root.querySelector('.zmt-search-next');
    const back=root.querySelector('.zmt-reading-back');
    const navResult=report.reading={};
    const getReading=()=>view.readingPosition();
    const closeEnough=(expected,label)=>{
      const actual=getReading();
      const delta=actual?.id===expected?.id?Math.abs(actual.offset-expected.offset):Infinity;
      assert(delta<=3,label+' '+JSON.stringify([expected,actual]));
      return delta;
    };
    assert(up.hidden && down.hidden && !back.hidden,'clear must keep origin');
    back.click();
    assert(back.hidden && content.scrollTop<=2,'first return');
    content.scrollTop=Math.round(content.scrollHeight/2);
    const fromMiddle=getReading();
    assert(fromMiddle && fromMiddle.scroll>4000,'no middle');
    input.focus();
    search('nothing-found');
    assert(!down.hidden && down.disabled && up.disabled && back.hidden,'zero hit state');
    search('理论');
    assert(!down.disabled&&!up.disabled&&!back.hidden && counter.textContent==='1 / 200','200 hits');
    down.click();assert(hit()==='l3','next');
    key('Enter',{shiftKey:true}); assert(hit()==='l0','keyboard prev');
    up.click();assert(hit()==='l597','button prev');
    key();assert(hit()==='l0','keyboard next');
    for(let j=0;j<10;j++) down.click();
    assert(hit()==='l30'&&counter.textContent==='11 / 200','ten jumps');
    const brokenRow={...sample[12],translated:'临时错误 $\\invalidzmt$'};
    view.updateBlock(brokenRow);
    btns[1].click();
    assert(content.querySelector('.zmt-math-target'),'no target');
    view.updateBlock({...brokenRow,translated:'修复 $x$'});
    view.updateBlock(brokenRow);
    const augmented=[{...sample[1],id:'intro',translated:'新插入的段落。'.repeat(42)},...sample.slice(2).map(b=>b.id===brokenRow.id?brokenRow:b)];
    render(augmented);
    const keptHit=hit();
    assert(!back.hidden&&keptHit==='l30','reload lost hit or return');
    back.click();
    navResult.middleError=closeEnough(fromMiddle,'long doc after insertion');
    assert(back.hidden && input.value==='理论' && hit()===keptHit,'return must keep search');
    navResult.middleId=fromMiddle.id;
    await pass('600 rows, 200 results, alternating buttons and keys, ten forward jumps, formula update/undo, insertion + deletion and anchored return');
    input.focus();key('Escape');
    const secondStart=getReading();
    btns[1].click();
    assert(!back.hidden,'formula alone must enable return');
    search('临时错误');
    assert(counter.textContent==='1 / 1'&&!up.disabled&&!down.disabled,'single');
    up.click();down.click();
    input.focus();key('Escape');
    assert(!back.hidden && up.hidden && content.scrollTop<secondStart.scroll,'esc returned automatically');
    back.click();
    navResult.formulaError=closeEnough(secondStart,'formula return');
    await pass('formula-first origin survives single-hit mouse jumps and clear');
    content.scrollTop=content.scrollHeight;
    const last=getReading();
    search('理论');
    render(augmented.filter(b=>b.id!==last.id).slice(0,44));
    assert(!back.hidden,'deleted origin');
    back.click();
    navResult.deletedError=Math.abs(content.scrollHeight-content.clientHeight-content.scrollTop);
    assert(navResult.deletedError<=2,'lost anchor clamp '+navResult.deletedError);
    input.focus();key('Escape');
    const realStart=getReading();
    search('理论');
    const beforePreview=getReading();
    const tempRows=sample.slice(0,72).map((b,i)=>({...b,id:'preview'+i}));
    view.showPartialBlocks(tempRows,'草稿');
    assert(badge.textContent.includes('只读') && view.openFileBtn.disabled, 'editable preview');
    assert(back.hidden,'inherited real return in draft');
    content.scrollTop=680;
    const draftStart=getReading();
    down.click();
    assert(!back.hidden,'no draft return');
    view.showPartialBlocks(tempRows,'下一帧');
    back.click();
    navResult.draftError=closeEnough(draftStart,'draft return');
    down.click();
    render(augmented.slice(0,44));
    navResult.previewCancelError=closeEnough(beforePreview,'preview cancel');
    assert(!back.hidden,'lost return after preview');
    back.click();
    navResult.afterPreviewError=closeEnough(realStart,'after preview');
    await pass('clamped deleted anchor, independent preview origin across frames, saved scroll and return after preview');
    search('理论');
    render(blocks,'other.pdf.md');
    assert(back.hidden && up.hidden && down.hidden && !input.value,'different file leaked controls');
    render(blocks);

    const resource = zmtRun.resource;
    await Zotero.HTTP.request('GET',resource+'control',{timeout:3000});
    const counts = async () => JSON.parse((await Zotero.HTTP.request('GET',resource+'counts',{timeout:3000})).responseText);
    const renderProbe = (tag) => {
      const el = content.ownerDocument.createElementNS('http://www.w3.org/1999/xhtml','div');
      content.appendChild(el);
      view.blockRenderer.render(el,'![image]('+resource+tag+') [local](#section) [DOI](https://doi.org/10.1/test) [web]('+resource+'link) [unsupported](unknown-test:demo) ![near](./fig.png) $x$ <sup>1</sup>');
      return el;
    };
    const probe = renderProbe('initial');
    await delay(400);
    report.resources = { initial:await counts(),links:[...probe.querySelectorAll('a')].map(a=>a.getAttribute('href')),images:[...probe.querySelectorAll('img')].map(i=>i.getAttribute('src')) };
    probe.remove();
    const probe2 = renderProbe('refresh');
    await delay(350);
    report.resources.refresh=await counts();
    for(const a of probe2.querySelectorAll('a,img,button')) a.dispatchEvent(new win.MouseEvent('mouseover',{bubbles:true,composed:true}));
    await delay(150);
    report.resources.hover=await counts();
    const button=probe2.querySelector('.zmt-load-image');
    if (button) { button.click(); await delay(500); }
    report.resources.click=await counts();

    if(report.resources.initial['/initial']||report.resources.refresh['/refresh']||report.resources.hover['/refresh']||report.resources.click['/refresh']!==1||!button) throw Error('passive resource or image load missing');
    if(report.resources.links.some(h=>h.startsWith('unknown-test'))||!report.resources.images.includes('./fig.png')) throw Error('link policy');
    delete report.resources.links;
    delete report.resources.images;
    const opened=[];
    const originalLaunch=Zotero.launchURL;
    try {
      Zotero.launchURL=url=>opened.push(url);
      probe2.querySelector('a[href^="https://doi.org"]').click();
      probe2.querySelector('a[href^="#"]').click();
    } finally {Zotero.launchURL=originalLaunch;}
    if(opened.length!==1||opened[0]!=='https://doi.org/10.1/test')throw Error('link routing');
    probe2.remove();
    await pass('resource observations');

    for (const mode of ['sse','broken','compat','rate']) {
      const adapter=ctl.createTranslator({llmProvider:'custom',llmBaseUrl: resource + mode,llmApiKey:'',llmModel:'test',llmTimeoutSec:3});
      try {
        const reply=await adapter.translateBlocks([{id:'b0',src:'test text.',page:0,type:'text'}]);
        if(mode==='broken'||reply[0].translated!=='译文成功') throw Error('unexpected adapter output '+mode);
      } catch(e) {
        if(mode!=='broken'||!String(e).includes('模型返回错误'))throw Error('adapter '+mode+': '+String(e));
      }
    }
    report.requests=await counts();
    if(report.requests.compat!==2||report.requests.rate!==2||report.requests.sse!==1||report.requests.broken!==1)throw Error('request counts');
    await pass('loopback SSE, in-band error, 422 nonstream downgrade, 429 retry');
    const slow = ctl.createTranslator({llmProvider:'custom',llmBaseUrl:resource+'slow',
      llmApiKey:'', llmModel:'test', llmTimeoutSec:0.5});
    let timedOut = false;
    try {
      await slow.translateBlocks([{id:'b0',src:'test text.',page:0,type:'text'}]);
    } catch (error) {
      timedOut = error.name === 'TranslationTimeoutError';
    }
    report.requests = await counts();
    assert(timedOut && report.requests.slow === 2, 'first-byte timeout');
    // The mock closes the slow connections after three seconds. Gecko must
    // not replay an already cancelled POST when the peer disconnects.
    await delay(3200);
    assert((await counts()).slow === 2, 'late retry after timeout');
    await pass('first-byte timeout with one retry on loopback');
    {
      const adapter = ctl.createTranslator({llmProvider:'custom', llmBaseUrl:resource+'sse',
        llmApiKey:'', llmModel:'test', llmTimeoutSec:3, filterNonContent:true});
      const item = (id, type, src, bbox) => ({id, type, src, bbox, page:3});
      const equation = item('body', 'equation', '$$F=ma$$', [101,210,300,228]);
      const caption = item('b0', 'figure_caption', 'Fig. 8. (a) Film. (b) Bulk.', [283,521,482,645]);
      const frames = [];
      const reply = await adapter.translateBlocks([
        equation,
        item('left', 'text', '(a)', [95,361,114,375]),
        item('leftNote', 'equation', '$$T=200K$$', [124,360,240,376]),
        item('right', 'text', '(b)', [284,360,303,375]),
        item('rightNote', 'equation', '$$T=300K$$', [324,359,453,376]),
        caption,
      ], {onProgress: e => { if (e.partialBlocks) frames.push(e.partialBlocks); }});
      assert(frames.length > 0 && [...frames, reply].every(rows =>
        rows.map(row => row.id).join(',') === 'body,b0' && rows[0].translated === equation.src &&
        rows[1].bbox.join(',') === '283,521,482,645'), 'cropped multi-panel figure preview');
      assert(reply[1].translated === '译文成功', 'translated figure caption');
      await pass('cropped multi-panel figure: omit paired labels and equations, retain body math and caption anchor');
    }
    const writes = [];
    view.writeClipboardText = (s,done) => { writes.push(s); done(); };

    const testRows=[
      'Spin 中文 spin $\\brokencommand$。',
      'H<sub>2</sub>O 轴<sup>3</sup> $\\alpha$',
      '两处相同 $\\brokencommand$ 和 $\\brokencommand$，中文 spin Spin',
      '示例 : `$\\brokencommand$` ![abcdef]('+resource+'passive)',
      '| 中文 | 量子 |\n| ---- | --- |\n| Spin | SPIN |',
      '$$\n\\begin{aligned}\nx &= y \\\\\nz &= 2\n\\end{aligned}\n$$',
    ].map((translated,i)=>({...blocks[i],translated}));
    render(testRows);
    const bad=()=>[...content.querySelectorAll('.zmt-math-has-error')];
    const num=()=>nav.querySelector('.zmt-math-count').textContent;
    assert(bad().length===3 && !nav.hidden && num().includes('3'),'missing errors '+bad().length+' '+num());
    assert(!!content.querySelector('table')&&!!content.querySelector('.zmt-math-block .katex'),'table / aligned');
    const state=report.navigation={copies:0,commits:0,models:0,pdf:0,requests:0,jumps:0};
    const before=await IOUtils.stat(path);
    const disk=await IOUtils.readUTF8(path);
    const beforeNet=await counts();
    const oldCommit=ctl.persistEdits,oldModel=ctl.createTranslator,oldJump=view.callbacks.onJumpToBlock;
    ctl.persistEdits=async ()=>{state.commits++;throw Error('unexpected save')};
    ctl.createTranslator=()=>{state.models++;throw Error('unexpected model')};
    view.callbacks.onJumpToBlock=()=>state.pdf++;
    const selectRange=(a,b)=>{
      content.focus();
      const range=win.document.createRange();
      range.setStartBefore(a);range.setEndAfter(b);
      win.getSelection().removeAllRanges();win.getSelection().addRange(range);
      b.dispatchEvent(new win.MouseEvent('mouseup',{bubbles:true,composed:true}));
    };
    const ctx=el=>el.dispatchEvent(new win.MouseEvent('contextmenu',{bubbles:true,composed:true,cancelable:true}));
    render(blocks);
    const tableBlock = content.querySelector('[data-block-id="b12"]');
    const table = tableBlock.querySelector('table');
    let target;
    const countJump = view.callbacks.onJumpToBlock;
    view.callbacks.onJumpToBlock = t => {target=t;};
    tableBlock.querySelector('.zmt-page-pill').click();
    view.callbacks.onJumpToBlock = countJump;
    assert(target?.blockId === 'b12' && target.page === 0 &&
      target.bbox.join() === blocks[12].bbox.join(), 'table physical target');
    assert(table && table.rows.length === 3 && table.querySelector('th').colSpan === 2 &&
      table.querySelector('td').rowSpan === 2 && table.querySelector('sub').textContent === '2',
      'table structure');
    assert(table.querySelectorAll('.katex').length === 2 && table.querySelector('.zmt-load-image') &&
      !table.querySelector('img') && !(await counts())['/table'], 'table math and passive images');
    const savedWidth = view.rootEl.style.width;
    view.rootEl.style.width = '286px';
    for (const dark of [false, true]) {
      view.rootEl.classList.toggle('zmt-dark', dark);
      const box = table.closest('.zmt-table-scroll');
      assert(box && box.scrollWidth > box.clientWidth && box.clientWidth <= 286, 'wide table clipping');
    }
    view.rootEl.style.width = savedWidth;
    view.rootEl.classList.remove('zmt-dark');
    for (const q of ['表内检索', '\\beta', 'β']) {
      search(q);
      assert(hit() === 'b12' && counter.textContent === '1 / 1', 'table search');
    }
    search(pdf.key);
    assert(!hit(), 'attachment key in search');
    input.focus(); key('Escape');
    if (!back.hidden) back.click();
    for (const copy of [view.copyPlainBtn, view.copyMdBtn]) {
      selectRange(table, table);
      ctx(table.querySelector('td'));
      copy.click();
    }
    assert(writes.length === 2 && writes.every(t => t.split('合并项').length === 2 &&
      !t.includes(pdf.key) && !t.includes('P.1')) && writes[0].includes('\t') && writes[1].includes('$x^2$'),
      'table copy');
    writes.length = 0;
    win.getSelection().removeAllRanges();
    await pass('HTML table spans, narrow light/dark scroll, offline math, search, image policy and both copy formats');
    render(testRows);
    const currentSource=JSON.stringify([...view.blockSources]);
    const mathNodes=[...content.querySelectorAll('[data-zmt-math]')];
    const origMarkup=content.firstElementChild.innerHTML;
    const paragraphs=content.querySelectorAll('p');
    selectRange(paragraphs[0],paragraphs[2]);
    ctx(paragraphs[0]);
    assert(!view.contextMenuEl.hidden,'menu missing');
    view.hideContextMenu();
    selectRange(mathNodes[0],mathNodes[0]);
    const initialSelection=win.getSelection().toString();
    assert(initialSelection,'missing range');
    search('spin');
    const longName='示例论文和附录'.repeat(20);
    view.setTitle(longName);
    const tocButton=root.querySelector('.zmt-toolbar .zmt-btn');
    const narrow=view.rootEl;
    const oldW=narrow.style.width;
    narrow.style.width='286px';
    for(const dark of [false,true]){
      narrow.classList.toggle('zmt-dark',dark);
      const bounds=narrow.getBoundingClientRect();
      tocButton.click();
      assert(!view.tocEl.hidden===!dark,'toc toggle');
      for(const it of [nav,...btns,input,counter,up,down,back,root.querySelector('.zmt-btn-close')]){
        const rect=it.getBoundingClientRect();
        assert(rect.width>0&&rect.left>=bounds.left-2&&rect.right<=bounds.right+2,'narrow overflow '+it.className);
      }
    }
    navResult.narrowInput=input.getBoundingClientRect().width;
    assert(navResult.narrowInput>80 && counter.scrollWidth<=counter.clientWidth+1,'counter or input clipped');
    narrow.style.width=oldW;
    narrow.classList.remove('zmt-dark');
    for(const control of [down,up,back]) {
      const e=new win.MouseEvent('mousedown',{button:0,bubbles:true,composed:true,cancelable:true});
      control.dispatchEvent(e);control.click();
      assert(e.defaultPrevented && win.getSelection().toString()===initialSelection,'selection changed by '+control.className);
    }
    assert(back.hidden && hit()==='b0','return disturbed hit');
    await pass('286px light/dark, TOC open/closed, long title, counter, arrows, close, reading return and range preserved');
    for(let j=0;j<10;j++){
      const m=new win.MouseEvent('mousedown',{button:0,bubbles:true,composed:true,cancelable:true});
      btns[1].dispatchEvent(m);
      assert(m.defaultPrevented,'does not protect selection');
      btns[1].click();
      assert(bad()[j%3].classList.contains('zmt-math-target'),'wrong formula '+j+' '+num());
      assert(win.getSelection().toString()===initialSelection,'selection changed');
      state.jumps++;
    }
    btns[0].click();
    assert(num().includes('3 / 3'),'reverse');
    assert(root.activeElement===content,'focus stolen by error buttons');
    win.getSelection().removeAllRanges();
    await pass('three distinct errors, narrow light/dark toolbar, cross-block and formula ranges, 10 forward jumps and reverse');
    input.focus();
    view.setBlockBusy('b0','忙碌测试',()=>{});
    for(const q of ['忙碌测试','取消','P.1','加载外部图片','abcdef','公式报错','KaTeX parse error','目录大纲','设置','αα','翻译中']){
      search(q);
      assert(counter.textContent==='0'&&!hit(),'unexpected match '+q+': '+counter.textContent+' '+hit());
    }
    view.setBlockBusy('b0',null);
    for(const q of ['H2O','轴3','\\alpha','α','begin{aligned}','量子']){
      search(q);
      assert(counter.textContent==='1 / 1','missed '+q+': '+counter.textContent);
      key();key('Enter',{shiftKey:true});
      assert(counter.textContent==='1 / 1','unstable single match '+q);
    }
    search('spin');
    assert(counter.textContent==='1 / 3'&&hit()==='b0'&&content.querySelectorAll('.zmt-block-search-hit').length===3,'wrong initial');
    key(); assert(hit()==='b2','Enter');
    for(const props of [{ctrlKey:true},{altKey:true},{metaKey:true},{isComposing:true}]){
      assert(!key('Enter',props) && hit()==='b2','ignored key');
    }
    input.dispatchEvent(new win.CompositionEvent('compositionstart',{bubbles:true}));
    assert(!key('Enter')&&!key('Escape')&&hit()==='b2','IME key');
    input.value='中文';
    input.dispatchEvent(new win.CompositionEvent('compositionend',{bubbles:true}));
    assert(hit()==='b0'&&counter.textContent==='1 / 3','IME end');
    key('Enter',{shiftKey:true});
    assert(hit()==='b4'&&counter.textContent==='3 / 3','Shift+Enter');
    key();assert(hit()==='b0','Enter forward cycle');
    assert(!key('c',{ctrlKey:true})&&!key('c',{ctrlKey:true,shiftKey:true}),'search copy conflict');
    content.focus();
    assert(!key()&&hit()==='b0','key without focus');
    input.focus();key('Escape');
    assert(counter.hidden&&!content.querySelector('.zmt-block-search-hit,.zmt-block-search-current'),'clear');
    assert(origMarkup===content.firstElementChild.innerHTML && mathNodes.every(n=>content.contains(n)) && currentSource===JSON.stringify([...view.blockSources]),'mutated content');
    await pass('six paragraphs, count by block, exclude chrome, scripts, TeX, rendered Greek, table, multiline math, IME and focus');
    input.focus();
    search('spin');
    key();
    assert(hit()==='b2' && num().includes('3 / 3'),'start refresh');
    render(testRows);
    assert(hit()==='b2' && num().includes('3 / 3'),'refresh lost active');
    view.showPartialBlocks([{...testRows[0],translated:'预览'},{...testRows[1],translated:''}]);
    assert(nav.hidden&&!hit()&&counter.textContent==='0','preview');
    render(testRows);
    assert(hit()==='b2' && num().includes('3 / 3'),'restore preview '+hit()+' '+num());
    view.updateBlock({...testRows[2],translated:'删除命中'});
    assert(hit()==='b4' && bad().length===1,'incremental invalidation');
    view.updateBlock(testRows[2]);
    assert(hit()==='b4' && bad().length===3,'undo invalidation');
    render(testRows,'other-file.md');
    assert(!input.value&&counter.hidden&&!hit()&&num()==='共 3 处','new document');
    render(blocks);
    await delay(320);
    state.copies=writes.length;
    const afterNet=await counts();
    state.requests=Object.entries(afterNet).reduce((s,[k,v])=>s+v-(beforeNet[k]||0),0);
    if (state.requests) {
      // Only the fixture server's fixed route names and integer counters.
      report.unexpectedRequests = Object.fromEntries(Object.entries(afterNet)
        .map(([route, count]) => [route, count - (beforeNet[route] || 0)]).filter(([,change]) => change));
    }
    const after=await IOUtils.stat(path);
    state.fileUnchanged=before.lastModified===after.lastModified && disk===await IOUtils.readUTF8(path);
    assert(state.fileUnchanged && !state.copies && !state.models && !state.commits && !state.pdf && !state.requests,'side effect '+JSON.stringify(state));
    ctl.persistEdits=oldCommit;ctl.createTranslator=oldModel;view.callbacks.onJumpToBlock=oldJump;
    await pass('refresh, partial preview, undo, file switch, zero copy/commit/model/network/PDF changes');

    render(testRows);
    input.focus();
    search('spin');
    const native=Components.classes['@mozilla.org/text-input-processor;1'].createInstance(Components.interfaces.nsITextInputProcessor);
    assert(native.beginInputTransactionForTests(win),'keyboard init');
    const enter=new win.KeyboardEvent('',{key:'Enter',code:'Enter',keyCode:13});
    const shift=new win.KeyboardEvent('',{key:'Shift',code:'ShiftLeft',keyCode:16,location:1});
    const escape=new win.KeyboardEvent('',{key:'Escape',code:'Escape',keyCode:27});
    native.keydown(enter);native.keyup(enter);
    assert(hit()==='b2','native Enter '+hit());
    native.keydown(shift);native.keydown(enter);native.keyup(enter);native.keyup(shift);
    assert(hit()==='b0','native Shift+Enter '+hit());
    native.keydown(escape);native.keyup(escape);
    assert(!hit()&&!input.value,'native Escape '+hit());
    await pass('native keyboard Enter, Shift+Enter and Escape in search');
    input.focus();search('spin');
    down.focus();
    assert(root.activeElement===down && down.getAttribute('aria-label'),'search next focus');
    native.keydown(enter);native.keyup(enter);assert(hit()==='b2','native down key');
    up.focus();
    assert(root.activeElement===up && up.getAttribute('aria-label'),'search previous focus');
    native.keydown(enter);native.keyup(enter);assert(hit()==='b0','native up key');
    back.focus();
    assert(root.activeElement===back,'origin focus');
    native.keydown(enter);native.keyup(enter);
    assert(back.hidden && hit()==='b0' && input.value==='spin','return via keyboard');
    await pass('native keyboard activates each focused search button and return exactly once');
    input.focus();search('spin');
    const articles=content.querySelectorAll('.zmt-block');
    const para=articles[0].querySelector('p');
    for(const btn of [view.copyPlainBtn,view.copyMdBtn]){
      selectRange(para.firstChild,para.lastChild);
      ctx(para);
      assert(view.pendingCopyRange && !nav.hidden && !counter.hidden,'selection with navigation visible');
      btn.click();
    }
    assert(writes.length===2 && writes.every(s=>s.includes('Spin')&&!/公式报错|上一处|下一处|1 \/ 3|P\.1/.test(s)),'copy leaked controls');
    report.visibleControlCopies=writes.length;
    writes.length=0;
    win.getSelection().removeAllRanges();
    input.focus();key('Escape');
    render(blocks);
    await pass('plain/Markdown copies with both controls visible exclude navigation and page pills');

    const node = content.querySelector('.zmt-block p').firstChild;
    const select = () => {
      content.focus();
      const range = win.document.createRange();
      range.selectNodeContents(node);
      const sel = win.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      node.parentElement.dispatchEvent(new win.MouseEvent('mouseup',{ bubbles:true, composed:true }));
    };
    select();
    await delay(380);
    if (writes.length) throw Error('implicit copy');
    await pass('selection + mouseup no plugin write');
    for (const button of [view.copyPlainBtn, view.copyMdBtn]) {
      select();
      node.parentElement.dispatchEvent(new win.MouseEvent('contextmenu',{ bubbles:true, cancelable:true, composed:true }));
      if (!view.pendingCopyRange) throw Error('context selection not found');
      button.click();
    }
    report.copyCount = writes.length;
    if (writes.length !== 2 || !writes.every(s=>s.includes('译文示例'))) throw Error('context copy failed');
    await pass('plain and Markdown menu copy with test sink');
    select();
    {
      const tip = Components.classes['@mozilla.org/text-input-processor;1'].createInstance(Components.interfaces.nsITextInputProcessor);
      if (!tip.beginInputTransactionForTests(win)) throw Error('test input unavailable');
      const ctrl = new win.KeyboardEvent('', {key:'Control',code:'ControlLeft',keyCode:17,location:1});
      const c = new win.KeyboardEvent('', {key:'c',code:'KeyC',keyCode:67});
      const blockNative = e => { if(e.ctrlKey && e.key === 'c') e.preventDefault(); };
      win.document.addEventListener('keydown',blockNative,true);
      try {
        tip.keydown(ctrl);
        tip.keydown(c);
        tip.keyup(c);
        tip.keyup(ctrl);
      } finally {
        win.document.removeEventListener('keydown',blockNative,true);
      }
      report.keyWrites = writes.length - 2;
      if (report.keyWrites !== 1) throw Error('Ctrl+C writes '+report.keyWrites);
      await pass('native test keyboard Ctrl+C exactly one plugin write');
    }
    select();
    const protectedKey = e => { if(e.ctrlKey) e.preventDefault(); };
    win.document.addEventListener('keydown',protectedKey,true);
    try {
      const keyboard=Components.classes['@mozilla.org/text-input-processor;1'].createInstance(Components.interfaces.nsITextInputProcessor);
      assert(keyboard.beginInputTransactionForTests(win),'input processor init');
      const ctrl = new win.KeyboardEvent('', {key:'Control',code:'ControlLeft',keyCode:17,location:1});
      const ins = new win.KeyboardEvent('', {key:'Insert',code:'Insert',keyCode:45});
      keyboard.keydown(ctrl); keyboard.keydown(ins); keyboard.keyup(ins); keyboard.keyup(ctrl);
      assert(writes.length===4,'Ctrl+Insert '+writes.length);
      const c = new win.KeyboardEvent('', {key:'c',code:'KeyC',keyCode:67});
      input.focus();
      keyboard.keydown(ctrl); keyboard.keydown(c); keyboard.keyup(c); keyboard.keyup(ctrl);
      assert(writes.length===4,'captured search copy');
      report.insertWrites=writes.length-3;
      await pass('Ctrl+Insert once, no plugin copy while search has focus');
    }finally{win.document.removeEventListener('keydown',protectedKey,true);}
    content.focus();win.getSelection().removeAllRanges();
    const saved = await IOUtils.readUTF8(path);
    await IOUtils.writeUTF8(path, saved + '\nNOTES-033');
    content.scrollTop = 440;
    const pos = content.scrollTop;
    if (!await ctl.refreshTranslationForReader(reader)) throw Error('refresh failed');
    report.scroll = [pos,content.scrollTop];
    if (pos<=0 || Math.abs(content.scrollTop-pos)>3) throw Error('position not kept');
    await pass('external notes and scroll retained');
    const base = ctl.docsByTab.get(reader.tabID);
    await ctl.persistEdits(reader.tabID,pdf,base,[{id:'b0',translated:'修正首段'},{id:'b35',translated:'修正末段'}],'test',{aborted:false});
    const updated = await IOUtils.readUTF8(path);
    if (!updated.includes('NOTES-033') || !updated.includes('修正末段') || !updated.includes('修正首段')) throw Error('batch');
    await pass('multi-block commit and notes');
    if (!await ctl.undoBlockChange(reader.tabID,'b35')) throw Error('undo');
    const restored = await IOUtils.readUTF8(path);
    if (!restored.includes('NOTES-033') || restored.includes('修正末段') || !restored.includes('修正首段')) throw Error('bad undo');
    await pass('selective undo');
    let requests = 0;
    ctl.createTranslator = () => ({
      retranslateBlocks: async input => {
        requests++;
        await delay(40);
        return Object.fromEntries(input.map(b=>[b.id,b.type === 'table'
          ? b.src.replace('表内检索', '重译后表格') : '重译回归 '+b.id]));
      },
      repairFormula: async () => ({fixed:'x^3'}),
    });
    Zotero.Prefs.set('extensions.zotero.zmt.llmApiKey','test-only',true);
    view.appendLog('warn','Diagnostic fixture test-only');
    assert(!view.logEntries.at(-1).includes('test-only') && !view.logLinesEl.textContent.includes('test-only'),
      'secret in log');
    await pass('configured fake credential is redacted from stored and visible logs');
    const a = ctl.retranslateSelectedBlocks(reader.tabID,['b1','b2']);
    const b = ctl.retranslateSelectedBlocks(reader.tabID,['b1']);
    const results = await Promise.all([a,b]);
    report.retranslations = results;
    if (!results[0] || results[1] || requests!==1) throw Error('concurrency');
    await pass('same-block reentry rejected and batch saved');
    const formula = await ctl.repairFormulaForBlock(reader.tabID, {mode:'single-math',blockId:'b3',items:[{mathIndex:0,kind:'inline',tex:'x^2'}]});
    if (!formula || !(await IOUtils.readUTF8(path)).includes('$x^3$')) throw Error('formula repair');
    await pass('mock formula repair through reader and real file');
    const edit=async (edits)=>ctl.persistEdits(reader.tabID,pdf,ctl.docsByTab.get(reader.tabID),edits,'test',{aborted:false});
    const broken='$\\missingmacrozmt$';
    await edit([{id:'b5',translated:'缺式一 '+broken},{id:'b7',translated:'双式 '+broken+' 和 '+broken}]);
    const flow=report.repairs=[bad().length];
    assert(flow[0]===3 && !nav.hidden,'prepare 3 actual errors '+flow);
    const action = async(fn,fire)=>{
      let called;
      const prev=ctl[fn];
      const result=new Promise((resolve,reject)=>{
        ctl[fn]=(...args)=>{
          called=true;
          return prev.apply(ctl,args).then(value=>{resolve(value);return value;},reject);
        };
      });
      try {
        fire();
        assert(called,'menu did not dispatch '+fn);
        assert(await result,'failed '+fn+' '+view.noticeEl.textContent);
      } finally{ctl[fn]=prev;}
    };
    win.getSelection().removeAllRanges();
    btns[1].click();btns[1].click();
    ctx(bad()[1]);
    assert(view.pendingFormulaTarget?.items[0].mathIndex===0 && view.pendingFormulaTarget?.blockId==='b7','target');
    await action('repairFormulaForBlock',()=>view.repairFormulaBtn.click());
    flow.push(bad().length);
    assert(bad().length===2&&bad()[1].dataset.zmtMathIndex==='1'&&(await IOUtils.readUTF8(path)).includes('双式 $x^3$'),'real repair '+flow);
    btns[1].click();
    assert(bad()[1].classList.contains('zmt-math-target'),'skip after repair');
    ctx(bad()[1]);
    assert(!view.undoBlockBtn.hidden,'undo menu missing');
    await action('undoBlockChange',()=>view.undoBlockBtn.click());
    flow.push(bad().length);
    assert(bad().length===3 && (await IOUtils.readUTF8(path)).includes('双式 '+broken),'real undo '+flow);
    assert(await ctl.retranslateSelectedBlocks(reader.tabID,['b5','b7']),'batch retranslation');
    flow.push(bad().length);
    assert(!bad().length&&nav.hidden&&flow.join() === '3,2,3,0','post batch '+flow);
    input.focus();search('重译回归');key();
    const mark=hit(),offset=content.scrollTop;
    const editText=await IOUtils.readUTF8(path);
    await IOUtils.writeUTF8(path,editText.replace('NOTES-033','NOTES-033\nANOTHER-NOTE'));
    assert(await ctl.refreshTranslationForReader(reader),'external note refresh');
    assert(hit()===mark && Math.abs(content.scrollTop-offset)<3,'lost active/scroll during external refresh');
    assert((await IOUtils.readUTF8(path)).includes('ANOTHER-NOTE'),'external notes lost');
    assert(!back.hidden,'external edit cleared origin');
    back.click();assert(back.hidden && hit()===mark,'return lost external hit');
    await pass('real attachment 3→2→3→0 using context repair/undo and batch retranslation, search and offset across external edit');

    await edit([{id:'b12',translated:tableText.replace('$x^2$',broken)}]);
    assert(bad().length === 1 && bad()[0].closest('td'), 'table error count');
    btns[1].click();
    ctx(bad()[0]);
    assert(view.pendingFormulaTarget?.items[0].mathIndex === 1 &&
      view.pendingFormulaTarget.blockId === 'b12', 'table formula offset');
    await action('repairFormulaForBlock',()=>view.repairFormulaBtn.click());
    assert(!bad().length && (await IOUtils.readUTF8(path)).includes('<td>$x^3$</td>') &&
      content.querySelector('td[rowspan="2"]'), 'table formula repair');
    assert(await ctl.undoBlockChange(reader.tabID,'b12') && bad().length === 1, 'table undo');
    await edit([{id:'b12',translated:tableText}]);
    await pass('table error navigation, repair by index after caption math and undo on saved file');
    assert(await ctl.retranslateSelectedBlocks(reader.tabID,['b12']), 'table retranslation');
    assert(content.querySelector('td[rowspan="2"]') && content.textContent.includes('重译后表格') &&
      (await IOUtils.readUTF8(path)).includes('<td>重译后表格</td>'), 'translated table structure');
    assert(await ctl.undoBlockChange(reader.tabID,'b12') && content.textContent.includes('表内检索'),
      'restore table');
    await pass('table retranslation and selective undo retain the HTML grid');

    const external = (await IOUtils.readUTF8(path)).replace('译文示例 14 ', '外部改动 ');
    assert(external.includes('外部改动 '), 'external change fixture');
    await IOUtils.writeUTF8(path,external);
    await edit([{id:'b13',translated:'本地改动'}]);
    const merged = await IOUtils.readUTF8(path);
    assert(merged.includes('外部改动 ') && merged.includes('本地改动'), 'lost external edit');
    const conflicting = merged.replace('外部改动 ', '再次编辑 ');
    await IOUtils.writeUTF8(path,conflicting);
    let stopped = false;
    try {
      await edit([{id:'b13',translated:'不得提交'}, {id:'b14',translated:'重叠改动'}]);
    } catch (error) {
      stopped = String(error).includes('目标段落已被编辑');
    }
    assert(stopped && (await IOUtils.readUTF8(path)) === conflicting, 'partial write on conflict');
    assert(await ctl.refreshTranslationForReader(reader), 'reload after conflict');
    await pass('preserve unrelated external edits and reject the whole batch on target conflict');

    const agentWrites = [];
    Object.defineProperty(mainWindow.navigator,'clipboard',{ configurable:true, value:{ writeText: async text => agentWrites.push(text) } });
    const prepared = await ctl.prepareAndCopyAgentPrompt(reader);
    const task = ctl.prompts.get(reader.tabID);
    if (!prepared || !task || task.info.outputPath === path) throw Error('agent export ' + view.lastErrorText);
    await ctl.recopyAgentPrompt(reader);
    if (agentWrites.length!==2 || agentWrites[0]!==agentWrites[1]) throw Error('agent prompt reuse');
    await pass('PDF.js export and exact recopy with test clipboard');
    const marker = task.prompt.match(/<!-- zmt-complete:[^>]+-->/)[0];
    const meta=JSON.parse(await IOUtils.readUTF8(PathUtils.join(PathUtils.parent(task.info.outputPath),'meta.json')));
    const text=meta.blocks.map(b=>'<!-- zt:'+b.id+' -->\n外部译文 $a$。').join('\n\n');
    await IOUtils.writeUTF8(task.info.outputPath,text);
    if (await ctl.refreshTranslationForReader(reader,{autoTriggered:true})) throw Error('accepted incomplete');
    if (!(await IOUtils.readUTF8(path)).includes('NOTES-033')) throw Error('lost note');
    await IOUtils.writeUTF8(task.info.outputPath,text+'\n'+marker);
    if (!await ctl.refreshTranslationForReader(reader,{autoTriggered:true})) throw Error('agent import '+view.noticeEl.textContent);
    await pass('unconfirmed candidate rejected then completed task accepted');
    if (!(await IOUtils.readUTF8(path)).includes('NOTES-033')) throw Error('notes lost across Agent import');
    await pass('end notes preserved across Agent replacement');
    if (ctl.undoSnapshots.size) throw Error('stale undo');
    if (ctl.agentWatchers.size) throw Error('stale focus listener');
    await pass('task and undo invalidation');

    await ctl.toggleForReader(reader);
    await ctl.toggleForReader(reader);
    if (!ctl.splitManager.sessions.get(reader.tabID)?.view?.contentEl.querySelector('.katex')) throw Error('reopen');
    await pass('close and reopen');

    const tabs = mainWindow.Zotero_Tabs;
    const lifecycle = report.lifecycle = {panelCycles:0, pdfCycles:0};
    const present = () => ctl.splitManager.sessions.get(reader.tabID);
    for(let i=0;i<30;i++){
      const s=present();
      if(!s || s.parent.querySelectorAll('.zmt-panel-host').length!==1)throw Error('extra panels at '+i);
      if (!i) {
        const splitter=s.splitter;
        splitter.dispatchEvent(new win.PointerEvent('pointerdown',{button:0,bubbles:true}));
        win.dispatchEvent(new win.Event('blur'));
        if ([...win.document.querySelectorAll('div')].some(d=>d.style?.zIndex==='99999'&&d.style?.cursor==='col-resize')) throw Error('drag overlay');
      }
      await ctl.toggleForReader(reader);
      if(present() || ctl.agentWatchers.size) throw Error('close '+i);
      await ctl.toggleForReader(reader);
      lifecycle.panelCycles++;
    }
    await pass('30 panel cycles, drag blur and listener cleanup');

    const focusCalls=[];
    const refresh=ctl.refreshTranslationForReader;
    try {
      ctl.refreshTranslationForReader=async function(r,options){focusCalls.push(options.autoTriggered);return false;};
      const target={outputPath:path,sidecarPath:''};
      ctl.watchAgentOutput(reader,target,0);
      ctl.watchAgentOutput(reader,target,0);
      win.dispatchEvent(new win.Event('focus'));
      await delay(200);
      await ctl.toggleForReader(reader);
      win.dispatchEvent(new win.Event('focus'));
      await delay(180);
      if(focusCalls.length!==1||!focusCalls[0]||ctl.agentWatchers.size)throw Error('focus listener count '+focusCalls);
      await ctl.toggleForReader(reader);
    } finally {ctl.refreshTranslationForReader=refresh;}
    lifecycle.focusCalls=focusCalls.length;
    await pass('only one focus reload and none after collapse');
    const doc=reader._iframeWindow.document;
    lifecycle.tools=doc.querySelectorAll('.zmt-toolbar-split').length;
    if(lifecycle.tools!==1)throw Error('toolbar count '+lifecycle.tools);
    const holder=doc.querySelector('.zmt-toolbar-split').parentElement;
    for(let i=0;i<3;i++){
      ctl.handleRenderToolbar({reader,doc,append:node=>holder.appendChild(node)});
      doc.querySelector('.zmt-toolbar-caret').click();
      if(doc.querySelectorAll('.zmt-toolbar-split').length!==1||doc.querySelectorAll('.zmt-toolbar-dropdown').length!==1) throw Error('toolbar/menu repeat');
    }
    await pass('toolbar redraw and single menu');
    const toolbarMenu = doc.querySelector('.zmt-toolbar-dropdown');
    doc.defaultView.dispatchEvent(new doc.defaultView.Event('resize'));
    assert(toolbarMenu.isConnected && toolbarMenu.querySelectorAll('[role="menuitem"]').length === 5,
      'reader resize dismissed the toolbar menu');
    doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', {key:'Escape'}));
    assert(!toolbarMenu.isConnected && doc.querySelector('.zmt-toolbar-caret').getAttribute('aria-expanded') === 'false',
      'toolbar menu did not dismiss on Escape');
    await pass('toolbar menu survives reader resize and still closes on Escape');

    // Zotero 11 would reuse our existing tab for openInWindow. Open a reader-only
    // main window the way Zotero itself does, keeping 7–10's ReaderWindow path.
    const movableTabs = typeof tabs.moveToWindow === 'function';
    const openIndependent = async item => {
      const before = new Set(Zotero.getMainWindows());
      if (movableTabs) {
        const other = Zotero.openMainWindow({readerTabState:{itemID:item.id}});
        assert(other && !before.has(other), 'expected a new test window');
        await new Promise(resolve => other.addEventListener('load', resolve, {once:true}));
        await other.ZoteroPane.loadedPromise;
        const id = other.Zotero_Tabs.selectedID;
        await other.Zotero_Tabs.getLoadPromise(id);
        const opened = Zotero.Reader.getByTabID(id);
        assert(opened?.itemID === item.id && opened._iframe?.ownerDocument.defaultView === other &&
          !other.ZoteroPane.libraryView, 'wrong reader-only window');
        return opened;
      }
      const opened = await Zotero.Reader.open(item.id,null,{openInWindow:true});
      assert(opened?.itemID === item.id && !before.has(opened._iframe?.ownerDocument.defaultView),
        'expected an independent reader window');
      return opened;
    };
    assert(movableTabs === (parseInt(Zotero.version,10) >= 11), 'unexpected host window model');
    const standalone=await openIndependent(pdf);
    const independent=ctl.readerContext(standalone);
    for(let j=0;j<80 && !ctl.toolbarMenuCleanups.has(independent.tabID);j++) await delay(75);
    if (independent.tabID===reader.tabID || !ctl.toolbarMenuCleanups.has(independent.tabID)) throw Error('detached window not isolated');
    await ctl.toggleForReader(standalone);
    const secondary=ctl.splitManager.sessions.get(independent.tabID);
    if(!secondary || secondary.view===present().view || !secondary.view.contentEl.querySelector('.katex'))throw Error('missing detached panel');
    if(ctl.findReader(independent.tabID)?.itemID!==reader.itemID)throw Error('reader lookup failed');
    const mainSearch=present().view.shadow.querySelector('.zmt-search');
    const detachedSearch=secondary.view.shadow.querySelector('.zmt-search');
    mainSearch.value='外部译文';
    mainSearch.dispatchEvent(new win.Event('input'));
    assert(!detachedSearch.value && secondary.view.shadow.querySelector('.zmt-search-count').hidden,'leaked search');
    detachedSearch.value='other';
    detachedSearch.dispatchEvent(new win.Event('input'));
    assert(mainSearch.value==='外部译文','changed other window search');
    const mainBack=present().view.shadow.querySelector('.zmt-reading-back');
    const windowBack=secondary.view.shadow.querySelector('.zmt-reading-back');
    assert(!mainBack.hidden && windowBack.hidden,'shared window return');
    detachedSearch.value='外部译文';
    detachedSearch.dispatchEvent(new win.Event('input'));
    secondary.view.shadow.querySelector('.zmt-search-next').click();
    windowBack.click();assert(windowBack.hidden&&!mainBack.hidden,'cross-window return');
    present().view.shadow.querySelector('.zmt-search-prev').click();
    mainBack.click();assert(mainBack.hidden,'main return retained');
    await pass('two independent windows step and return');
    mainSearch.value='';
    mainSearch.dispatchEvent(new win.Event('input'));
    await pass('independent window queries');
    const windowToClose=independent._iframe.ownerDocument.defaultView;
    if(windowToClose===mainWindow)throw Error('unsafe window identity');
    standalone.close();
    for(let j=0;j<50 && ctl.readers.has(independent.tabID);j++) await delay(70);
    if(ctl.readers.has(independent.tabID)||ctl.splitManager.sessions.has(independent.tabID)||!present())throw Error('detached state was retained');
    for(let j=0;j<50 && !windowToClose.closed;j++) await delay(70);
    assert(windowToClose.closed && !mainWindow.closed, 'test window was not closed in isolation');
    await pass('isolated detached window and resource disposal');
    const currentView = present().view;
    const sentinel = 'ML-summary-' + Date.now();
    let translateCalls=0;
    ctl.createTranslator=()=>({
      translateBlocks:async (items,options)=>{
        translateCalls++;
        const list=Array.from({length:5},(_,i)=>({id:'b'+i,src:sentinel+' '+i,translated:'模拟译文 $x$ '+i,type:'text',page:0}));
        list[3].translated=list[3].src;
        list[4].translated=list[4].src;
        options.onProgress({stage:'translating',current:3,total:4,message:'summary',partialBlocks:list,summary:{translated:3,preserved:1,missingIds:['b4']}});
        return list;
      }
    });
    const outcome=await ctl.runTranslationForReader(reader,{forceRetranslate:true});
    if(!outcome || !currentView.noticeEl.textContent.includes('待补译 1 段'))throw Error('missing summary '+currentView.noticeEl.textContent);
    currentView.noticeEl.querySelector('button').click();
    if(!currentView.contentEl.querySelector('[data-block-id="b4"].zmt-highlight-flash') || translateCalls!==1)throw Error('missing jump');
    if(!(await IOUtils.readUTF8(path)).includes('NOTES-033'))throw Error('whole document note');
    await pass('completion counts, jump without retry and note preservation');
    let showPreview;
    const preview = new Promise(resolve=>{showPreview=resolve});
    ctl.createTranslator=()=>({translateBlocks:async (items,options)=>{
      options.onProgress({stage:'translating',current:1,total:2,message:'partial',partialBlocks:[{...items[0],translated:'测试中断'}]});
      showPreview();
      await new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(Error('aborted'))));
    }});
    const originalText=await IOUtils.readUTF8(path);
    const running=ctl.runTranslationForReader(reader,{forceRetranslate:true});
    await Promise.race([preview,delay(2000)]);
    ctl.activeJobs.get(reader.tabID)?.abort();
    await running;
    if (currentView.previewing || !currentView.contentEl.textContent.includes('模拟译文') || (await IOUtils.readUTF8(path))!==originalText) throw Error('cancel restoration');
    await pass('cancel restores saved translation without writing');

    let r=reader;
    for(let i=0;i<30;i++){
      const id=r.tabID;
      tabs.close(id);
      for(let j=0;j<35 && ctl.readers.has(id);j++) await delay(60);
      if(ctl.readers.has(id)||ctl.mouseUpCleanups.has(id)||ctl.toolbarMenuCleanups.has(id)||ctl.docsByTab.has(id)||ctl.splitManager.sessions.has(id)) throw Error('tab state remained '+i);
      lifecycle.pdfCycles++;
      if(i+1===30) break;
      r=await Zotero.Reader.open(pdf.id);
      for(let j=0;j<80 && !ctl.toolbarMenuCleanups.has(r.tabID);j++) await delay(70);
      if(!ctl.toolbarMenuCleanups.has(r.tabID)) throw Error('toolbar absent '+i);
      await ctl.toggleForReader(r);
      if(!ctl.splitManager.sessions.has(r.tabID))throw Error('panel open failed '+i);
      if(i%5===1) await store();
    }
    await pass('PDF tab lifecycle');
    const parent = new Zotero.Item('journalArticle');
    parent.setField('title', 'One paper with two PDFs');
    await parent.saveTx();
    const siblings = [];
    for (const name of ['main', 'supplement']) {
      const file = PathUtils.join(dir, name + '.pdf');
      await IOUtils.copy(PathUtils.join(dir, 'fixture.pdf'), file);
      const item = await Zotero.Attachments.importFromFile({file, parentItemID:parent.id, contentType:'application/pdf'});
      const tab = await Zotero.Reader.open(item.id);
      await delay(800);
      const res = await invoke('import', {itemKey:item.key, blocks:[{...blocks[0], translated:name}], openSplitView:true});
      assert(res[0] === 200, 'sibling import');
      siblings.push({tab,item,name,attachment:JSON.parse(res[2])});
    }
    for (const {tab,item,name,attachment} of siblings) {
      assert(await ctl.refreshTranslationForReader(tab), 'sibling refresh');
      const pane = ctl.splitManager.sessions.get(tab.tabID).view;
      const label = pane.shadow.querySelector('.zmt-meta-badge').title;
      assert(label.includes(item.key) && label.includes(name+'.pdf') && label.includes(attachment.attachmentKey) &&
        label.includes(PathUtils.filename(attachment.filePath)) && pane.contentEl.querySelector('p').textContent === name,
        'sibling attachment mismatch');
    }
    assert(siblings[0].attachment.filePath !== siblings[1].attachment.filePath, 'shared translation');
    await pass('main and supplementary PDFs under one item retain separate translations across refresh');

    const waitFor = async (test, message) => {
      for (let i = 0; i < 120; i++) {
        if (await test()) return;
        await delay(60);
      }
      throw Error(message);
    };
    const activePaper = async () => {
      const reply = await endpoint('status').init({method:'GET'});
      assert(reply[0] === 200, 'status failed');
      return JSON.parse(reply[2]).activePaper;
    };
    const selectPaper = async (owner, tab, item) => {
      if (tab.tabID) owner.Zotero_Tabs.select(tab.tabID);
      owner.focus();
      await waitFor(async () => {
        const current = await activePaper();
        return current?.pdfItemKey === item.key && (!tab.tabID || current.tabID === tab.tabID);
      }, 'wrong active PDF or window');
    };
    const [primary, supplement] = siblings;
    await selectPaper(mainWindow, supplement.tab, supplement.item);
    const implicit = await invoke('extract', {parser:'pdfjs'});
    assert(implicit[0] === 200 && JSON.parse(implicit[2]).pdfPath === await supplement.item.getFilePathAsync(),
      'implicit extraction ignored the selected tab');
    const explicit = await invoke('extract', {parser:'pdfjs', itemKey:primary.item.key});
    assert(explicit[0] === 200 && JSON.parse(explicit[2]).pdfPath === await primary.item.getFilePathAsync(),
      'explicit extraction ignored the attachment key');
    await pass('implicit extraction follows the selected PDF and explicit attachment keys take priority');
    tabs.select(libraryTabID);
    await waitFor(async () => tabs.selectedID === libraryTabID && (await activePaper()) === null, 'library has an active PDF');
    // The endpoints must reject before starting a job, even though both PDFs are open.
    const savedRun = ctl.runTranslationForReader;
    let attempts = 0;
    try {
      ctl.runTranslationForReader = async () => { attempts++; return null; };
      assert((await invoke('extract',{parser:'pdfjs'}))[0] === 400, 'implicit extract in library');
      assert((await invoke('translate',{}))[0] === 400 && attempts === 0, 'implicit translate in library');
      if (movableTabs) {
        const secondLibrary = tabs.addLibraryTab(mainWindow.ZoteroPane.getNewLibraryTabData());
        assert(secondLibrary && secondLibrary !== libraryTabID, 'expected a distinct library tab');
        await tabs.getLoadPromise(secondLibrary);
        assert(tabs.selectedID === secondLibrary && tabs.selectedIsLibrary &&
          (await activePaper()) === null, 'another library tab has an active PDF');
        assert((await invoke('extract',{parser:'pdfjs'}))[0] === 400 &&
          (await invoke('translate',{}))[0] === 400 && attempts === 0, 'implicit request in second library');
        tabs.select(libraryTabID);
        tabs.close(secondLibrary);
        await pass('second library tab has its own ID and cannot target a background reader');
      }
    } finally {
      ctl.runTranslationForReader = savedRun;
    }
    await pass('library selection refuses implicit extraction and translation');
    await selectPaper(mainWindow, primary.tab, primary.item);
    const otherReader = await openIndependent(supplement.item);
    const otherKey = ctl.readerContext(otherReader).tabID;
    await waitFor(() => ctl.toolbarMenuCleanups.has(otherKey), 'independent toolbar');
    const otherWindow = otherReader._iframe.ownerDocument.defaultView;
    assert(otherWindow && otherWindow !== mainWindow && !otherWindow.closed, 'unsafe second window');
    await selectPaper(otherWindow, otherReader, supplement.item);
    const beforePrimary = await IOUtils.readUTF8(primary.attachment.filePath);
    let activeTranslationRequests = 0;
    ctl.createTranslator = () => ({translateBlocks:async items => {
      activeTranslationRequests++;
      return items.map(block => ({...block, translated:'supplement only'}));
    }});
    const translated = await invoke('translate', {force:true});
    assert(translated[0] === 200 && JSON.parse(translated[2]).pdfItemKey === supplement.item.key &&
      activeTranslationRequests === 1 && (await IOUtils.readUTF8(supplement.attachment.filePath)).includes('supplement only') &&
      (await IOUtils.readUTF8(primary.attachment.filePath)) === beforePrimary, 'translated the wrong window');
    assert(ctl.splitManager.sessions.has(otherKey), 'translation opened in another window');
    await pass('implicit translation in an independent window writes only its active PDF');
    await selectPaper(mainWindow, primary.tab, primary.item);
    const stableID = ctl.readerContext(primary.tab).tabID;
    if (movableTabs) {
      const movePrimary = async (from, to) => {
        const oldID = primary.tab.tabID;
        const newID = await from.Zotero_Tabs.moveToWindow(oldID, to);
        assert(newID && newID !== oldID && primary.tab.tabID === newID &&
          Zotero.Reader.getByTabID(newID) === primary.tab && !Zotero.Reader.getByTabID(oldID), 'reader did not move');
        await waitFor(() => {
          const s = ctl.splitManager.sessions.get(stableID);
          return s?.pdfIframe === primary.tab._iframe && s.panelHost.isConnected &&
            s.panelHost.ownerDocument.defaultView === to && ctl.readers.get(stableID)?.owner === to &&
            ctl.toolbarMenuCleanups.has(stableID);
        }, 'unbound panel after moving');
        await selectPaper(to, primary.tab, primary.item);
        assert(ctl.readerContext(primary.tab).tabID === stableID && ctl.findReader(stableID)?.itemID === primary.item.id &&
          ctl.docsByTab.get(stableID)?.itemID === primary.item.id, 'lost session identity');
        assert(primary.tab._iframeWindow.document.querySelectorAll('.zmt-toolbar-split').length === 1 &&
          primary.tab._iframe.parentElement.querySelectorAll('.zmt-panel-host').length === 1, 'duplicate or missing controls');
      };
      const panel = () => ctl.splitManager.sessions.get(stableID).view;
      const query = panel().shadow.querySelector('.zmt-search');
      query.value = 'main';
      query.dispatchEvent(new mainWindow.Event('input'));
      await movePrimary(mainWindow, otherWindow);
      assert(panel().shadow.querySelector('.zmt-search').value === 'main' &&
        panel().contentEl.textContent.includes('main'), 'lost search or translation on move');
      await pass('move a loaded reader between windows with its search, translation and toolbar');

      // Hold the mock translator at a known point, move the same reader back,
      // close its former window, then cancel through the migrated controls.
      let signal;
      ctl.createTranslator = () => ({translateBlocks:async (items, options) => {
        signal = options.signal;
        options.onProgress({stage:'translating', current:1, total:2, message:'partial',
          partialBlocks:[{...items[0],translated:'during transfer'}]});
        return new Promise((_,reject) => signal.addEventListener('abort', () => reject(Error('aborted')), {once:true}));
      }});
      const moving = ctl.runTranslationForReader(primary.tab, {forceRetranslate:true});
      await waitFor(() => signal && panel().previewing, 'translation did not start before moving');
      await movePrimary(otherWindow, mainWindow);
      assert(!signal.aborted && panel().previewing && ctl.activeJobs.has(stableID), 'move cancelled active job');
      otherReader.close();
      await waitFor(() => otherWindow.closed && !ctl.readers.has(otherKey), 'old window resources retained');
      assert(!signal.aborted && !mainWindow.closed && panel().previewing, 'old window cleanup cancelled moved session');
      panel().cancelBtn.click();
      assert(signal.aborted, 'migrated cancel button inactive');
      await moving;
      assert(signal.aborted && !ctl.activeJobs.has(stableID) && !panel().previewing &&
        panel().contentEl.textContent.includes('main') && (await IOUtils.readUTF8(primary.attachment.filePath)) === beforePrimary,
        'cancellation after move did not restore the saved translation');
      await pass('active translation survives relocation and source window closure, then cancels without writing');
    } else {
      otherReader.close();
      await waitFor(() => otherWindow.closed && !ctl.readers.has(otherKey), 'legacy window resources retained');
    }
    for (const {tab} of siblings) tabs.close(tab.tabID);
    await waitFor(() => !ctl.readers.has(stableID) && !ctl.splitManager.sessions.has(stableID) &&
      !ctl.toolbarMenuCleanups.has(stableID) && !ctl.mouseUpCleanups.has(stableID), 'moved reader state retained');
    await pass('final close releases the original reader session and its listeners');
    const unbound = await Zotero.Attachments.importFromFile({
      file:PathUtils.join(dir,'fixture.pdf'), libraryID:Zotero.Libraries.userLibraryID, contentType:'application/pdf',
    });
    const unboundPath = await unbound.getFilePathAsync();
    const draft = unboundPath.replace(/\.pdf$/i, '.zh.md');
    assert(draft !== unboundPath && !(await IOUtils.exists(draft)), 'draft path conflict');
    await IOUtils.writeUTF8(draft, '<!-- zt:b0 -->\nCandidate text');
    const draftReader = await Zotero.Reader.open(unbound.id);
    await delay(800);
    await ctl.openOrTranslateForReader(draftReader, false);
    const draftView = ctl.splitManager.sessions.get(draftReader.tabID).view;
    const draftBadge = draftView.shadow.querySelector('.zmt-meta-badge');
    assert(draftView.openFileBtn.disabled && draftBadge.textContent.includes('候选稿（只读）') &&
      draftBadge.title.includes(PathUtils.filename(draft)) && !draftBadge.title.includes(zmtRun.data) &&
      draftView.contentEl.textContent.includes('Candidate text') && !ctl.docsByTab.has(draftReader.tabID),
      'read-only sidecar');
    tabs.close(draftReader.tabID);
    await pass('standalone candidate stays read-only without an official attachment');
    // Work exclusively in the temporary profile. Verify the real preferences
    // entry point, lazy script loading and persistence across pane re-creation.
    const prefsWindow = () => Services.wm.getMostRecentWindow('zotero:pref');
    const followPref = 'extensions.zotero.zmt.autoFollowSelection';
    const initialFollow = Zotero.Prefs.get(followPref, true);
    assert(typeof initialFollow === 'boolean' && addon.prefPaneID && !prefsWindow(), 'unexpected preferences state');
    const choices = [
      ['parserProvider', 'pdfjs', 'mineru'], ['mineruModelVersion', 'vlm', 'pipeline'],
      ['mineruDownloadMode', 'ask', 'auto'], ['llmProvider', 'openai', 'gemini'],
      ['reasoningEffort', 'minimal', 'low'], ['translationMode', 'auto', 'small'], ['copyMode', 'plain', 'markdown'],
    ];
    // A DOM click alone doesn't test whether the host actually paints a popup.
    function mouseClick(element) {
      const owner = element.ownerDocument.defaultView;
      const box = element.getBoundingClientRect();
      assert(box.width > 0 && box.height > 0, 'menu target has no layout');
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      for (const type of ['mousemove', 'mousedown', 'mouseup']) {
        if (typeof owner.synthesizeMouseEvent === 'function') {
          owner.synthesizeMouseEvent(type, x, y, {button:0, clickCount:1, inputSource:owner.MouseEvent.MOZ_SOURCE_MOUSE},
            {isDOMEventSynthesized:true});
        } else {
          owner.windowUtils.sendMouseEvent(type, x, y, 0, 1, 0);
        }
      }
    }
    for (const next of [!initialFollow, initialFollow]) {
      addon.openPreferences();
      await waitFor(() => prefsWindow()?.document.getElementById('zmt-prefs-root')?.dataset.zmtBound === '1',
        'preference pane did not initialize');
      const prefs = prefsWindow();
      assert(prefs !== mainWindow, 'expected a separate preferences window');
      const first = next !== initialFollow;
      for (const [key, original, updated] of choices) {
        const list = prefs.document.querySelector('#zmt-prefs-root [data-zmt-key="' + key + '"]');
        assert(list?.value === (first ? original : updated) && list.label, 'incorrect menu value on open');
        if (!first) continue;
        list.scrollIntoView({block:'center', behavior:'instant'});
        await delay(100);
        mouseClick(list);
        const popup = list.menupopup;
        await waitFor(() => popup?.state === 'open' && popup.getBoundingClientRect().height > 0, 'menu did not open');
        const choice = popup.querySelector('menuitem[value="' + updated + '"]');
        choice.scrollIntoView({block:'nearest', behavior:'instant'});
        await delay(100);
        mouseClick(choice);
        await waitFor(() => popup.state === 'closed' && list.value === updated &&
          Zotero.Prefs.get('extensions.zotero.zmt.' + key, true) === updated, 'menu choice not saved');
      }
      const checkbox = prefs.document.getElementById('zmt-auto-follow');
      assert(checkbox.checked === !next, 'preference not restored on open');
      checkbox.click();
      assert(checkbox.checked === next && Zotero.Prefs.get(followPref, true) === next, 'setting not persisted');
      prefs.close();
      await waitFor(() => prefs.closed && !prefsWindow(), 'test preferences stayed open');
    }
    await pass('preferences window loads, persists and restores the test checkbox across reopen');
    await pass('all seven preferences menus open by mouse, save a new item and restore it on reopen');
    await delay(800);
    report.ok = true;
  } catch(e) {
    // Never record arbitrary exceptions, document content or local paths.
    // The generated bootstrap has one extra line for the per-run constants.
    report.failure = {
      after: report.steps.at(-1) || 'startup',
      lines: [...String(e.stack).matchAll(/bootstrap\.js:(\d+):/g)].map(m => Number(m[1])-1),
    };
  } finally {
    await store();
    if (PathUtils.profileDir === zmtRun.profile) Services.startup.quit(Services.startup.eAttemptQuit);
  }
}
