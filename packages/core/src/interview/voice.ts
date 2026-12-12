import type { InterviewSpeechOptions } from '@techspar/contracts/events'

export { speechFormat } from '@techspar/contracts/events'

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
