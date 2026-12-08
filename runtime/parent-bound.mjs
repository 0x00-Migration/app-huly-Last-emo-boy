import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'

// Debian and Ubuntu ship setpriv and flock in /usr/bin; Nix-based systems such as Dopame OS have them
// only on PATH (/run/current-system/sw/bin). Prefer /usr/bin, then PATH, then the Nix system profile.
const tools = new Map()
export function systemTool(name) {
  if (!tools.has(name)) {
    const dirs = ['/usr/bin', '/bin', ...(process.env.PATH ?? '').split(delimiter), '/run/current-system/sw/bin']
    let found = join('/usr/bin', name)
    for (const dir of dirs) {
      if (!dir.startsWith('/')) continue
      try { accessSync(join(dir, name), constants.X_OK); found = join(dir, name); break } catch {}
    }
    tools.set(name, found)
  }
  return tools.get(name)
}

// Arming PDEATHSIG is not retroactive: the supervisor may have died just before setpriv ran.
// Check the expected parent *after* arming, then replace the guard without forking a service.
export function parentBound(command, args, signalName) {
  if (process.platform !== 'linux') return [command, args]
  return [systemTool('setpriv'), ['--pdeathsig', signalName, '--', '/bin/sh', '-c',
    '[ "$PPID" = "$1" ] || exit 1; shift; exec "$@"', 'huly-parent', String(process.pid), command, ...args]]
}
