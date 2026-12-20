import { execFile, spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

function cliEnv() {
  const home = process.env.HOME || ''
  const extra = [
    home && join(home, '.local', 'bin'),
    home && join(home, '.libtv'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean)
  return {
    ...process.env,
    PATH: [...extra, process.env.PATH || ''].filter(Boolean).join(':'),
  }
}

function firstExecutable(candidates, fallback) {
  for (const path of candidates) {
    if (!path) continue
    try {
      accessSync(path, constants.X_OK)
      return path
    } catch {}
  }
  return fallback
}

function resolveBin(name) {
  const home = process.env.HOME || ''
  if (name === 'codex') {
    if (process.env.CODEX_BIN?.trim()) return process.env.CODEX_BIN.trim()
    return firstExecutable([
      home && join(home, '.local', 'bin', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
    ], 'codex')
  }
  if (name === 'agy' || name === 'gemini') {
    if (process.env.AGY_BIN?.trim()) return process.env.AGY_BIN.trim()
    return firstExecutable([
      home && join(home, '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    ], 'agy')
  }
  return name
}

function spawnWithStdin(bin, args, input, { timeout = 120000, cwd = tmpdir() } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: cliEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      child.kill('SIGTERM')
      reject(new Error(`${bin} 执行超时`))
    }, timeout)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', err => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', code => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || stdout.trim().slice(-200) || `CLI 退出码 ${code}`))
    })
    child.stdin.end(input)
  })
}

export async function checkLocalCli(kind) {
  const isAgy = kind === 'antigravity-cli' || kind === 'gemini-cli'
  const bin = isAgy ? resolveBin('agy') : resolveBin('codex')
  try {
    const { stdout } = await runFile(bin, ['--version'], { encoding: 'utf8', timeout: 8000, env: cliEnv() })
    const ver = stdout.trim() || 'installed'
    if (isAgy) {
      const login = await runFile(bin, ['login', '--status'], { encoding: 'utf8', timeout: 8000, env: cliEnv() }).catch(() => null)
      if (!login) return { installed: false, version: '', bin }
      const who = (login.stdout || '').trim()
      return { installed: true, version: who ? `v${ver} · ${who}` : `v${ver}`, bin }
    }
    return { installed: true, version: ver, bin }
  } catch {
    return { installed: false, version: '', bin }
  }
}

export async function runCodexCli({ system = '', prompt, model = '', timeout = 120000 }) {
  const bin = resolveBin('codex')
  const workDir = await mkdtemp(join(tmpdir(), 'workbench-codex-'))
  const outFile = join(workDir, 'reply.txt')
  try {
    const fullPrompt = system ? `${system}\n\n---\n\n${prompt}` : prompt
    const args = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '-s', 'read-only',
      '-c', 'approval_policy="never"',
      ...(model && model !== 'default' ? ['-m', model] : []),
      '-o', outFile,
      '-',
    ]
    await spawnWithStdin(bin, args, fullPrompt, { timeout, cwd: workDir })
    const text = (await readFile(outFile, 'utf8').catch(() => '')).trim()
    if (!text) throw new Error('Codex CLI 未返回正文')
    return text
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function runAntigravityCli({ system = '', prompt, model = '', timeout = 140000 }) {
  const bin = resolveBin('agy')
  const workDir = await mkdtemp(join(tmpdir(), 'workbench-agy-'))
  try {
    const fullPrompt = system ? `${system}\n\n---\n\n${prompt}` : prompt
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--disable-slash-commands',
      '--sandbox',
      '--settings', '{"agentMode":"auto"}',
      '--print-timeout', `${Math.max(20, Math.floor(timeout / 1000))}s`,
      ...(model && model !== 'default' ? ['--model', model] : []),
    ]
    const inputLine = JSON.stringify({ event: 'user', message: { content: fullPrompt } }) + '\n'
    const { stdout } = await spawnWithStdin(bin, args, inputLine, { timeout, cwd: workDir })
    let reply = ''
    let deltas = ''
    let streamError = ''
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line.startsWith('{')) continue
      let evt
      try { evt = JSON.parse(line) } catch { continue }
      if (evt.event === 'step_update' && typeof evt.step_update?.text_delta === 'string') {
        deltas += evt.step_update.text_delta
      } else if (evt.event === 'result' && evt.result) {
        if (typeof evt.result.response === 'string' && evt.result.response) reply = evt.result.response
        if (typeof evt.result.error === 'string' && evt.result.error) streamError = evt.result.error
      }
    }
    const text = (reply || deltas).trim()
    if (streamError) throw new Error(streamError)
    if (!text) throw new Error('Antigravity CLI 未返回正文')
    return text
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

export const runGeminiCli = runAntigravityCli
