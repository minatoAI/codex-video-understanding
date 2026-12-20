import { videoAvailability, VideoUnavailable, videoReady, withoutVideo } from './video.ts'
import { clientOwnsVideo, hideRouterVideo, supportsRouterVideo, videoSession } from './video.ts'
import type { Target } from './video.ts'

type Body = Record<string,any>
type Host = {
  target: Target, allowed: readonly Target[], thread: string, signal: AbortSignal,
  log: (line:string)=>void,
  credentialScope?:string, // stable opaque identity, otherwise isolate by thread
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
  const availability=videoAvailability([target.provider,target.url,target.model],host.credentialScope||thread)
  if (usable && availability.paused()) return post(Buffer.from(JSON.stringify(withoutVideo(body))))
  const offered = usable ? body : hideRouterVideo(body)
  const session = usable ? videoSession(body.input,thread,log,signal) : undefined
  if (!session) return post(Buffer.from(JSON.stringify(offered)))
  const prepared=await session.prepare(body,availability.scope)
  const hit=session.retry()
  if (hit) return (async function*(){yield* hit})()
  try {
    const initial=await post(Buffer.from(JSON.stringify(prepared)))
    return await videoReady(session.bridge(initial,prepared,post))
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof VideoUnavailable)) throw error
    availability.pause()
    log('[VIDEO_FALLBACK] retry=plain cooldown_ms=60000')
    return post(Buffer.from(JSON.stringify(withoutVideo(body))))
  }
}
