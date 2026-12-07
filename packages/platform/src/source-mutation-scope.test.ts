import { expect, test } from 'bun:test'
import { AsyncSourceMutationScope } from './source-mutation-scope.ts'

test('asynchronous source scopes preserve each account and revalidate version, expiration and the live guard', async () => {
  let time = 1000, version = 1, valid = true
  const scope = new AsyncSourceMutationScope(() => version, () => time)
  expect(scope.permits('account-a')).toBe(false)
  await Promise.all(['account-a', 'account-b'].map(accountId => scope.run({ accountId, authVersion: 1, expiresAt: 2000, guard: () => valid }, async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(scope.permits(accountId)).toBe(true)
    expect(scope.permits(accountId === 'account-a' ? 'account-b' : 'account-a')).toBe(false)
  })))
  scope.run({ accountId: 'account-a', authVersion: 1, expiresAt: 2000, guard: () => valid }, () => {
    version = 2; expect(scope.permits('account-a')).toBe(false)
    version = 1; valid = false; expect(scope.permits('account-a')).toBe(false)
    valid = true; time = 2000; expect(scope.permits('account-a')).toBe(false)
  })
  expect(scope.current()).toBeUndefined()
})
