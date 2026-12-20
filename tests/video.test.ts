import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clientOwnsVideo, hideRouterVideo, supportsRouterVideo, videoSession } from '../reference/bridge/video.ts'

const key='1'.repeat(48)
const input=[{type:'message',role:'user',content:[{type:'input_text',text:'check interval 2'}]},
  {type:'function_call_output',call_id:'attach',output:[{type:'input_text',text:'ROUTER_VIDEO_V1:'+key}]}]
const answer={type:'message',role:'assistant',content:[{type:'output_text',text:'red'}]}
const real={type:'function_call',name:'inspect',call_id:'real',arguments:'{}'}
const reasoning={type:'reasoning',encrypted_content:'opaque'}
async function* stream(items:any[]) {
  for(const [output_index,item] of items.entries())
    yield Buffer.from('data: '+JSON.stringify({type:'response.output_item.done',item,output_index})+'\n\n')
  yield Buffer.from('data: '+JSON.stringify({type:'response.completed',response:{
    output:items,usage:{input_tokens:3,output_tokens:1,total_tokens:4}}})+'\n\n')
}
for(const mixed of [true,false])test('native replay, thread isolation, mixed='+mixed,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'video-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  writeFileSync(join(dir,key+'.json'),JSON.stringify({workspace:dir,expires:Date.now()/1000+600}))
  const signal=new AbortController().signal
  const read=async()=>({frames:[{timestamp_seconds:1,image_url:'data:image/jpeg;base64,AAAA'}]})
  const logs:string[]=[]
  const open=(a:any[],thread='one')=>videoSession(a,thread,s=>logs.push(s),signal,dir,read)
  assert.equal(open([{type:'message',role:'user',content:input[1].output}]),undefined)
  const v=open(input)!
  const body=await v.prepare({input,tools:[{type:'function',name:'inspect'}]})
  assert.equal(body.tools.length,2)
  assert.equal(body.input[0],input[0])
  assert.equal(open(input,'other'),undefined)
  const call={type:'video_read_call',execution:'client',call_id:'a',video_id:body.input[2].content[0].video_id,compression:0.1}
  const items=[reasoning,call,...(mixed?[real]:[])]
  const out=[]
  for await (const b of v.bridge(stream(items),body,async data=>{
    assert.equal(mixed,false)
    const request=JSON.parse(data.toString())
    assert.deepEqual(request.input.slice(3,5),[reasoning,call])
    assert.equal(request.input[5].call_id,'a')
    return stream([answer])
  }))out.push(JSON.parse(b.toString().slice(5)))
  assert.equal(v.retry()?.length,2)
  assert.deepEqual(out[0].item,mixed?real:answer)
  assert.equal(out[0].output_index,0)
  assert.deepEqual(out.at(-1).response.usage,{input_tokens:3,output_tokens:1,total_tokens:4})
  assert.ok(logs.some(x=>x.includes('all_tokens='+(mixed?4:8)+' context_tokens=4')))
  assert.ok(!JSON.stringify(out).includes('video_read_call'))
  const follow=[...input,...(mixed?[real,{type:'function_call_output',call_id:'real',output:'ok'}]:[answer])]
  const replay=await open(follow)!.prepare({input:follow})
  assert.deepEqual(replay.input.slice(3,3+items.length),items)
  assert.equal(replay.input[3+items.length].type,'video_read_call_output')
  assert.equal(replay.input.filter(x=>x.call_id==='real'&&x.type==='function_call').length,mixed?1:0)
  const branch=await open([...input,{...answer,content:[{text:'different'}]}])!.prepare({})
  assert.equal(branch.input.some(x=>x.type==='video_read_call'),false)
})


test('future client owns video protocol in Responses and Responses Lite',()=>{
  const tools=[{type:'video_read',execution:'client'}]
  assert.ok(clientOwnsVideo({tools,input}))
  assert.ok(clientOwnsVideo({input:[{type:'additional_tools',tools},...input]}))
  assert.ok(clientOwnsVideo({input:[{role:'user',content:[{type:'input_video_reference',execution:'server'}]}]}))
  for(const type of ['video_metadata_call','video_read_call','video_metadata_call_output','video_read_call_output'])
    assert.ok(clientOwnsVideo({input:[{type}]}))
  assert.equal(clientOwnsVideo({input,tools:[{type:'function',name:'video_read'}]}),false)
})

test('mixed calls do not consume intervening local outputs when Codex rebuilds history',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'video-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  writeFileSync(join(dir,key+'.json'),JSON.stringify({workspace:dir,expires:Date.now()/1000+600}))
  const open=(a:any[])=>videoSession(a,'main',()=>{},new AbortController().signal,dir,async()=>({has_audio:false}))!
  const v=open(input)
  const body=await v.prepare({input})
  const call={type:'video_metadata_call',execution:'client',call_id:'read',video_id:body.input[2].content[0].video_id}
  const second={...real,call_id:'second'}
  const items=[real,call,second]
  const indices=[]
  for await(const chunk of v.bridge(stream(items),body,async()=>{throw Error('unexpected continuation')})){
    const event=JSON.parse(chunk.toString().slice(5))
    if(event.item) indices.push(event.output_index)
  }
  assert.deepEqual(indices,[0,1])
  const result={type:'function_call_output',call_id:'real',output:'first result'}
  const last={...result,call_id:'second',output:'second result'}
  const rebuilt=await open([...input,real,result,second,last]).prepare({})
  assert.deepEqual(rebuilt.input.slice(3,6),items)
  assert.deepEqual(rebuilt.input.slice(-2),[result,last])
  const partial=await open([...input,real,result]).prepare({})
  assert.deepEqual(partial.input.slice(3),[real,result])
  assert.equal(partial.input.some(x=>x.type==='video_metadata_call'),false)
})


test('default deny and exact target',()=>{
  const t={url:'https://example.invalid/v1',provider:'demo',model:'test'}
  assert.ok(!supportsRouterVideo(t,[]))
  assert.ok(supportsRouterVideo(t,[t]))
  for(const key of Object.keys(t)) assert.ok(!supportsRouterVideo({...t,[key]:'other'},[t]))
})

test('hide only router video declarations including deferred discovery without changing fork history', () => {
  const video={type:'function',name:'mcp__router_video__attach_video'}
  const keep={type:'namespace',name:'other',tools:[{type:'function',name:'attach_video'}]}
  const text='<tools>\nAdded deferred tool namespaces:\n- mcp__router_video: video\nRemoved deferred tool namespaces:\n- other\n</tools>'
  const part={type:'input_text',text}
  const user={type:'message',role:'user',content:[part]}
  const dev={...user,role:'developer'}
  const search={type:'tool_search_output',call_id:'search',tools:[video]}
  const extra={type:'additional_tools',tools:[video]}
  const body={model:'other',tools:[video,keep,
    {type:'function',name:'mcp__router_video__attach_project_video'},
    {type:'function',namespace:'mcp__router_video',name:'attach_project_video'}],input:[dev,user,search,extra,...input]}
  const original=structuredClone(body)
  assert.deepEqual(hideRouterVideo(body),{model:'other',tools:[keep],input:[
    {...dev,content:[{...part,text:'<tools>\nRemoved deferred tool namespaces:\n- other\n</tools>'}]},
    user,{...search,tools:[]},...input]})
  assert.deepEqual(body,original)
  const clean={model:'other',tools:[keep],input}
  assert.equal(hideRouterVideo(clean),clean)
})

test('legacy leases never reach decode or block text and reattachment',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'video-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const expires=Date.now()/1000+600
  const fresh='2'.repeat(48)
  const logs:string[]=[]
  const open=(items:any[])=>videoSession(items,'main',s=>logs.push(s),new AbortController().signal,dir)
  writeFileSync(join(dir,key+'.json'),JSON.stringify({expires}))
  writeFileSync(join(dir,key+'.history'),'broken')
  assert.equal(open([...input,answer]),undefined)
  assert.ok(logs.some(s=>s.includes('missing_workspace')))
  writeFileSync(join(dir,key+'.json'),'{')
  assert.equal(open(input),undefined)
  writeFileSync(join(dir,fresh+'.json'),JSON.stringify({expires,workspace:dir}))
  writeFileSync(join(dir,fresh+'.history'),'broken')
  const attach={type:'custom_tool_call_output',call_id:'new',output:'ROUTER_VIDEO_V1:'+fresh}
  const items=[...input,answer,attach]
  const body=await open(items)!.prepare({input:items})
  assert.deepEqual(body.input.slice(0,items.length),items)
  assert.equal(body.input.length,items.length+1)
  assert.equal(body.input.at(-1)?.content[0].type,'input_video_reference')
})

test('failed replay drops hidden data only, live invalid calls still fail closed',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'video-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  writeFileSync(join(dir,key+'.json'),JSON.stringify({workspace:dir,expires:Date.now()/1000+600}))
  const ctrl=new AbortController()
  let changed=false
  const open=(items:any[])=>videoSession(items,'main',()=>{},ctrl.signal,dir,
    async()=>changed?'could not decode':{width:128})!
  const v=open(input)
  const body=await v.prepare({input})
  const call={type:'video_metadata_call',execution:'client',call_id:'a',video_id:body.input[2].content[0].video_id}
  for await(const _ of v.bridge(stream([reasoning,call]),body,async()=>stream([answer]))) {}
  changed=true
  const follow=[...input,answer,real]
  const next=open(follow)
  const rebuilt=await next.prepare({input:follow})
  assert.deepEqual(rebuilt.input.slice(3),[answer,real])
  await assert.rejects(async()=>{
    for await(const _ of next.bridge(stream([{...call,video_id:'unknown'}]),rebuilt,async()=>stream([]))) {}
  },/视频授权或历史/)
})

import { forward } from '../reference/bridge/forward.ts'
test('host adapter strips tools on fallback and avoids duplicate video tools',async ()=>{
  const target={url:'https://example.invalid/v1',provider:'demo',model:'test'}
  const body={model:'test',input:[],stream:true,tools:[{type:'function',name:'mcp__router_video__attach_project_video'}]}
  const sent:any[]=[]
  const host={thread:'one',target,allowed:[target],signal:new AbortController().signal,
    log:()=>{},post:async (buf:Buffer)=>{sent.push(JSON.parse(buf.toString()));return stream([])}}
  await forward(body,host)
  await forward(body,{...host,allowed:[]})
  await forward({...body,previous_response_id:'partial'},host)
  await forward({...body,tools:[...body.tools,{type:'video_read'}]},host)
  assert.deepEqual(sent.map(x=>x.tools.length),[1,0,0,1])
  assert.equal(sent[3].tools[0].type,'video_read')
})

import { videoAvailability, videoDenied, videoReady, VideoUnavailable, withoutVideo } from '../reference/bridge/video.ts'

test('only explicit video protocol denials suspend the route',()=>{
  const rejection={error:{message:'Unsupported tool: video_read'}}
  for(const status of [400,403,422]) assert.ok(videoDenied(status,JSON.stringify(rejection)))
  assert.ok(videoDenied(400,{code:'unsupported_input_type',param:'input_video_reference'}))
  assert.ok(videoDenied(403,{message:'当前账号不支持 video_read'}))
  for(const status of [401,408,429,500,502,503]) assert.ok(!videoDenied(status,rejection))
  for(const message of ['bad request','unsupported fps for video_read','video_read.frames not supported',
    'unsupported tool: other','invalid video_read parameter','context_length_exceeded'])
    assert.ok(!videoDenied(400,{message}),message)
  assert.ok(!videoDenied(400,'bad json'))
})

test('temporary outage is scoped to route and credential, then expires',t=>{
  t.mock.timers.enable({apis:['Date'],now:100})
  const a=videoAvailability('demo','one')
  a.pause()
  assert.ok(videoAvailability('demo','one').paused())
  assert.ok(!videoAvailability('demo','two').paused())
  assert.ok(!videoAvailability('other','one').paused())
  t.mock.timers.tick(60_001)
  assert.ok(!a.paused())
})

test('strip only router tools, retain visible history, do not mutate source',()=>{
  const tools=[{type:'namespace',name:'mcp__router_video'},{type:'function',name:'inspect'}]
  const plain={model:'demo',tools,input:[...input,real,{type:'function_call_output',call_id:'real',output:'ok'},answer]}
  const copy=structuredClone(plain)
  const result=withoutVideo(plain)
  assert.deepEqual(result.tools,[tools[1]])
  assert.deepEqual((result.input as any[]).slice(0,-1),plain.input)
  assert.match(JSON.stringify(result.input),/temporarily unavailable/)
  assert.deepEqual(plain,copy)
})

test('SSE rejection after a hidden read is detected before first visible event',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'video-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  writeFileSync(join(dir,key+'.json'),JSON.stringify({workspace:dir,expires:Date.now()/1000+600}))
  const v=videoSession(input,'outage-test',()=>{},new AbortController().signal,dir,async()=>({has_audio:false}))!
  const body=await v.prepare({input})
  const call={type:'video_metadata_call',execution:'client',call_id:'read',video_id:body.input[2].content[0].video_id}
  async function* failure(message:string) {
    yield Buffer.from('data: '+JSON.stringify({type:'response.failed',response:{error:{message}}})+'\n\n')
  }
  await assert.rejects(videoReady(v.bridge(stream([call]),body,async()=>failure('input_video_reference is not supported'))),VideoUnavailable)
  assert.equal(v.retry(),undefined)
  assert.equal(input.length,2)
  let text=''
  for await (const chunk of await videoReady(v.bridge(failure('rate limit'),body,async()=>stream([])))) text+=chunk
  assert.match(text,/rate limit/)
})
