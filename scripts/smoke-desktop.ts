import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const port = await new Promise<number>((resolve, reject) => {
  const server = createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    server.close((error) => error ? reject(error) : resolve(typeof address === 'object' && address ? address.port : 0))
  })
})
const userData = await mkdtemp(join(tmpdir(), 'techspar-desktop-smoke-'))
try {
  const child = Bun.spawn(['bun', 'run', '--cwd', 'apps/desktop', 'start', '--', '--smoke-test'], {
  cwd: process.cwd(), stdout: 'inherit', stderr: 'inherit', env: {
    ...process.env,
    TECHSPAR_BUN_EXECUTABLE: process.execPath,
    TECHSPAR_DESKTOP_API_PORT: String(port),
    TECHSPAR_PROJECT_ROOT: process.cwd(),
    TECHSPAR_DESKTOP_USER_DATA_DIR: userData,
  },
})
process.exitCode = await child.exited
} finally { await rm(userData, { recursive: true }) }
