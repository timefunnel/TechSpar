import { AsyncLocalStorage } from 'node:async_hooks'
import type { SourceMutationScope, SourceWriter } from '@techspar/core'

export class AsyncSourceMutationScope implements SourceMutationScope {
  private readonly storage = new AsyncLocalStorage<SourceWriter>()
  constructor(private readonly authVersion: (accountId: string) => number | undefined, private readonly now: () => number = Date.now) {}
  run<T>(writer: SourceWriter, action: () => T): T { return this.storage.run(Object.freeze({ ...writer }), action) }
  current(): SourceWriter | undefined { return this.storage.getStore() }
  permits(accountId: string): boolean {
    const writer = this.current()
    return Boolean(writer && writer.accountId === accountId && Number.isSafeInteger(writer.expiresAt) && writer.expiresAt > this.now() &&
      Number.isSafeInteger(writer.authVersion) && writer.authVersion >= 0 && writer.authVersion === this.authVersion(accountId) && (!writer.signal || !writer.signal.aborted) && writer.guard())
  }
}
