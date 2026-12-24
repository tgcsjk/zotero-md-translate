import { describe, expect, it, vi } from 'vitest';
import { OpenAITranslator, TranslationTimeoutError, resolveReasoningPayload, type HttpResponseLike, type HttpFetch, type SourceBlock } from '../src/index.js';

const input: SourceBlock[] = [{ id: 'b', page: 0, type: 'text', src: 'Original paper.' }];
const cfg = {baseUrl: 'https://test.invalid', apiKey: 'TEST-PRIVATE', model: 'mock', sleepImpl: async () => {}};
const answer = '{"b":"译文 $x$"}';
function response(content = answer, status = 200, type = 'application/json', retry = ''): HttpResponseLike {
  return {
    ok: status === 200, status, statusText: '', headers: {get: name => name.toLowerCase() === 'retry-after' ? retry : type},
    text: async () => content, json: async () => ({ choices: [{message: { content }}] }), arrayBuffer: async () => new ArrayBuffer(0),
  };
}
const chunk = (content: string) => 'data: ' + JSON.stringify({ choices: [{delta: { content }}] });
const stream = (data: string, bytes?: Uint8Array[], stall = false) => {
  const res = response(data, 200, 'text/event-stream');
  if (bytes) res.body = {getReader: () => ({
    read: async () => bytes.length ? {done:false, value:bytes.shift()} : stall ? new Promise<never>(() => {}) : {done:true},
    cancel: async () => {},
  })};
  return res;
};
const run = (fetchImpl: HttpFetch) => new OpenAITranslator({...cfg, fetchImpl, timeoutMs: 70}).translateBlocks(input);
describe('B5 request lifetime', () => {
  it.each(['\n','\r\n'])('agrees for buffered, bytewise and every split of %j', async newline => {
    const data = [': keep', chunk(answer.slice(0, 8)),chunk(answer.slice(8)), 'data: [DONE]', ''].join(newline.repeat(2));
    const bytes = new TextEncoder().encode(data);
    const ref = await run(async () => stream(data));
    expect(ref[0].translated).toBe('译文 $x$');
    for (let i=0; i<=bytes.length; i++) {
      const result = await run(async () => stream(data,[bytes.slice(0,i),bytes.slice(i)]));
      expect(result).toEqual(ref);
    }
    expect(await run(async () => stream(data,Array.from(bytes,b => Uint8Array.of(b)),true))).toEqual(ref);
  });
  it.each(['{"error":{"message":"TEST-PRIVATE"}}','{"choices":[{"finish_reason":"error"}]}'])('fails on in-band error %s even after complete output', async error => {
    const data = chunk(answer)+'\n\ndata: '+error+'\n\n';
    for (const bytes of [undefined,[new TextEncoder().encode(data)]]) {
      await expect(run(async () => stream(data,bytes))).rejects.toThrow(/模型.*错误/);
    }
  });
  it.each(['headers','json','text'])('bounds uncooperative %s and retries only once', async mode => {
    const stall = () => new Promise<never>(() => {});
    const fn = vi.fn(async () => mode === 'headers' ? stall() : mode === 'text' ? {...stream(''),text:stall} : {...response(),json:stall});
    await expect(run(fn)).rejects.toBeInstanceOf(TranslationTimeoutError);
    expect(fn).toHaveBeenCalledTimes(2);
  }, 1500);
  it('cancels a hanging body, releases timers and ignores late data',async () => {
    let resolve!: (value:unknown)=>void;
    const controller = new AbortController();
    const fn = vi.fn(async () => ({...response(), json: () => new Promise(r => {resolve=r;})}));
    const p = new OpenAITranslator({...cfg,fetchImpl:fn}).translateBlocks(input,{signal:controller.signal});
    await new Promise(r=>setTimeout(r,10));
    controller.abort();
    resolve(await response().json());
    await expect(p).rejects.toThrow('aborted');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
describe('B6 completion accounting', () => {
  it('keeps identities and missing IDs distinct even if output equals source',async () => {
    const blocks = ['a','b','c','d','e'].map(id => ({...input[0],id,src:id+' paragraph.', type:id==='d'?'code' as const:'text' as const}));
    const events:any[]=[];
    const translator=new OpenAITranslator({...cfg,fetchImpl:async()=>response('{"a":"甲","b":"乙","c":"c paragraph."}')});
    const out=await translator.translateBlocks(blocks,{onProgress:e=>events.push(e)});
    expect(out[4].translated).toBe('e paragraph.');
    expect(events.at(-1).summary).toEqual({translated:3,preserved:1,missingIds:['e']});
    expect(events.at(-1).current).toBe(3);
  });
  it.each(['示例 {"b":"示例"} 实际 {"b":"半','{"b":"甲","b":"乙"}','{"b":"甲","b":"半'])('does not accept ambiguous replies %s',async text=>{
    const translator=new OpenAITranslator({...cfg,fetchImpl:async()=>response(text)});
    await expect(translator.retranslateBlocks(input)).rejects.toThrow();
  });
  it('recovers only a single prefaced truncated mapping',async()=>{
    const seen:string[][]=[];
    const translator=new OpenAITranslator({...cfg,fetchImpl:async(_,init)=>{
      seen.push(Object.keys(JSON.parse(JSON.parse(String(init?.body)).messages[1].content.split('\n').at(-1))));
      return response(seen.length===1?'结果如下\n{"b":"甲","c":"截':'{"c":"乙"}');
    }});
    await translator.translateBlocks([...input,{...input[0],id:'c'}]);
    expect(seen).toEqual([['b','c'],['c']]);
  });
  it.each(['4','bad','999999','date'])('bounds Retry-After %s', async value=>{
    const waits:number[]=[];
    const fn=vi.fn(async()=>response('',429,'text/plain',value==='date'?new Date(Date.now()+6000).toUTCString():value));
    const translator=new OpenAITranslator({...cfg,fetchImpl:fn,sleepImpl:async ms=>{waits.push(ms);}});
    await expect(translator.translateBlocks(input)).rejects.toThrow(/429/);
    if(value==='999999') expect(waits).toEqual([]);
    else if(value==='date') expect(waits[0]).toBeGreaterThan(4000);
    else expect(waits).toEqual(value==='4'?[4000,4000]:[1000,2000]);
    expect(fn.mock.calls.length).toBeLessThanOrEqual(3);
  });
});
describe('B7 provider control',()=>{
  it.each(['deepseek-flash','deepseek-v4-pro'])('sends effort for %s without disabling thinking',model=>{
    for (const effort of ['auto','minimal','medium','high'] as const) {
      const out=resolveReasoningPayload({provider:'deepseek',baseUrl:'https://api.deepseek.com',model,effort});
      expect(out.extraBody).toEqual(effort==='auto'?{}:{reasoning_effort: effort==='minimal'?'low':'high'});
      expect(out.omitTemperature).toBe(true);
    }
  });
  it('avoids ignored or rejected Claude fields',()=>{
    for (const effort of ['auto','minimal','high'] as const) {
      const out=resolveReasoningPayload({provider:'anthropic',baseUrl:'https://api.anthropic.com/v1',model:'claude-opus-4-7',effort});
      expect(out.extraBody).toEqual({});
      expect(out.omitTemperature).toBe(true);
    }
  });
  it('does not probe unrelated errors even with field names', async()=>{
    const fn=vi.fn(async()=>response('invalid model, configuration includes stream and response_format',400));
    await expect(run(fn)).rejects.toThrow(/400/);
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it('reports just the initial and the specifically rejected setting without leaking content',async()=>{
    const events:string[]=[];
    const sent:any[]=[];
    const t=new OpenAITranslator({...cfg,fetchImpl:async(_,init)=>{
      sent.push(JSON.parse(String(init?.body)));
      return sent.length===1?response('unsupported parameter: response_format',422):response();
    }});
    await t.translateBlocks(input,{onProgress:e=>events.push(e.message)});
    expect(sent[1].response_format).toBeUndefined();
    expect(sent[1].stream).toBe(true);
    expect(events.filter(s=>s.includes('已发送'))).toHaveLength(2);
    expect(events.join('')).not.toMatch(/TEST-PRIVATE|Original paper/);
  });
});

it('stops during backoff even if the adapter ignores cancellation',async()=>{
  const c = new AbortController();
  const sleepImpl = vi.fn(()=>{c.abort(); return new Promise<void>(()=>{});});
  const fetchImpl = vi.fn(async()=>response('busy',503,'text/plain','2'));
  await expect(new OpenAITranslator({...cfg,sleepImpl,fetchImpl}).translateBlocks(input,{signal:c.signal})).rejects.toThrow('aborted');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(sleepImpl).toHaveBeenCalledTimes(1);
},1500);
it('stops at DONE and releases the reader without waiting for a stalled cancel',async()=>{
  const cancel=vi.fn(()=>new Promise<void>(()=>{}));
  const releaseLock=vi.fn();
  const read=vi.fn(async()=>({done:false,value:new TextEncoder().encode(chunk(answer)+'\n\ndata: [DONE]\n\n')}));
  const result=await run(async()=>({...stream(''),body:{getReader:()=>({read,cancel,releaseLock})}}));
  expect(result[0].translated).toBe('译文 $x$');
  expect(read).toHaveBeenCalledTimes(1);
  expect(releaseLock).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
});
it('ignores an unknown ID, counts a successfully repaired paragraph once',async()=>{
  let calls=0;
  let summary;
  const t=new OpenAITranslator({...cfg,fetchImpl:async()=>response(++calls===1?'{"extra":"错"}':answer)});
  const out=await t.translateBlocks(input,{onProgress:ev=>{if(ev.summary)summary=ev.summary;}});
  expect(summary).toEqual({translated:1,preserved:0,missingIds:[]});
  expect(out[0].translated).toBe('译文 $x$');
  expect(calls).toBe(2);
});
it('does not recover the first value of a duplicated key even if the next value has commas',async()=>{
  const t=new OpenAITranslator({...cfg,fetchImpl:async()=>response('{"b":"wrong","b":"truncated, text')});
  await expect(t.retranslateBlocks(input)).rejects.toThrow();
});
it.each([400,422,401,403])('never logs echoed document content or probes unrelated refusals (%i)',async status=>{
  const fn=vi.fn(async()=>response('invalid model abc for stream mode [TEST-PRIVATE] Original paper.',status));
  const error=await run(fn).catch((e:Error)=>e);
  expect(String(error)).not.toMatch(/Original paper|TEST-PRIVATE/);
  expect(String(error)).toContain(String(status));
  expect(fn).toHaveBeenCalledTimes(1);
});
it('drops only the rejected parameter when a provider accepts the other one',async()=>{
  const bodies:any[]=[];
  const t=new OpenAITranslator({...cfg,model:'qwen3-32b',reasoningEffort:'medium',fetchImpl:async(_,init)=>{
    bodies.push(JSON.parse(String(init?.body)));
    return bodies.length===1?response('unknown parameter thinking_budget',422):response();
  }});
  await t.translateBlocks(input);
  expect(bodies[0].thinking_budget).toBeDefined();
  expect(bodies[1].thinking_budget).toBeUndefined();
  expect(bodies[1].enable_thinking).toBe(true);
});
it.each([['anthropic','claude-opus-4-7'],['deepseek','deepseek-flash'],['custom','unknown-llm']])('checks real request bodies for %s',async (provider,model)=>{
  for (const reasoningEffort of ['auto','low','high'] as const){
    let body:any;
    const t=new OpenAITranslator({...cfg,provider:provider as 'custom'|'anthropic'|'deepseek',model,reasoningEffort,
      fetchImpl:async(_,init)=>{body=JSON.parse(String(init?.body)); return response();}});
    await t.translateBlocks(input);
    expect(body.model).toBe(model);
    expect(body.reasoning_effort).toBe(provider==='deepseek'&&reasoningEffort!=='auto'?reasoningEffort:undefined);
    expect(body.temperature).toBe(provider==='custom'?0.2:undefined);
  }
});
