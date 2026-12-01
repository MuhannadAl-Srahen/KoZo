'use strict'

// The PowerShell that starts a game (ipc.js shellStart and the "Run as administrator"
// start). The file and folder go in as environment variables and are never pasted into the
// command: PowerShell ends a quoted text at ' and also at the curly ‘ ’ ‚ ‛, which game
// folder names (from downloads) can hold. With pasting, a folder named so could run any
// command when Play was pressed (proved on 2026-12-01 with a harmless marker file), and a
// plain "Assassin’s Creed" folder failed to start. Pure, checked in scripts/test-parsers.js.

function startScript({ holdMs = 0, elevated = false } = {}) {
  const hold = Math.max(0, Math.floor(Number(holdMs) || 0))
  return (
    `$ErrorActionPreference='Stop'; ` +
    `try { ` +
      `$p = Start-Process -FilePath $env:KOZO_FILE -WorkingDirectory $env:KOZO_CWD${elevated ? ' -Verb RunAs' : ''} -PassThru; ` +
      (hold > 0
        ? `if ($p) { Start-Sleep -Milliseconds ${hold}; ` +
          `if ($p.HasExited) { $c = ''; try { $c = $p.ExitCode } catch {}; [Console]::Out.WriteLine('KOZO_EXITED=' + $c); exit 0 } }; `
        : '') +
      `if ($p) { [Console]::Out.WriteLine('KOZO_PID=' + $p.Id) }; exit 0 ` +
    `} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`
  )
}

function startArgs(opts) {
  return ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', startScript(opts)]
}

function startEnv(file, cwd, base = process.env) {
  return { ...base, KOZO_FILE: String(file), KOZO_CWD: String(cwd) }
}

module.exports = { startScript, startArgs, startEnv }
