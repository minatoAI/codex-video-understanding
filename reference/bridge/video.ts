import { createHash, randomUUID } from 'node:crypto'
import { statSync, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
type Payload = Record<string, any>

// A lease can only originate in a completed tool result. Never interpret paths
// supplied by the model or by the remote API as local filenames.
type Item = Record<string, any>
type Step = { items: Item[], checks: string[] }
type Entry = { before: string, next: string, steps: Step[] }
const root = join(import.meta.dirname, '..', 'video')
const state = join(root, '.state')
const MiB = 1048576
const hash = (o: unknown) => createHash('sha256').update(JSON.stringify(o)).digest('hex')
const videoCall = (x: Item) => ['video_metadata_call','video_read_call'].includes(x.type)
const executable = (x: Item) => !videoCall(x) && /_call$/.test(x.type) && !!x.call_id
const marker = /ROUTER_VIDEO_V1:([0-9a-f]{48})\b/g
// Only cache a small amount of verified replay data, keyed by attachment AND
// expected content. Invalidate on file replacement/mtime change, including restarts.
const cache = new Map<string,{value:Item, size:number, until:number}>()
let cached = 0
function remember(key:string, value:Item, size:number) {
  if (size>48*MiB || cache.has(key)) return
  for (const [k,v] of cache) {
    if (v.until>Date.now() && cached+size<=64*MiB) break
    cached-=v.size
    cache.delete(k)
  }
  cache.set(key,{value,size,until:Date.now()+300000})
  cached+=size
  setTimeout(()=>{
    if (cache.get(key)?.value===value) { cache.delete(key); cached-=size }
  },300000).unref()
}
// Retry after a lost final event: replay committed client events, never replay
// a partial stream or run a second generation for the same short-lived request.
const completed = new Map<string,{until:number, events:Buffer[]}>()
function commit(key:string, events:Buffer[]) {
  if (events.reduce((n,b)=>n+b.length,0)>2*MiB) return
  for (const [k,v] of completed) if (v.until < Date.now() || completed.size>=8) completed.delete(k)
  completed.set(key,{until:Date.now()+60000,events})
  setTimeout(()=>{if (completed.get(key)?.events===events) completed.delete(key)},60000).unref()
}
const denied = () => new ApiError(400, '视频授权或历史已失效，请重新挂载')
function anchors(input: Item[]) {
  return input.map(x => x.call_id ? x.type + ':' + x.call_id :
    x.role && Array.isArray(x.content) ? hash([x.role, x.content.map((p: Item) => p.text ?? '')]) : '')
}
function decode(key: string, call: Item, signal: AbortSignal): Promise<any> {
  const python = readFileSync(join(root,'python.txt'),'utf8').trim()
  return new Promise((resolve, reject) => {
    const proc = execFile(python, ['-I','-B',join(root,'server.py'),'--decode'],
      { windowsHide: true, timeout: 75000, maxBuffer: 110*MiB, signal, encoding:'utf8',
        env: { SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP, TMP:process.env.TMP } },
      (err, data) => {
        if (signal.aborted) return reject(signal.reason)
        try { if (!err) return resolve(JSON.parse(data)) } catch {}
        resolve('Could not decode segment within local limits. Try a shorter interval.')
      })
    proc.stdin?.on('error', () => {}).end(JSON.stringify({ key, call }))
  })
}

function findKeys(item: Item): string[] {
  if (!['function_call_output','custom_tool_call_output'].includes(item?.type) || !item.call_id) return []
  const parts = Array.isArray(item.output) ? item.output.map((p: Item) => p?.text) : [item.output]
  return parts.flatMap(t => typeof t === 'string' ? Array.from(t.matchAll(marker), m => m[1]) : [])
}

export type Target = {model:string, provider:string, url:string}
export function supportsRouterVideo(target:Target, allowed:readonly Target[]) {
  return allowed.some(t => !!t.model && !!t.provider && !!t.url &&
    t.model===target.model && t.provider===target.provider && t.url===target.url)
}

// Filter before namespace flattening. Never change shared fallback input,
// past calls, user text, native video tools or another server's attach_video.
export function hideRouterVideo(body: Payload): Payload {
  const ns = 'mcp__router_video'
  function filter(tools: unknown[]) {
    const keep = tools.filter((t: any) =>
      !(t?.type === 'namespace' && t.name === ns) &&
      !(t?.type === 'function' && (t.name?.startsWith?.(ns+'__') ||
        t.namespace === ns)))
    return keep.length === tools.length ? tools : keep
  }
  const tools = Array.isArray(body.tools) ? filter(body.tools) : body.tools
  let changed = false
  const input = Array.isArray(body.input) ? body.input.flatMap((item: Item) => {
    if ((item?.type === 'additional_tools' || item?.type === 'tool_search_output') && Array.isArray(item.tools)) {
      const rest = filter(item.tools)
      if (rest !== item.tools) {
        changed = true
        return !rest.length && item.type === 'additional_tools' ? [] : [{...item, tools:rest}]
      }
    }
    if (item?.role === 'developer' && Array.isArray(item.content)) {
      let edited = false
      const content = item.content.map((p: Item) => {
        if (p?.type !== 'input_text' || typeof p.text !== 'string' || !p.text.includes(ns)) return p
        const text = p.text.replace(/<tools>[^]*?<\/tools>/g, (block: string) =>
          !block.includes('- mcp__router_video') ? block : block.replace(/^- mcp__router_video(?::[^\r\n]*)?\r?\n/gm, '')
            .replace(/^(?:Deferred tool namespaces|(?:Added|Removed)(?: deferred tool namespaces)?):\r?\n(?!- |\d)/gm, '')
            .replace(/^<tools>\s*<\/tools>$/, ''))
        if (text === p.text) return p
        edited = changed = true
        return {...p,text}
      })
      if (edited) {
        const rest = content.filter((p: Item) => p?.type !== 'input_text' || p.text !== '')
        return rest.length ? [{...item,content:rest}] : []
      }
    }
    return [item]
  }) : body.input
  if (!changed && tools === body.tools) return body
  const result = {...body}
  if (changed) result.input = input
  if (tools !== body.tools) result.tools = tools
  return result
}


// One negative result is temporary. Match the existing one-minute retry window.
// Store only a digest. Never log the credential, provider error body or media.
const suspended = new Map<string,number>()
export function videoAvailability(route:unknown, credential:string, ttlMs=60_000) {
  const key=hash([route,credential])
  return {
    scope:key,
    paused:()=> (suspended.get(key)??0)>Date.now(),
    pause:()=>{
      const until=Date.now()+ttlMs
      suspended.set(key,until)
      setTimeout(()=>{if(suspended.get(key)===until)suspended.delete(key)},ttlMs).unref()
    }
  }
}

export class VideoUnavailable extends Error {}
export function videoDenied(status:number, data:unknown):boolean {
  if (![400,403,422].includes(status)) return false
  let value:any=data
  if (typeof value==='string') {
    try { value=JSON.parse(value) } catch { return false }
  }
  const err=value?.error??value
  const msg=typeof err?.message==='string'?err.message:''
  const code=typeof err?.code==='string'?err.code:''
  const param=typeof err?.param==='string'?err.param:''
  const field=String.raw`\b(?:video_read(?:_call(?:_output)?)?|video_metadata_call(?:_output)?|input_video_reference)\b`
  if (/(?:video_read|input_video_reference)\.[a-z_]/i.test(msg+' '+param)) return false
  if (!new RegExp(field,'i').test(msg+' '+param)) return false
  if (/context_length|rate_limit|quota|timeout|invalid_api_key/i.test(code)) return false
  if (/^(unsupported_tool|unsupported_input_type|unsupported_content_type|feature_not_enabled|unsupported_feature)$/i.test(code)) return true
  const denial=String.raw`(?:not supported|unsupported|does not support|not enabled|not available (?:for|to)|not allowed|does not have access to|无权使用|不支持|未开通|未启用)`
  // Do not turn a bad fps, codec or nested argument into an account-wide outage.
  if (/\b(fps|codec|resolution|format|duration|argument|parameter|frame rate|modality|modalities|size|limit)\b|参数|格式|帧率/i.test(msg)) return false
  return new RegExp(denial+'[^.\\n]{0,64}'+field+'|'+field+'[^.\\n]{0,64}'+denial,'i').test(msg)
}

export function withoutVideo(body:Payload):Payload {
  const plain=hideRouterVideo(body)
  if (!Array.isArray(plain.input) || !plain.input.some(i=>findKeys(i).length)) return plain
  const notice={type:'message',role:'developer',content:[{type:'input_text',text:
    'Router video reading is temporarily unavailable. This request contains no Router video observations. '+
    'Use visible history only. If video evidence is needed, explain the limitation and use only authorized alternatives.'}]}
  return {...plain,input:[...plain.input,notice]}
}

// The bridge buffers through the terminal event. Check before HTTP headers or
// WS frames are emitted. Never catch errors from an already exposed stream.
export async function videoReady(stream:AsyncGenerator<Buffer>):Promise<AsyncIterable<Buffer>> {
  const first=await stream.next()
  return (async function*(){if (!first.done) yield first.value; yield* stream})()
}

// Native Codex requests already have their own executor and history. Never
// register a second reader, intercept their calls, or bind our local lease.
export function clientOwnsVideo(body: Item): boolean {
  const tools = (v: unknown) => Array.isArray(v) && v.some(t => t?.type === 'video_read')
  return tools(body.tools) || (Array.isArray(body.input) && body.input.some((i: Item) =>
    (i?.type === 'additional_tools' && tools(i.tools)) ||
    ['video_read_call','video_metadata_call','video_read_call_output','video_metadata_call_output'].includes(i?.type) ||
    (Array.isArray(i?.content) && i.content.some((p: Item) => p?.type === 'input_video_reference'))))
}

export function videoSession(input: Item[], thread: string, log: (s: string)=>void,
                             signal: AbortSignal, dir=state, read=decode) {
  const valid = new Set<string>()
  const refs = new Map<string,string>()
  const inserts = new Map<number,Item[]>()
  const now = Date.now()/1000
  const tag = ' thread='+thread.slice(0,8)
  const skip = (reason:string) => log('[VIDEO_SKIP]'+tag+' reason='+reason)
  for (const [index, item] of input.entries()) {
    for (const key of findKeys(item)) {
      const file = join(dir,key+'.json')
      if (!existsSync(file)) continue
      let record: Item
      try { record = JSON.parse(readFileSync(file,'utf8')) }
      catch { skip('invalid_record'); continue }
      // Never infer workspace authority from a filename in an old lease.
      if (typeof record?.workspace !== 'string' || !record.workspace) {
        skip('missing_workspace')
        continue
      }
      if (!(record.expires > now)) continue
      if (dir === state) {
        try {
          const st=statSync(record.path,{bigint:true})
          if (String(st.ino)!==record.identity[0] || String(st.size)!==record.identity[1] ||
              String(st.mtimeNs)!==record.identity[2]) continue
          valid.add(key)
        } catch { continue }
      }
      const owner = join(dir,key+'.owner')
      if (!existsSync(owner)) {
        try { writeFileSync(owner,thread,{flag:'wx'}) } catch { /* concurrent claim */ }
      }
      try {
        if (readFileSync(owner,'utf8') !== thread || refs.has(key)) continue
      } catch { skip('unreadable_owner'); continue }
      const id='v_'+hash([key,thread]).slice(0,24)
      refs.set(key,id)
      const parts = inserts.get(index) ?? []
      parts.push({type:'input_video_reference',execution:'client',video_id:id})
      inserts.set(index, parts)
    }
  }
  if (!refs.size) return
  // A fresh attachment after compaction starts a fresh timeline.
  const prefix = refs.keys().next().value!
  const journal = join(dir,prefix+'.history')
  let saved: Entry[] = []
  if (existsSync(journal)) {
    try {
      const entries = JSON.parse(readFileSync(journal,'utf8'))
      if (!Array.isArray(entries)) throw new Error()
      saved = entries.filter(e=>e && Array.isArray(e.steps))
    } catch { skip('invalid_journal') }
  }
  const keys = anchors(input)
  const prior=['']
  for (const k of keys) prior.push(k ? hash([prior.at(-1),k]) : prior.at(-1)!)
  const before = prior[input.length]
  let bytes=0, audio=0, count=0
  const pending: Step[]=[]
  let seen = new Set<string>()
  async function outputs(step: Step, replay: boolean) {
    const out: Item[]=[]
    for (const call of step.items.filter(videoCall)) {
      const key = [...refs].find(([,id])=>id===call.video_id)?.[0]
      if (!key || !call.call_id || seen.has(call.call_id) || call.execution!=='client' ||
          (call.status && call.status!=='completed')) throw denied()
      seen.add(call.call_id)
      if (!replay && ++count>32) throw new ApiError(400,'视频调用次数超限')
      const cachedKey=key+step.checks[out.length]
      const hit=replay && valid.has(key) ? cache.get(cachedKey) : undefined
      let output = hit && hit.until>Date.now() ? hit.value : await read(key, call, signal)
      const size = Buffer.byteLength(JSON.stringify(output))
      const sound = (output.audio?.audio_url?.length ?? 0)*0.75
      if (bytes+size > 108*MiB || audio+sound > 64*MiB)
        output='Video history budget exhausted. Finish with current evidence or start a new conversation.'
      else { bytes+=size; audio+=sound }
      const digest=hash(output)
      if (replay && step.checks[out.length]!==digest) throw denied()
      if (!replay) step.checks.push(digest)
      if (valid.has(key) && typeof output==='object') remember(key+digest,output,size)
      log('[VIDEO_'+(replay?'REPLAY':'READ')+']'+tag+' kind='+call.type+' frames='+(output.frames?.length??0)+
          ' audio='+!!output.audio+' error='+(typeof output==='string'))
      out.push({ type: call.type+'_output', execution:'client', call_id:call.call_id,
        ...(call.type==='video_read_call'?{status:'completed'}:{}), output })
    }
    return out
  }
  let retryKey=''
  async function prepare(body: Item, scope='') {
    retryKey=hash([scope,thread,[...refs],body])
    const restored: Item[]=[]
    let n=0
    const replaced = new Set<number>()
    for (const [i,item] of input.entries()) {
      if (replaced.has(i)) continue
      const match=keys[i] && saved.find(e=>e.next===keys[i] && e.before===prior[i])
      if (match) {
        // Commit a hidden round only after all media and mixed calls verify.
        // On failure keep Codex's original visible items, including tool results.
        const batch: Item[]=[]
        const replace = new Set<number>()
        const previous = {bytes,audio,seen:new Set(seen)}
        try {
          for (const step of match.steps) {
            batch.push(...step.items,...await outputs(step,true))
            for (const call of step.items.filter(executable)) {
              const at=input.findIndex((x,j)=>j>=i && x?.call_id===call.call_id && x.type===call.type)
              if (at<0 || replaced.has(at) || replace.has(at)) throw denied()
              replace.add(at)
            }
          }
          let at=restored.length
          while (at>0 && restored[at-1]?.type==='reasoning') at--
          restored.splice(at,0,...batch)
          for (const index of replace) replaced.add(index)
          n+=match.steps.length
        } catch (error) {
          if (signal.aborted) throw error
          bytes=previous.bytes
          audio=previous.audio
          seen=previous.seen
          skip('unverified_history')
        }
      }
      if (replaced.has(i)) continue
      restored.push(item)
      if (inserts.has(i)) restored.push({type:'message', role:'user',content:inserts.get(i)})
    }
    log('[VIDEO_ATTACH]'+tag+' refs='+refs.size+' restored='+n+' input='+input.length)
    return {...body,input:restored,store:false,include:[...new Set([...(body.include??[]),'reasoning.encrypted_content'])],
      tools:[...(body.tools??[]),{type:'video_read',execution:'client'}]}
  }
  async function* bridge(initial: AsyncIterable<Buffer>, body: Item,
      send: (b: Buffer)=>Promise<AsyncIterable<Buffer>>) {
    let source=initial
    let billed=0
    let externalAction=false
    for (let round=1;round<=12;round++) {
      const chunks: Buffer[]=[]
      let size=0
      for await (const buf of source) {
        if ((size+=buf.length)>32*MiB) throw new ApiError(502,'视频响应过大')
        chunks.push(buf)
      }
      const events: Item[] = Buffer.concat(chunks).toString().split(/\r?\n/)
        .filter(l=>l.startsWith('data:') && l.slice(5).trim()!=='[DONE]').map(l=>JSON.parse(l.slice(5)))
      // Never replay a round that may have executed a hosted action.
      const hosted=(i:Item)=>/^(mcp_call|computer_call|code_interpreter_call|image_generation_call|shell_call|apply_patch_call)$/.test(i?.type)
      externalAction ||= events.some(e=>hosted(e.item)||e.response?.output?.some?.(hosted))
      const final=events.find(e=>e.type==='response.completed')?.response
      if (!final) {
        const failed=events.find(e=>e.type==='error'||e.type==='response.failed')
        if (!externalAction && failed && !events.some(e=>e.type==='response.cancelled'||e.type==='response.incomplete') &&
            videoDenied(failed.status??failed.status_code??400,failed.response?.error??failed.error??failed)) {
          throw new VideoUnavailable()
        }
        if (!events.some(e=>['error','response.failed','response.incomplete','response.cancelled'].includes(e.type)))
          throw new ApiError(502,'视频响应中断')
        yield* chunks
        return
      }
      const items: Item[]=final.output?.length ? final.output :
        events.filter(e=>e.type==='response.output_item.done').map(e=>e.item)
      billed+=final.usage?.total_tokens??0
      log('[VIDEO_ROUND]'+tag+' round='+round+' tokens='+(final.usage?.total_tokens??0)+' items='+items.map(x=>x.type).join(','))
      const mixed=items.some(videoCall) && items.some(executable)
      if (items.some(videoCall)) {
        const step={items,checks:[]}
        const results=await outputs(step,false)
        pending.push(step)
        if (!mixed) {
          body.input.push(...items,...results)
          if (round===12) throw new ApiError(400,'视频分析超过 12 轮')
          const next=Buffer.from(JSON.stringify(body))
          if (next.length>240*MiB) throw new ApiError(400,'context_length_exceeded')
          try { source=await send(next) }
          catch (error) {
            if (externalAction && error instanceof VideoUnavailable)
              throw new ApiError(502,'Video unavailable after hosted action; automatic replay disabled')
            throw error
          }
          continue
        }
      }
      const visible=mixed ? items.filter(executable) : items
      const next=anchors(visible).find(Boolean)
      if (pending.length) {
        if (!next) throw denied()
        const updated=saved.filter(e=>e.before!==before || e.next!==next)
        updated.push({before,next,steps:pending})
        const tmp=journal+'.'+randomUUID()+'.tmp'
        writeFileSync(tmp,JSON.stringify(updated))
        renameSync(tmp,journal)
      }
      // Codex uses last_token_usage.total_tokens for context compaction.
      // Replayed prefixes count towards cost but do not occupy extra context.
      log('[VIDEO_USAGE]'+tag+' rounds='+round+' all_tokens='+billed+
        ' context_tokens='+(final.usage?.total_tokens??0))
      if (mixed) final.output=visible
      const clientEvents: Buffer[]=[]
      for (const event of events) {
        if (mixed && typeof event.output_index==='number') {
          if (!items[event.output_index] || !executable(items[event.output_index])) continue
          event.output_index=visible.indexOf(items[event.output_index])
        }
        clientEvents.push(Buffer.from('data: '+JSON.stringify(event)+'\n\n'))
      }
      if (pending.length) commit(retryKey, clientEvents)
      yield* clientEvents
      return
    }
  }
  function retry() {
    const hit=completed.get(retryKey)
    return hit && hit.until>Date.now() ? hit.events : undefined
  }
  return {prepare,bridge,retry}
}
