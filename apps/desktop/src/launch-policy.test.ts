import { expect, test } from 'bun:test'
import { validateDesktopLaunchOverrides } from './launch-policy.ts'

test('packaged desktop uses its bundled renderer and sidecar while development overrides remain explicit', () => {
  expect(() => validateDesktopLaunchOverrides(true, {})).not.toThrow()
  for (const name of ['TECHSPAR_RENDERER_URL', 'TECHSPAR_PROJECT_ROOT', 'TECHSPAR_BUN_EXECUTABLE', 'TECHSPAR_DESKTOP_API_PORT'])
    expect(() => validateDesktopLaunchOverrides(true, { [name]: 'synthetic-development-override' })).toThrow('拒绝')
  expect(() => validateDesktopLaunchOverrides(false, { TECHSPAR_RENDERER_URL: 'http://127.0.0.1:5173' })).not.toThrow()
})
