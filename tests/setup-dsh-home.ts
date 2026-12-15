import { afterAll, beforeAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let isolatedHome: string | null = null
let originalDshHome: string | undefined

beforeAll(() => {
  originalDshHome = process.env.DSH_HOME
  isolatedHome = mkdtempSync(path.join(os.tmpdir(), 'dsh-code-index-test-home-'))
  process.env.DSH_HOME = isolatedHome
})

afterAll(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  if (isolatedHome) {
    rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    isolatedHome = null
  }
})
