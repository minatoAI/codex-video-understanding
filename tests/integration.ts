import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join,resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync,readFileSync,rmSync } from 'node:fs'
import { VideoUnavailable } from '../reference/bridge/video.ts'
import { forward } from '../reference/bridge/forward.ts'

// Run in a disposable copy. The actual MCP issues a short-lived local lease.
test('MCP -> bridge -> decoder -> SSE -> history',async t=>{
  const video=resolve(import.meta.dirname,'../reference/video')
  const python=readFileSync(join(video,'python.txt'),'utf8').trim()
  const project=mkdtempSync(join(tmpdir(),'codex-sample-'))
  t.after(()=>rmSync(project,{recursive:true,force:true}))
  const py=(args:string[],input='')=>execFileSync(python,['-I','-B',...args],{cwd:project,input,encoding:'utf8'})
  py(['-c',[
    'import sys,shutil',
    'sys.path.insert(0,sys.argv[1])',
    'from test_media import Media',
    'm=Media()',
    'm.setUp()',
    'shutil.copyfile(m.video.path,"test.mkv")',
    'm.doCleanups()'].join('\n'),video])
  const req={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'attach_project_video',arguments:{path:join(project,'test.mkv')}}}
  const marker=JSON.parse(py([join(video,'server.py')],JSON.stringify(req)+'\n')).result.content[0].text
  assert.match(marker,/^ROUTER_VIDEO_V1:/)
  const target={url:'https://example.invalid/v1',provider:'demo',model:'test'}
  const body={model:'test',stream:true,input:[
    {role:'user',content:[{type:'input_text',text:'listen'}]},
    {type:'function_call_output',call_id:'attach',output:marker}]}
  const answer={role:'assistant',type:'message',content:[{type:'output_text',text:'done'}]}
  const logs:string[]=[]
  let round=0
  const post=async (buf:Buffer)=>{
    const b=JSON.parse(buf.toString())
    const ref=b.input[2].content[0]
    assert.equal(ref.type,'input_video_reference')
    assert.equal(b.tools[0].type,'video_read')
    const call={type:'video_read_call',execution:'client',call_id:'read',video_id:ref.video_id,
      start_seconds:0,end_seconds:0.9,modalities:['frames','audio'],frames:{fps:4}}
    if (++round>1) {
      const o=b.input.find((x:any)=>x.type==='video_read_call_output')
      assert.equal(o.call_id,'read')
      assert.match(o.output.frames[0].image_url,/^data:image\/jpeg/)
      assert.match(o.output.audio.audio_url,/^data:audio\/wav/)
    }
    const output=round===1?[call]:[answer]
    return (async function*(){
      yield Buffer.from('data: '+JSON.stringify({type:'response.completed',response:{output}})+'\n\n')
    })()
  }
  const host={thread:project,target,allowed:[target],post,signal:new AbortController().signal,log:(s:string)=>logs.push(s)}
  for(const payload of [body,{...body,input:[...body.input,answer,{role:'user',content:[{type:'input_text',text:'again'}]}]}]){
    let text=''
    for await(const buf of await forward(payload,host)) text+=buf.toString()
    assert.match(text,/done/)
    assert.doesNotMatch(text,/video_read_call/)
  }
  assert.equal(round,3)
  assert.ok(logs.some(s=>s.includes('VIDEO_REPLAY')))

  // Same thread, verified history, upstream loses support. Only one plain retry.
  const next={...body,input:[...body.input,answer,{role:'user',content:[{type:'input_text',text:'continue'}]}]}
  let attempts=0
  const flaky={...host,post:async (buf:Buffer)=>{
    const b=JSON.parse(buf.toString())
    if (++attempts===1) {
      assert.ok(b.input.some((item:any)=>item.type==='video_read_call_output'))
      throw new VideoUnavailable()
    }
    assert.deepEqual(b.input.slice(0,-1),next.input)
    assert.match(JSON.stringify(b.input.at(-1)),/temporarily unavailable/)
    assert.doesNotMatch(buf.toString(),/input_video_reference|video_read_call/)
    return (async function*(){yield Buffer.from('data: '+JSON.stringify({type:'response.completed',response:{output:[answer]}})+'\n\n')})()
  }}
  for(let i=0;i<2;i++) {
    let result=''
    for await(const buf of await forward(next,flaky)) result+=buf
    assert.match(result,/done/)
  }
  assert.equal(attempts,3)
  assert.equal(logs.filter(s=>s.includes('VIDEO_FALLBACK')).length,1)
})
