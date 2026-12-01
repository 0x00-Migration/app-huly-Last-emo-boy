// Arming PDEATHSIG is not retroactive: the supervisor may have died just before setpriv ran.
// Check the expected parent *after* arming, then replace the guard without forking a service.
export function parentBound(command, args, signalName) {
  if (process.platform !== 'linux') return [command, args]
  return ['/usr/bin/setpriv', ['--pdeathsig', signalName, '--', '/bin/sh', '-c',
    '[ "$PPID" = "$1" ] || exit 1; shift; exec "$@"', 'huly-parent', String(process.pid), command, ...args]]
}
