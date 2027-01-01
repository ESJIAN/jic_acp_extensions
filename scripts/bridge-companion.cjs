// The watcher's private pipe closes even if PowerShell is forcibly terminated.
// Invoke the CLI's shutdown handler (Windows cannot deliver SIGTERM directly).
process.stdin.on('end', () => {
  setTimeout(() => process.exit(1), 5000).unref();
  if (!process.emit('SIGTERM')) process.exit(0);
});
process.stdin.resume();
