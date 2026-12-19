/**
 * Generic local application resolution/launch helpers for OPEN_APP.
 *
 * Resolution is deterministic and read-only (explicit path, PATH scan, Windows App Paths
 * registry); launching uses child_process.spawn without a shell so app names cannot inject
 * commands. Tests inject a fake AppLauncher through session options.
 *
 * @module @deepseek-ai/dsh-realtime-agent/app-launcher
 */
import { spawn, execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join } from 'node:path'

/** Resolved launch target for an application name. */
export interface AppLaunchTarget {
  readonly name: string
  readonly exePath: string
  readonly args: readonly string[]
}

/** Resolved application launch capability (injectable for tests). */
export interface AppLauncher {
  resolve(name: string): Promise<AppLaunchTarget | undefined>
  launch(target: AppLaunchTarget): Promise<{ readonly ok: boolean; readonly error?: string }>
}

function isExecutableFile(path: string): boolean {
  try {
    const stats = statSync(path)
    return stats.isFile()
  } catch {
    return false
  }
}

function queryAppPathsRegistry(name: string): Promise<string | undefined> {
  if (process.platform !== 'win32') return Promise.resolve(undefined)
  const executable = extname(name).toLowerCase() === '.exe' ? name : `${name}.exe`
  const key = `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executable}`
  return new Promise(resolvePromise => {
    execFile('reg.exe', ['query', key, '/ve'], { windowsHide: true, timeout: 2500 }, (error, stdout) => {
      if (error !== null || typeof stdout !== 'string') {
        resolvePromise(undefined)
        return
      }
      for (const line of stdout.split(/\r?\n/)) {
        const match = /REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line.trim())
        if (match === null) continue
        const candidate = match[1]!.trim().replace(/^"|"$/g, '')
        if (candidate.length > 0 && existsSync(candidate)) {
          resolvePromise(candidate)
          return
        }
      }
      resolvePromise(undefined)
    })
  })
}

/** Default launcher: resolve from path/PATH/App Paths, launch detached without a shell. */
export class DefaultAppLauncher implements AppLauncher {
  /** Resolve an explicit path, PATH executable, or Windows App Paths entry. */
  async resolve(rawName: string): Promise<AppLaunchTarget | undefined> {
    const name = rawName.trim().replace(/^"|"$/g, '')
    if (name.length === 0) return undefined
    const names = extname(name).length > 0 ? [name] : [name, `${name}.exe`]
    if (isAbsolute(name) || name.includes('\\') || name.includes('/')) {
      for (const candidate of names) {
        if (isExecutableFile(candidate)) return { name, exePath: candidate, args: [] }
      }
      return undefined
    }
    const pathEntries = (process.env['PATH'] ?? '').split(delimiter).filter(entry => entry.length > 0)
    for (const directory of pathEntries) {
      for (const candidateName of names) {
        const candidate = join(directory, candidateName)
        if (isExecutableFile(candidate)) return { name, exePath: candidate, args: [] }
      }
    }
    const fromRegistry = await queryAppPathsRegistry(name)
    if (fromRegistry !== undefined) return { name, exePath: fromRegistry, args: [] }
    return undefined
  }

  /** Launch a resolved executable detached without a shell. */
  async launch(target: AppLaunchTarget): Promise<{ readonly ok: boolean; readonly error?: string }> {
    if (!isExecutableFile(target.exePath)) return { ok: false, error: 'APP_EXECUTABLE_MISSING' }
    return new Promise(resolvePromise => {
      try {
        const child = spawn(target.exePath, [...target.args], { detached: true, stdio: 'ignore', windowsHide: false })
        let settled = false
        const finish = (result: { readonly ok: boolean; readonly error?: string }): void => {
          if (settled) return
          settled = true
          resolvePromise(result)
        }
        child.once('error', (error: Error) => finish({ ok: false, error: `APP_LAUNCH_FAILED:${error.message}` }))
        child.once('spawn', () => {
          child.unref()
          finish({ ok: true })
        })
        setTimeout(() => finish({ ok: true }), 1500).unref?.()
      } catch (error: unknown) {
        resolvePromise({ ok: false, error: `APP_LAUNCH_FAILED:${error instanceof Error ? error.message : String(error)}` })
      }
    })
  }
}
