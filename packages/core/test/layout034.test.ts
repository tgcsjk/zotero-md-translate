import { expect,it } from 'vitest';
import { restructureDocumentBlocks, planTranslation, detectCoverPages, groupPdfJsTextItemsToBlocks, type SourceBlock } from '../src/index.js';
const p = (page:number,src:string,type:SourceBlock['type']='text'):SourceBlock=>({id:src,page,src,type});
const start = [p(0,'引言','heading'),{...p(0,'我们研究量子'),bbox:[50,800,450,900] as [number,number,number,number]}];
function merged(...bs:SourceBlock[]) {
  return restructureDocumentBlocks([...start,...bs],{firstContentPage:0}).blocks;
}
it('requires successive physical pages and preserves initial coordinates',()=>{
  expect(merged(p(2,'霍尔效应。'))).toHaveLength(3);
  expect(merged(p(1,'反常'),p(2,'霍尔效应。'))[1]).toMatchObject({page:0,bbox:start[1].bbox,src:'我们研究量子反常霍尔效应。'});
  expect(merged(p(1,'反常'),p(1,'其他特性'))).toHaveLength(3);
  expect(merged(p(1,'研究方法'))).toHaveLength(3);
  expect(merged(p(1,'<table>data</table>','table'),p(1,'其他内容。'))).toHaveLength(4);
});
it.each(['Introduction','引言','We observe a gap at 20 K.','我们发现能隙在低温下打开。'])('keeps short IOP Letter with %s',body=>{
  const blocks=[p(0,'IOPscience'),p(0,'To cite this article: J. Phys.'),p(0,body),p(1,'2. Results','heading')];
  expect(detectCoverPages(blocks)).toEqual([]);
  expect(planTranslation(blocks,{filterNonContent:true,filterCoverPage:true}).visible.some(b=>b.src.includes(body))).toBe(true);
});
it('resumes column order after an intervening full-width heading',()=>{
  const line=(str:string,x:number,y:number,width=241)=>({str,transform:[10,0,0,10,x,y],width,height:10});
  const pair=(n:number,y:number)=>[line('L'+n,50,y),line('R'+n,309,y)];
  const blocks=groupPdfJsTextItemsToBlocks([{pageIndex:3,pageHeight:800,pageWidth:600,items:[
    line('Abstract',40,710,520),...pair(1,600),...pair(2,585),line('Section',100,530,400),...pair(3,490),...pair(4,475),line('Footer',100,60,400),
  ]}]);
  expect(blocks.map(b=>b.src).join(' ')).toBe('Abstract L1 L2 R1 R2 Section L3 L4 R3 R4 Footer');
  expect(blocks.every(b=>b.page===3)).toBe(true);
});

it('keeps Agent package and internal planning aligned on metadata, text and physical pages', async ()=>{
  const {buildAgentSourcePackage} = await import('../src/index.js');
  const blocks=[p(0,'IOPscience'),p(0,'To cite this article: J. Phys.'),p(0,'Introduction','heading'),
    p(0,'PACS: 74.20.-z We observe a gap at 20 K.'),p(1,'2. Results','heading'),p(1,'我们发现能隙在低温下打开。')];
  const plan=planTranslation(blocks,{filterNonContent:true,filterCoverPage:true});
  const pkg=buildAgentSourcePackage(blocks);
  expect(pkg.meta.blocks.map(b=>[b.id,b.page])).toEqual(plan.visible.map(b=>[b.id,b.page]));
  const text=pkg.meta.blocks.map(b=>b.src).join(' ');
  expect(text).toContain('We observe a gap at 20 K.');
  expect(text).toContain('我们发现能隙在低温下打开。');
});
