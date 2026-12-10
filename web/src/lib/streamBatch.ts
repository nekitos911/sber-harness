import type { ServerEvent } from '../types.ts'

type Frame = ServerEvent & { seq?: number; position?: number }

/** Message frames carry complete replacements. Keep insertion order, and stop folding at control events. */
export class StreamBatch {
  private frames: Frame[] = []
  private positions = new Map<string, Map<string, number>>()

  get length() { return this.frames.length }

  push(frame: Frame) {
    if (frame.t === 'msg') {
      let positions = this.positions.get(frame.sessionId)
      if (!positions) this.positions.set(frame.sessionId, positions = new Map())
      const previous = positions.get(frame.msg.id)
      if (previous !== undefined) {
        this.frames[previous] = frame
        return
      }
      positions.set(frame.msg.id, this.frames.length)
    } else {
      this.positions.clear()
    }
    this.frames.push(frame)
  }

  drain() {
    const result = this.frames
    this.frames = []
    this.positions.clear()
    return result
  }
}
