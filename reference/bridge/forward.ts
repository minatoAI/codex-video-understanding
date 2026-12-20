import { clientOwnsVideo, hideRouterVideo, supportsRouterVideo, videoSession } from './video.ts'
import type { Target } from './video.ts'

type Body = Record<string,any>
type Host = {
  target: Target, allowed: readonly Target[], thread: string, signal: AbortSignal,
  log: (line:string)=>void,
  // One stable upstream. Reject bad status/content-type or oversized requests here.
  post: (json:Buffer)=>Promise<AsyncIterable<Buffer>>
}

// Call on complete Responses inputs only, before flattening tool namespaces.
// The host retains transport, auth, cancellation, HTTP errors and fallback policy.
export async function forward(body:Body, host:Host):Promise<AsyncIterable<Buffer>> {
  const {thread,target,allowed,signal,log,post}=host
  const usable = thread?.trim() && body.model===target.model &&
    supportsRouterVideo(target,allowed) && body.stream===true &&
    Array.isArray(body.input) && !body.previous_response_id && !clientOwnsVideo(body)
  const offered = usable ? body : hideRouterVideo(body)
  const session = usable ? videoSession(body.input,thread,log,signal) : undefined
  if (!session) return post(Buffer.from(JSON.stringify(offered)))
  const prepared=await session.prepare(body)
  const hit=session.retry()
  if (hit) return (async function*(){yield* hit})()
  const initial=await post(Buffer.from(JSON.stringify(prepared)))
  return session.bridge(initial,prepared,post)
}
