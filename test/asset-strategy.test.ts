import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runWithNuxtContext } from '@nuxt/kit'
import type { Nuxt } from '@nuxt/schema'
import type { NormalizeFontDataContext } from 'fontless'

import { setupPublicAssetStrategy } from '../src/assets.ts'
import type { ModuleOptions } from '../src/types.ts'

interface StrategyOptions {
  builder?: string
  dev?: boolean
  assets?: ModuleOptions['assets']
  nitroMajor?: 2 | 3
  routeRules?: Nuxt['options']['routeRules']
}

const storage = {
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
