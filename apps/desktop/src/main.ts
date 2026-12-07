import { access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, shell, safeStorage, powerMonitor } from 'electron'
import { BackendSupervisor, type BackendLaunch, type BackendReady } from './backend-supervisor.ts'
import { DESKTOP_AUDIO_SETTINGS_CHANNEL, DESKTOP_BOOTSTRAP_CHANNEL, DESKTOP_RUNTIME_CHANNEL, DESKTOP_SYNC_STATUS_CHANNEL, DESKTOP_SYNC_CONNECT_CHANNEL, DESKTOP_SYNC_CANCEL_CHANNEL, DESKTOP_SYNC_NOW_CHANNEL, DESKTOP_SYNC_CHANGED_CHANNEL,
  type DesktopBootstrapSession, type DesktopRuntimeInfo, type DesktopSyncStatus } from './contracts.ts'
import { configureAudioPermissions, openAudioSettings, sameOrigin } from './audio-permissions.ts'
import { loadOrCreateRuntimeSecrets } from './runtime-secrets.ts'
import { OsProtectedCredentialStore } from './sync/credential-store.ts'
import { NativeAuthHost } from './sync/native-auth.ts'
import { startProtectedSidecarBridge, type ProtectedSidecarBridge } from './sync/sidecar-bridge.ts'
import { SyncSidecarClient } from './sync/sidecar-client.ts'
import { SyncScheduler } from './sync/scheduler.ts'
import { validateDesktopLaunchOverrides } from './launch-policy.ts'

app.enableSandbox()
if (process.env.TECHSPAR_DESKTOP_USER_DATA_DIR) app.setPath('userData', resolve(process.env.TECHSPAR_DESKTOP_USER_DATA_DIR))
const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) app.quit()

const sourceDir = fileURLToPath(new URL('.', import.meta.url))
const smokeMode = process.argv.includes('--smoke-test')
let mainWindow: BrowserWindow | undefined
let backend: BackendSupervisor | undefined
let backendReady: BackendReady | undefined
let rendererOrigin = ''
let quitting = false
let bootstrapCredentials: { email: string; password: string } | undefined
let syncAuth: NativeAuthHost | undefined
let syncBridge: ProtectedSidecarBridge | undefined
let syncScheduler: SyncScheduler | undefined

function projectRoot(): string {
  return resolve(process.env.TECHSPAR_PROJECT_ROOT || join(app.getAppPath(), '..', '..'))
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close((error) => error ? reject(error) : resolvePort(typeof address === 'object' && address ? address.port : 0))
    })
  })
}

async function backendLaunch(): Promise<BackendLaunch> {
  const userData = app.getPath('userData')
  const dataDir = join(userData, 'data')
  const secrets = await loadOrCreateRuntimeSecrets(join(userData, 'runtime-secrets.json'))
  const defaultEmail = process.env.DEFAULT_EMAIL || 'admin@techspar.local'
  const defaultPassword = process.env.DEFAULT_PASSWORD || secrets.bootstrapPassword
  bootstrapCredentials = { email: defaultEmail, password: defaultPassword }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: app.isPackaged ? String(await freePort()) : process.env.TECHSPAR_DESKTOP_API_PORT || '8000',
    TECHSPAR_BASE_DIR: userData,
    TECHSPAR_DATA_DIR: dataDir,
    DB_PATH: join(dataDir, 'interviews.db'),
    TECHSPAR_MODEL_CACHE_DIR: join(userData, 'models'),
    JWT_SECRET: process.env.JWT_SECRET || secrets.jwtSecret,
    VOICEPRINT_ENCRYPTION_KEY: process.env.VOICEPRINT_ENCRYPTION_KEY || secrets.voiceprintKey,
    DEFAULT_EMAIL: defaultEmail,
    DEFAULT_PASSWORD: defaultPassword,
    TECHSPAR_DESKTOP_MODE: '1',
    TECHSPAR_AUTH_MODE: 'bearer',
    TECHSPAR_SYNC_ORIGIN: '',
    SYNC_TOKEN_RECOVERY_KEY: '',
    TECHSPAR_SYNC_HOST_ORIGIN: syncBridge!.origin,
    TECHSPAR_PRIVATE_SYNC_CAPABILITY: syncBridge!.capability,
    TECHSPAR_SOURCE_MIGRATION: '1',
  }
  if (app.isPackaged) {
    const executable = join(process.resourcesPath, 'backend', process.platform === 'win32' ? 'techspar-api.exe' : 'techspar-api')
    const onnxRuntime = join(process.resourcesPath, 'backend', 'onnxruntime')
    const webDir = join(process.resourcesPath, 'web')
    await Promise.all([access(executable), access(onnxRuntime), access(join(webDir, 'index.html'))])
    if (process.platform === 'darwin') env.DYLD_LIBRARY_PATH = [onnxRuntime, process.env.DYLD_LIBRARY_PATH].filter(Boolean).join(':')
    else if (process.platform === 'linux') env.LD_LIBRARY_PATH = [onnxRuntime, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
    else env.PATH = [onnxRuntime, process.env.PATH].filter(Boolean).join(';')
    env.TECHSPAR_WEB_DIR = webDir
    return { command: executable, args: [], cwd: userData, env }
  }
  const root = projectRoot()
  return { command: process.env.TECHSPAR_BUN_EXECUTABLE || 'bun', args: ['apps/api/src/entry.bun.ts'], cwd: root, env }
}

function runtimeInfo(): DesktopRuntimeInfo {
  return {
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electronVersion: process.versions.electron || '',
    chromeVersion: process.versions.chrome || '',
    nodeVersion: process.versions.node,
  }
}

function registerIpc(): void {
  const assertTrusted = (event: Electron.IpcMainInvokeEvent) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow?.webContents.mainFrame || !event.senderFrame?.url || !sameOrigin(event.senderFrame.url, rendererOrigin)) throw new Error('Untrusted IPC sender')
  }
  ipcMain.handle(DESKTOP_AUDIO_SETTINGS_CHANNEL, async (event, kind: unknown) => { assertTrusted(event); await openAudioSettings(kind) })
  ipcMain.handle(DESKTOP_RUNTIME_CHANNEL, (event) => {
    assertTrusted(event)
    return runtimeInfo()
  })
  ipcMain.handle(DESKTOP_BOOTSTRAP_CHANNEL, async (event): Promise<DesktopBootstrapSession> => {
    assertTrusted(event)
    return bootstrapSession()
  })
  ipcMain.handle(DESKTOP_SYNC_STATUS_CHANNEL, (event): DesktopSyncStatus => {
    assertTrusted(event)
    return syncScheduler!.status()
  })
  ipcMain.handle(DESKTOP_SYNC_CONNECT_CHANNEL, async (event, request: unknown) => {
    assertTrusted(event)
    const input = request as { origin?: unknown; device_name?: unknown; local_account_id?: unknown } | null
    if (!input || typeof input.origin !== 'string' || input.origin.length > 2048 || typeof input.device_name !== 'string' ||
      typeof input.local_account_id !== 'string' || Object.keys(input).some(key => !['origin', 'device_name', 'local_account_id'].includes(key))) throw new Error('Invalid desktop sync connection request')
    const local = await bootstrapSession()
    if (input.local_account_id !== local.user.id) throw new Error('请切换到当前桌面工作区的账户后连接云端')
    const workspace = await new SyncSidecarClient(backendReady!.origin, syncBridge!.capability).execute({ kind: 'status', account_id: local.user.id })
    const identity = await syncAuth!.connect({ origin: input.origin, deviceName: input.device_name, localAccountId: local.user.id, replicaInstanceId: workspace.instanceId })
    syncScheduler!.wake()
    return identity
  })
  ipcMain.handle(DESKTOP_SYNC_CANCEL_CHANNEL, async event => { assertTrusted(event); await syncAuth!.cancel() })
  ipcMain.handle(DESKTOP_SYNC_NOW_CHANNEL, event => { assertTrusted(event); syncScheduler!.wake() })
}

async function bootstrapSession(): Promise<DesktopBootstrapSession> {
    if (!backendReady || !bootstrapCredentials) throw new Error('Desktop backend is not ready')
    const response = await fetch(`${backendReady.origin}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bootstrapCredentials),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`Desktop session bootstrap failed with HTTP ${response.status}`)
    return response.json() as Promise<DesktopBootstrapSession>
}

async function createWindow(): Promise<void> {
  if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); return }
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1060,
    minHeight: 700,
    backgroundColor: '#09090b',
    show: false,
    title: 'TechSpar',
    webPreferences: {
      preload: resolve(sourceDir, '..', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  })
  mainWindow = window
  configureAudioPermissions(window, rendererOrigin)
  window.once('ready-to-show', () => window.show())
  window.on('closed', () => { if (mainWindow === window) mainWindow = undefined })
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (sameOrigin(url, rendererOrigin)) return
    event.preventDefault()
    if (url.startsWith('https://')) void shell.openExternal(url)
  })
  await window.loadURL(process.env.TECHSPAR_RENDERER_URL || backendReady!.origin)
}

async function smokeTest(): Promise<void> {
  const response = await fetch(`${backendReady!.origin}/api/`, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`Desktop backend smoke failed with HTTP ${response.status}`)
  console.log(JSON.stringify({ event: 'techspar:desktop-smoke-ok', packaged: app.isPackaged, port: backendReady!.port, runtime: runtimeInfo() }))
}

async function boot(): Promise<void> {
  if (!singleInstance) return
  validateDesktopLaunchOverrides(app.isPackaged, process.env)
  await app.whenReady()
  const credentials = new OsProtectedCredentialStore(join(app.getPath('userData'), 'sync-credentials.dat'), {
    available: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(safeStorage.getSelectedStorageBackend())),
    encrypt: value => safeStorage.encryptString(value), decrypt: value => safeStorage.decryptString(Buffer.from(value)),
  })
  syncAuth = new NativeAuthHost(credentials, url => shell.openExternal(url))
  syncBridge = await startProtectedSidecarBridge(syncAuth)
  backend = new BackendSupervisor(await backendLaunch(), (message) => {
    if (quitting) return
    dialog.showErrorBox('TechSpar 服务意外退出', message)
    app.quit()
  })
  backendReady = await backend.start()
  rendererOrigin = process.env.TECHSPAR_RENDERER_URL || backendReady.origin
  if (smokeMode) { await smokeTest(); quitting = true; await backend.stop(); await syncBridge.stop(); app.exit(0); return }
  registerIpc()
  syncScheduler = new SyncScheduler(() => syncAuth!.identity(), new SyncSidecarClient(backendReady.origin, syncBridge.capability), state => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(DESKTOP_SYNC_CHANGED_CHANNEL, state)
  }, undefined, () => syncAuth!.workspaceInstance())
  syncScheduler.start()
  powerMonitor.on('resume', () => syncScheduler?.wake())
  await createWindow()
}

app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus() } })
app.on('activate', () => { if (backendReady && !smokeMode && !quitting) void createWindow() })
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('before-quit', (event) => {
  if (quitting || !backend) return
  event.preventDefault(); quitting = true
  syncScheduler?.stop()
  void Promise.all([backend.stop(), syncAuth?.cancel(), syncBridge?.stop()]).then(() => app.quit(), error => {
    dialog.showErrorBox('TechSpar 停止服务失败', error instanceof Error ? error.message : String(error)); app.quit()
  })
})

void boot().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error)
  dialog.showErrorBox('TechSpar 启动失败', message)
  app.exit(1)
})
