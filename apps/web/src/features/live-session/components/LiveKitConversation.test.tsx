import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { ParticipantKind, RoomEvent } from 'livekit-client'
import { LiveKitConversation } from './LiveKitConversation'

// Run the component's registered room listeners without a DOM or microphone.
// React still supplies the actual refs and callbacks used by those listeners.
const harness = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  listeners: new Map<string, (...args: unknown[]) => void>(),
}))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useEffect: (effect: () => void | (() => void)) => { harness.effects.push(effect) },
}))
vi.mock('@livekit/components-react', () => ({
  useConnectionState: () => 'connected',
  useVoiceAssistant: () => ({ agentTranscriptions: [] }),
  useRoomContext: () => ({
    remoteParticipants: new Map(),
    on: (event: string, handler: (...args: unknown[]) => void) => harness.listeners.set(event, handler),
    off: (event: string) => harness.listeners.delete(event),
  }),
}))
const cleanups: Array<() => void> = []
beforeEach(() => {
  harness.effects.length = 0
  harness.listeners.clear()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.restoreAllMocks() })
function mount(paused = false) {
  const onStateChange = vi.fn(), onRestart = vi.fn(), onNewMessage = vi.fn(), onSessionError = vi.fn()
  renderToStaticMarkup(<LiveKitConversation sessionId="session" isSessionPaused={paused}
    onStateChange={onStateChange} onRestart={onRestart} onNewMessage={onNewMessage} onMetricsUpdate={vi.fn()} onSessionError={onSessionError} />)
  for (const effect of harness.effects) {
    const cleanup = effect()
    if (cleanup) cleanups.push(cleanup)
  }
  const control = (state: string) => harness.listeners.get(RoomEvent.DataReceived)?.(
    new TextEncoder().encode(JSON.stringify({ type: 'session_state', text: state })), undefined, undefined, 'lk.control')
  const data = (value: unknown, topic = 'lk.control', kind = ParticipantKind.AGENT) => harness.listeners.get(RoomEvent.DataReceived)?.(
    new TextEncoder().encode(JSON.stringify(value)), { kind }, undefined, topic)
  return { onStateChange, onRestart, onNewMessage, onSessionError, control, data }
}
describe('shared room readiness acknowledgments', () => {
  it('restores readiness for question two after the owner starts waiting again', () => {
    const room = mount()
    let ownerState = 'unknown'
    room.onStateChange.mockImplementation(state => { ownerState = state })
    room.control('ready')
    expect(ownerState).toBe('ready')
    // Next question sets the owner to unknown; the agent does not publish a
    // matching unknown event before its second ready acknowledgment.
    ownerState = 'unknown'
    room.control('ready')
    expect(ownerState).toBe('ready')
    expect(room.onStateChange.mock.calls).toEqual([['ready'], ['ready']])
  })
  it('keeps repeated restart notifications from restarting the conversation twice', () => {
    const room = mount()
    room.control('restarting'); room.control('restarting')
    expect(room.onRestart).toHaveBeenCalledOnce()
    expect(room.onStateChange).toHaveBeenCalledOnce()
    room.control('ready'); room.control('restarting')
    expect(room.onRestart).toHaveBeenCalledTimes(2)
  })
  it('does not reopen paused capture when a delayed ready message arrives', () => {
    const room = mount(true)
    room.control('ready')
    expect(room.onStateChange).not.toHaveBeenCalled()
  })
  it('unregisters its room listeners when unmounted', () => {
    mount()
    expect(harness.listeners.has(RoomEvent.DataReceived)).toBe(true)
    cleanups.splice(0).forEach(cleanup => cleanup())
    expect(harness.listeners.size).toBe(0)
  })
  it('reports a safe agent failure without adding provider details to the transcript', () => {
    const room = mount()
    room.data({type:'session_error',code:'AI_ACCESS_UNAVAILABLE',text:'private ARN and credentials'})
    expect(room.onSessionError).toHaveBeenCalledWith(expect.objectContaining({label:'AI service unavailable'}))
    expect(JSON.stringify(room.onSessionError.mock.calls)).not.toContain('private')
    expect(room.onNewMessage).not.toHaveBeenCalled()
  })
  it('does not clear a failure on a misleading ready or metrics notification', () => {
    const room = mount(); room.data({type:'session_error',code:'AI_ACCESS_UNAVAILABLE'})
    room.control('ready'); room.data({type:'metrics'},'lk.metrics')
    expect(room.onSessionError).toHaveBeenCalledOnce()
    room.data({type:'assistant',text:'A real recovered reply',final:true},'lk.conversation')
    expect(room.onSessionError).toHaveBeenLastCalledWith(null)
  })
  it('rejects unknown codes and failures sent by a non-agent', () => {
    const room = mount()
    room.data({type:'session_error',code:'__proto__'})
    room.data({type:'session_error',code:'ARBITRARY_PRIVATE_DETAIL'})
    room.data({type:'session_error',code:'AI_ACCESS_UNAVAILABLE'},'lk.control',ParticipantKind.STANDARD)
    expect(room.onSessionError).not.toHaveBeenCalled()
  })
})
