import { it, expect, vi, afterEach } from 'vitest';
import { parseZmtMarkdown, serializeZmtMarkdown, type TranslatedBlock } from '@zmt/core';
import { renderMarkdownToHtml, MarkdownPanelView } from '../src/markdownPanelView';
import { PdfLocator } from '../src/pdfLocator';
import { extractBlocksFromReader } from '../src/pdfjsExtractor';
import { ReaderController } from '../src/readerController';
import { matchSource, needsSourceLookup } from '../src/sourceLookup';

const block: TranslatedBlock = {id:'b',page:1,src:'',translated:'译文',type:'text',bbox:[0,0,100,100]};
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});

it.each([3599,3600,4701])('checks stored length even at a sentence boundary (%i)', length=>{
  const src='a'.repeat(3599)+'.'+'z'.repeat(Math.max(0,length-3600));
  const original={...block,src:src.slice(0,length)};
  const stored=parseZmtMarkdown(serializeZmtMarkdown({},[original])).blocks[0];
  expect(needsSourceLookup(original)).toBe(false);
  expect(needsSourceLookup(stored)).toBe(length>3600);
  expect(matchSource(stored,[original],true)).toBe(original.src);
});
it('refuses stale IDs and ambiguous spatial matches',()=>{
  const prefix={...block,src:'b'.repeat(1599)+'.'};
  expect(needsSourceLookup(prefix, true)).toBe(true);
  const source={...prefix,src:prefix.src+'more'};
  expect(matchSource(prefix,[{...source,page:2}],true)).toBeUndefined();
  expect(matchSource(prefix,[{...source,src:'other'}],true)).toBeUndefined();
  expect(matchSource(prefix,[{...source,bbox:[500,500,900,900]}],true)).toBeUndefined();
  expect(matchSource(block,[source,{...source,id:'x'}],true)).toBeUndefined();
  expect(matchSource({...block,bbox:undefined},[source],true)).toBeUndefined();
  expect(matchSource(prefix,[source],false)).toBe(source.src);
});
it('separates polishing from translation and commits the selection once after confirmation', async()=>{
  const ctl:any=new ReaderController('test','',()=>{});
  const reader={itemID:9,tabID:'tab'};
  const confirm=vi.fn(()=>true);
  vi.stubGlobal('Zotero',{Reader:{getByTabID:()=>reader},Items:{getAsync:async()=>({id:9, getFilePathAsync:async()=>'',attachmentFilename:'test.pdf',getDisplayTitle:()=> 'test'})},
    Prefs:{get:(name:string)=>name.endsWith('llmApiKey')?'TEST':undefined}, getMainWindow:()=>({confirm}),logError:vi.fn()});
  const blocks=[{...block,src:'a'.repeat(4701)},{...block,id:'c',translated:'仅有译文'}];
  ctl.docsByTab.set('tab',{doc:{blocks,meta:{}},filePath:'file'});
  ctl.resolveFullSourceForBlocks=async()=>({resolvedSrcById:new Map([['b',blocks[0].src]]),fallbackPolishIds:new Set(['c']),incompleteIds:new Set()});
  const calls:any[]=[];
  ctl.createTranslator=()=>({retranslateBlocks:async (input:any[],opt:any)=>{
    calls.push([opt.polishMode,input[0].src]);return {[input[0].id]:'修订'};}});
  ctl.persistEdits=vi.fn();
  const notice = vi.spyOn(ctl.splitManager,'showNotice');
  const ok = await ctl.retranslateSelectedBlocks('tab',['b','c']);
  expect(ok,JSON.stringify(notice.mock.calls)).toBe(true);
  expect(calls).toEqual([[false,blocks[0].src],[true,'仅有译文']]);
  expect(ctl.persistEdits).toHaveBeenCalledTimes(1);
  expect(ctl.persistEdits.mock.calls[0][3]).toHaveLength(2);
  confirm.mockReturnValue(false);
  expect(await ctl.retranslateSelectedBlocks('tab',['b','c'])).toBe(false);
  expect(calls).toHaveLength(2);
});

it.each([[0,10,20],[90,60,10],[180,70,60],[270,20,70]])('rotates a known box exactly once (%i)',(rotation,left,top)=>{
  const vp:any={width:100,height:100,rotation,viewBox:[0,0,100,100]};
  const compute=()=> (new PdfLocator() as any).computePercentAndPixelBox([100,200,300,400],{viewport:vp,div:{clientWidth:100,clientHeight:100}});
  expect(compute()).toMatchObject({pctLeft:left,pctTop:top});
  vp.convertToViewportRectangle=vi.fn(()=>[left,top,left+20,top+20]);
  expect(compute()).toMatchObject({pctLeft:left,pctTop:top});
  expect(vp.convertToViewportRectangle).toHaveBeenCalledTimes(1);
});

it('retains physical page indices and identifies empty PDF.js pages',async()=>{
  const pdf={numPages:3,getPage:async (n:number)=>({
    view:[0,0,600,800],getTextContent:async()=>({items:n===2?[]:[{str:'Page text',transform:[12,0,0,12,45,650],width:200}]}),
  })};
  const log:string[]=[];
  const result=await extractBlocksFromReader({_internalReader:{_primaryView:{_pdfDocument:pdf}}} as any,{onProgress:event=>log.push(event.message)});
  expect(result.map(b=>b.page)).toEqual([0,2]);
  expect(log.join('')).toMatch(/第 2 页.*未提取/);
});

it('denies passive remote images, allows local figures, DOI and anchors, blocks unknown schemes',()=>{
  const html=renderMarkdownToHtml('![fig](https://example.test/fig.png) ![other](//example.test/x) ![local](./figure.png) [doi](https://doi.org/10.1/x) [here](#sec) [unknown](other-test:demo) <script>no</script>');
  expect(html.match(/class="zmt-load-image"/g)).toHaveLength(2);
  expect(html).not.toMatch(/<img[^>]+src="(?:https?:)?\/\//);
  expect(html).toContain('src="./figure.png"');
  expect(html).toContain('href="https://doi.org/10.1/x"');
  expect(html).toContain('href="#sec"');
  expect(html).not.toMatch(/<script>|href="other-test:/);
});
it('rebinds once to a replaced iframe, clears focus and jobs on tab close',()=>{
  const ctl:any=new ReaderController('test','',()=>{});
  const doc=()=>({addEventListener:vi.fn(),removeEventListener:vi.fn()});
  const a=doc(),b=doc();
  const reader={tabID:'tab',itemID:2,_iframeWindow:{document:a}};
  ctl.attachSelectionListener(reader);
  ctl.attachSelectionListener(reader);
  expect(a.addEventListener).toHaveBeenCalledTimes(1);
  reader._iframeWindow.document=b;
  ctl.attachSelectionListener(reader);
  expect(a.removeEventListener).toHaveBeenCalledTimes(1);
  expect(b.addEventListener).toHaveBeenCalledTimes(1);
  const cancel=vi.fn(),focus=vi.fn();
  ctl.agentWatchers.set('tab',focus);
  ctl.activeJobs.set('tab',{abort:cancel});
  ctl.docsByTab.set('tab',{});
  ctl.closePanel('tab');
  expect(focus).toHaveBeenCalledTimes(1);
  expect(cancel).not.toHaveBeenCalled();
  ctl.disposeReader('tab');
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(b.removeEventListener).toHaveBeenCalledTimes(1);
  expect(ctl.docsByTab.size).toBe(0);
});
it('never nests a TOC link during incremental rerender',()=>{
  const view:any=Object.create(MarkdownPanelView.prototype);
  const li={querySelector:()=>({}), childNodes:[{nodeType:3}]};
  view.el=vi.fn(()=>{throw Error('duplicate link');});
  view.wrapTocLiWithJumpLink(li,'b','text');
  expect(view.el).not.toHaveBeenCalled();
});

it('separates detached windows without modifying the host reader or sharing tab state',()=>{
  const ctl:any=new ReaderController('test','',()=>{});
  const makeReader=()=>({itemID:91,navigate:vi.fn()});
  const a=makeReader(),b=makeReader();
  const first=ctl.readerContext(a);
  const second=ctl.readerContext(b);
  expect(first.tabID).not.toBe(second.tabID);
  expect(ctl.readerContext(a)).toBe(first);
  ctl.trackReader(first);
  ctl.trackReader(second);
  first.navigate({pageIndex:1});
  expect(a.navigate).toHaveBeenCalledTimes(1);
  expect(b.navigate).not.toHaveBeenCalled();
  expect(a).not.toHaveProperty('tabID');
  ctl.disposeReader(first.tabID);
  expect(ctl.findReader(first.tabID)).toBeUndefined();
  expect(ctl.findReader(second.tabID)).toBe(second);
});

it('forwards window signals to sandbox fetch when the sandbox lacks AbortSignal', async () => {
  const { zoteroFetch } = await import('../src/zoteroFetch');
  const controller = new AbortController();
  const win = { AbortSignal };
  const request = vi.fn();
  const fetch = vi.fn((_url, init) => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once:true });
  }));
  vi.stubGlobal('Zotero', { getMainWindow: () => win, HTTP: { request } });
  vi.stubGlobal('AbortSignal', undefined);
  vi.stubGlobal('fetch', fetch);
  const result = zoteroFetch('https://test.invalid/chat/completions', {
    method:'POST', signal:controller.signal, stream:true,
  });
  controller.abort();
  await expect(result).rejects.toThrow('aborted');
  expect(fetch.mock.calls[0][1].signal).toBe(controller.signal);
  expect(request).not.toHaveBeenCalled();
});

it('passes cancellation to Zotero HTTP without falling through to a second backend', async () => {
  const { zoteroFetch } = await import('../src/zoteroFetch');
  const cancel = vi.fn();
  const request = vi.fn((_method, _url, options) => {
    options.cancellerReceiver(cancel);
    return new Promise(() => {});
  });
  const fetch = vi.fn();
  vi.stubGlobal('Zotero', { HTTP: { request } });
  vi.stubGlobal('fetch', fetch);
  const controller = new AbortController();
  const result = zoteroFetch('https://test.invalid/chat/completions', {
    method:'POST', signal:controller.signal, stream:false,
  });
  controller.abort();
  await expect(result).rejects.toThrow('aborted');
  expect(request).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects a late panel load after closing a tab or beginning the next load', () => {
  const ctl:any=new ReaderController('test','',()=>{});
  const reader={tabID:'tab', itemID:7};
  const first=ctl.beginLoad(reader);
  const next=ctl.beginLoad(reader);
  expect(first()).toBe(false);
  expect(next()).toBe(true);
  ctl.disposeReader('tab');
  expect(next()).toBe(false);
});

it('does not invoke translation or commit if a clipped source cannot be resolved', async () => {
  const ctl:any=new ReaderController('test','',()=>{});
  const reader={tabID:'tab', itemID:7};
  const pdf={id:7, getFilePathAsync:async()=>'',attachmentFilename:'test.pdf',getDisplayTitle:()=> 'test'};
  vi.stubGlobal('Zotero',{Reader:{getByTabID:()=>reader},Items:{getAsync:async()=>pdf},
    Prefs:{get:(name:string)=>name.endsWith('llmApiKey')?'TEST':undefined},getMainWindow:()=>({}),logError:vi.fn()});
  const blocks=[{...block,src:'a'.repeat(4701)}];
  const doc=parseZmtMarkdown(serializeZmtMarkdown({},blocks));
  ctl.docsByTab.set('tab',{doc,filePath:'file'});
  ctl.createTranslator=vi.fn();
  ctl.persistEdits=vi.fn();
  const notice=vi.spyOn(ctl.splitManager,'showNotice');
  const resolve=ctl.resolveFullSourceForBlocks.bind(ctl);
  ctl.resolveFullSourceForBlocks=(item:any,_reader:any,...rest:any[])=>resolve(item,undefined,...rest);
  expect(await ctl.retranslateSelectedBlocks('tab',['b'])).toBe(false);
  expect(ctl.createTranslator).not.toHaveBeenCalled();
  expect(ctl.persistEdits).not.toHaveBeenCalled();
  expect(notice.mock.calls[0][1]).toMatch(/截断/);
});
