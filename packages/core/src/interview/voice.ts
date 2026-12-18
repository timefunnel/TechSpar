import type { InterviewSpeechOptions } from '@techspar/contracts/events'
import type { RealtimeAsrFactory, RealtimeAsrSession } from '../copilot/ports.ts'

export { speechFormat } from '@techspar/contracts/events'

export interface InterviewRecognition extends RealtimeAsrSession {
  /** Stop accepting audio and deliver all final transcripts before resolving. */
  finish(): Promise<void>
}

export interface InterviewRecognitionFactory {
  create(input: Parameters<RealtimeAsrFactory['create']>[0]): InterviewRecognition
}

export interface InterviewSpeaker {
  start(signal: AbortSignal): Promise<void>
  append(text: string): void
  finish(): void
  stop(): void
}

export interface InterviewSpeechFactory {
  create(input: {
    apiKey: string
    workspaceId?: string
    options: InterviewSpeechOptions
    onAudio(pcm: Uint8Array): void
    onDone(): void
    onError(message: string): void
  }): InterviewSpeaker
}
