import { fileURLToPath } from 'node:url'

import type { Nuxt } from '@nuxt/schema'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setupDevtools } from '../src/devtools.ts'
import { logger } from '../src/logger.ts'

const resolution = vi.hoisted(() => ({ devframe: 'installed' as 'installed' | 'missing' | 'broken' }))
const brokenDevframe = fileURLToPath(new URL('./fixtures/devframe-broken/initiate.mjs', import.meta.url))

vi.mock('exsolve', async (importOriginal) => {
  const exsolve = await importOriginal<typeof import('exsolve')>()
  return {
    ...exsolve,
    resolveModulePath: ((id: string, options: Parameters<typeof exsolve.resolveModulePath>[1]) => {
      if (id.startsWith('devframe') && resolution.devframe !== 'installed') {
        return resolution.devframe === 'broken' ? brokenDevframe : undefined
      }
      return exsolve.resolveModulePath(id, options)
    }) as typeof exsolve.resolveModulePath,
  }
})

type Handler = (...args: any[]) => unknown

function createNuxt(options: { viteDevtools?: boolean } = {}) {
  const hooks: Record<string, Handler[]> = {}
  const nuxt = {
    options: { rootDir: process.cwd(), app: { baseURL: '/' } },
    hook: (name: string, fn: Handler) => {
      (hooks[name] ??= []).push(fn)
    },
    ...(options.viteDevtools ? { devtools: { devtoolsKit: {} } } : {}),
  } as unknown as Nuxt
  async function callHook(name: string, ...args: unknown[]) {
    for (const fn of hooks[name] || []) {
      await fn(...args)
    }
  }
  return { nuxt, callHook }
}

async function startLegacyDevtools(nuxt: Nuxt, callHook: (name: string, ...args: unknown[]) => Promise<void>) {
  await setupDevtools(nuxt)
  await callHook('devtools:initialized')
  const tabs: { name: string }[] = []
  await callHook('devtools:customTabs', tabs)
  const middlewares: string[] = []
  const server = { middlewares: { use: (base: string) => middlewares.push(base) } }
  await callHook('vite:serverCreated', server, { isClient: true })
  return { tabs, middlewares }
}

describe('devtools', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resolution.devframe = 'installed'
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
  })

  it('adds the DevTools v3 tab when devframe is installed', async () => {
    const { nuxt, callHook } = createNuxt()
    const { tabs, middlewares } = await startLegacyDevtools(nuxt, callHook)

    expect(tabs.map(tab => tab.name)).toEqual(['nuxt-fonts'])
    expect(middlewares).toEqual(['/__nuxt-fonts/'])
    expect(warn).not.toHaveBeenCalled()
    await callHook('close')
  })

  it('skips the DevTools v3 tab with one warning when devframe is not installed', async () => {
    resolution.devframe = 'missing'
    const { nuxt, callHook } = createNuxt()
    const { tabs, middlewares } = await startLegacyDevtools(nuxt, callHook)

    // A restarted Vite server must not warn again
    await callHook('vite:serverCreated', { middlewares: { use: () => middlewares.push('again') } }, { isClient: true })

    expect(tabs).toEqual([])
    expect(middlewares).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain('`devframe`')
  })

  it('shows no tab and keeps the dev server running when devframe is installed but cannot load', async () => {
    resolution.devframe = 'broken'
    const { nuxt, callHook } = createNuxt()
    const { tabs, middlewares } = await startLegacyDevtools(nuxt, callHook)

    // A restarted Vite server, or DevTools refreshing its tabs, does not try again
    await callHook('vite:serverCreated', { middlewares: { use: () => middlewares.push('again') } }, { isClient: true })
    await callHook('devtools:customTabs', tabs)

    // No tab pointing at a middleware that was never mounted
    expect(tabs).toEqual([])
    expect(middlewares).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain('could not load `devframe`')
    expect(String(warn.mock.calls[0]![1])).toContain('does not provide an export named \'H3\'')
  })

  it('does not need devframe with DevTools v4', async () => {
    resolution.devframe = 'missing'
    const { nuxt, callHook } = createNuxt({ viteDevtools: true })
    await setupDevtools(nuxt)

    const install = vi.fn()
    await callHook('devtools:ready', { install })
    await callHook('devtools:initialized')
    const tabs: unknown[] = []
    await callHook('devtools:customTabs', tabs)
    const use = vi.fn()
    await callHook('vite:serverCreated', { middlewares: { use } }, { isClient: true })

    expect(install).toHaveBeenCalledTimes(1)
    expect(tabs).toEqual([])
    expect(use).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })
})
