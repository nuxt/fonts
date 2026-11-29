import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runWithNuxtContext } from '@nuxt/kit'
import type { Nuxt } from '@nuxt/schema'
import type { NormalizeFontDataContext } from 'fontless'

import { setupPublicAssetStrategy, whenFontDownloadsSettled } from '../src/assets.ts'
import type { ModuleOptions } from '../src/types.ts'

interface StrategyOptions {
  builder?: string
  dev?: boolean
  assets?: ModuleOptions['assets']
  nitroMajor?: 2 | 3
  routeRules?: Nuxt['options']['routeRules']
}

const storage: {
  getItemRaw: () => Promise<null>
  setItemRaw: (key: string, ...args: never[]) => Promise<void>
} = {
  getItemRaw: async () => null,
  setItemRaw: async () => {},
}

async function resolveStrategy({ builder = '@nuxt/vite-builder', dev = false, assets, nitroMajor, routeRules }: StrategyOptions = {}) {
  const handlers = new Map<string, ((...args: never[]) => unknown)[]>()
  const nuxt = {
    hook: (name: string, handler: (...args: never[]) => unknown) => {
      handlers.set(name, [...handlers.get(name) || [], handler])
    },
    callHook: async (name: string, ...args: never[]) => {
      for (const handler of handlers.get(name) || []) {
        await handler(...args)
      }
    },
    options: {
      dev,
      builder,
      rootDir: process.cwd(),
      buildDir: `${process.cwd()}/node_modules/.cache/test-asset-strategy`,
      app: { baseURL: '/', buildAssetsDir: '/_nuxt/' },
      runtimeConfig: { app: {} },
      devServerHandlers: [],
      routeRules,
      _nitroMajor: nitroMajor,
      nitro: {},
      vite: {},
    },
  } as unknown as Nuxt

  let context: NormalizeFontDataContext | undefined
  nuxt.hook('fonts:public-asset-context', (ctx) => {
    context = ctx
  })

  const strategy = await runWithNuxtContext(nuxt, () => setupPublicAssetStrategy(storage as never, assets))
  await nuxt.callHook('modules:done')

  return { ...strategy, context: context!, nuxt }
}

const fontURL = new URL('../playgrounds/basic/public/custom-font.woff2', import.meta.url).href

describe('asset strategy', () => {
  it('emits fonts as build assets under `buildAssetsDir` with vite', async () => {
    const { context, buildAssets, nuxt } = await resolveStrategy()

    expect(context.assetsBaseURL).toBe('/_nuxt/fonts')
    expect(context.resolveAssetURL).toBeTypeOf('function')
    expect(buildAssets?.fileName('font.woff2')).toBe('_nuxt/fonts/font.woff2')
    expect(nuxt.options.nitro.publicAssets?.[0]?.baseURL).toBe('/_nuxt/fonts')
  })

  it('resolves `assets.prefix` relative to `buildAssetsDir` with vite', async () => {
    const { context } = await resolveStrategy({ assets: { prefix: '/my-fonts' } })

    expect(context.assetsBaseURL).toBe('/_nuxt/my-fonts')
  })

  it('serves fonts from a public path with builders that cannot emit build assets', async () => {
    for (const builder of ['@nuxt/webpack-builder', '@nuxt/rspack-builder']) {
      const { context, buildAssets, nuxt } = await resolveStrategy({ builder })

      expect.soft(context.assetsBaseURL).toBe('/_fonts')
      expect.soft(context.resolveAssetURL).toBeUndefined()
      expect.soft(buildAssets).toBeUndefined()
      expect.soft(nuxt.options.nitro.publicAssets?.[0]?.baseURL).toBe('/_fonts')
    }
  })

  it('keeps `assets.prefix` a public path with builders that cannot emit build assets', async () => {
    const { context } = await resolveStrategy({ builder: '@nuxt/webpack-builder', assets: { prefix: '/my-fonts' } })

    expect(context.assetsBaseURL).toBe('/my-fonts')
  })

  it('downloads rendered fonts into the public asset directory in development', async () => {
    // Nitro serves this directory as a public asset directory, which works whichever process
    // the dev server runs in; an inline dev handler is dropped on Nitro v3, which runs the
    // dev server in a worker that cannot read the module's state.
    for (const nitroMajor of [2, 3] as const) {
      const { context, nuxt } = await resolveStrategy({ dev: true, nitroMajor })
      const cacheDir = join(nuxt.options.buildDir, 'cache', 'fonts')
      const file = join(cacheDir, `custom-${nitroMajor}.woff2`)
      context.renderedFontURLs.set(`custom-${nitroMajor}.woff2`, { url: fontURL })

      for (let attempt = 0; attempt < 100 && !existsSync(file); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      expect.soft(nuxt.options.devServerHandlers).toHaveLength(0)
      expect.soft(nuxt.options.nitro.publicAssets?.[0]?.baseURL).toBe('/_fonts')
      expect.soft(existsSync(file)).toBe(true)
      await rm(file, { force: true })
    }
  })

  it('keeps downloading later fonts after a failed pass in development', async () => {
    const { context, nuxt } = await resolveStrategy({ dev: true })
    const cacheDir = join(nuxt.options.buildDir, 'cache', 'fonts')
    const failed = join(cacheDir, 'failed.woff2')
    const later = join(cacheDir, 'later.woff2')
    const setItemRaw = storage.setItemRaw

    // the first pass rejects while caching the font, after the font itself was read
    storage.setItemRaw = async () => {
      storage.setItemRaw = setItemRaw
      throw new Error('storage unavailable')
    }
    try {
      context.renderedFontURLs.set('failed.woff2', { url: fontURL })
      context.renderedFontURLs.set('later.woff2', { url: fontURL })

      for (let attempt = 0; attempt < 100 && !existsSync(later); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      // the failed font is retried by the next pass, and the next pass still runs
      expect.soft(existsSync(later)).toBe(true)
    }
    finally {
      storage.setItemRaw = setItemRaw
      await rm(failed, { force: true })
      await rm(later, { force: true })
    }
  })

  it('writes the other fonts when one font fails with `throwOnError` set', async () => {
    const { context, nuxt } = await resolveStrategy({ dev: true })
    const cacheDir = join(nuxt.options.buildDir, 'cache', 'fonts')
    const broken = join(cacheDir, 'broken.woff2')
    const valid = join(cacheDir, 'valid.woff2')
    const setItemRaw = storage.setItemRaw

    // the same font fails on every pass, while the later one is fine
    storage.setItemRaw = async (key: string, ...args: never[]) => {
      if (key.includes('broken')) {
        throw new Error('storage unavailable')
      }
      return setItemRaw(key, ...args)
    }
    try {
      context.renderedFontURLs.set('broken.woff2', { url: fontURL })
      context.renderedFontURLs.set('valid.woff2', { url: fontURL })

      for (let attempt = 0; attempt < 100 && !existsSync(valid); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      // `throwOnError` still rejects the pass (logged in development), but only after
      // every other font was written
      expect.soft(existsSync(valid)).toBe(true)
      expect.soft(existsSync(broken)).toBe(false)
    }
    finally {
      storage.setItemRaw = setItemRaw
      await rm(broken, { force: true })
      await rm(valid, { force: true })
    }
  })

  it('resolves `whenFontDownloadsSettled` once a rendered font is written', async () => {
    const { context, nuxt } = await resolveStrategy({ dev: true })
    const file = join(nuxt.options.buildDir, 'cache', 'fonts', 'awaited.woff2')

    context.renderedFontURLs.set('awaited.woff2', { url: fontURL })
    // the CSS that points at the font awaits this, so the first request cannot race the write
    await whenFontDownloadsSettled()

    expect(existsSync(file)).toBe(true)
    await rm(file, { force: true })
  })

  it('serves fonts from a public path in development', async () => {
    const { context, buildAssets } = await resolveStrategy({ dev: true })

    expect(context.assetsBaseURL).toBe('/_fonts')
    expect(context.resolveAssetURL).toBeUndefined()
    expect(buildAssets).toBeUndefined()
  })

  it('merges the development cache rule into user route rules for the fonts path', async () => {
    const { nuxt } = await resolveStrategy({
      dev: true,
      routeRules: { '/_fonts/**': { headers: { 'x-test': '1' } } },
    })

    expect(nuxt.options.routeRules?.['/_fonts/**']).toEqual({
      headers: { 'x-test': '1' },
      cache: { maxAge: 60 * 60 * 24 * 365 },
    })
  })
})
