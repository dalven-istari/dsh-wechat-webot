import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')
const excludedDirs = new Set(['node_modules', '.git', 'dist'])

function buildForbiddenTokens(): string[] {
  const w = 'wechat' + '-' + 'webot' + '-'
  return [
    w + 'service',
    w + 'relay',
    w + 'admin',
    w + 'slim' + '-' + 'client',
    w + 'deployment',
    w + 'portal',
    w + 'dashboard',
    w + 'tests',
    'inner' + 'api',
    'admin' + 'api',
    'matrix' + '.' + 'wechat',
    'wechat' + 'webot' + '.' + 'dev',
    'webot' + '.' + 'localhost',
    'code' + '.' + 'qiming' + '.' + 'cloud',
    'MANAGED' + '_' + 'API' + '_' + 'KEY',
    'X-Webot' + '-' + 'Cloud-Call',
    'webot' + '-' + 'message' + '-' + 'store',
    'SQL' + 'Cipher',
    '/' + 'Users' + '/' + 'mick' + 'emin',
  ]
}

function collectFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (excludedDirs.has(entry)) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      collectFiles(full, acc)
    } else if (st.isFile()) {
      acc.push(full)
    }
  }
  return acc
}

describe('strict third-party repository isolation', () => {
  it('contains zero forbidden internal tokens across all repository files', () => {
    const forbidden = buildForbiddenTokens()
    const files = collectFiles(repoRoot)
    const hits: string[] = []

    for (const file of files) {
      const rel = relative(repoRoot, file)
      const content = readFileSync(file, 'utf8').toLowerCase()
      for (const token of forbidden) {
        if (content.includes(token.toLowerCase())) {
          hits.push(`${rel} matched forbidden token [${token}]`)
        }
      }
    }

    expect(hits).toEqual([])
  })
})
