export function validateDesktopLaunchOverrides(packaged: boolean, env: NodeJS.ProcessEnv): void {
  if (packaged && ['TECHSPAR_RENDERER_URL', 'TECHSPAR_PROJECT_ROOT', 'TECHSPAR_BUN_EXECUTABLE', 'TECHSPAR_DESKTOP_API_PORT'].some(name => Boolean(env[name])))
    throw new Error('正式桌面包拒绝开发页面、后端路径和端口覆盖；请使用包内资源启动')
}
