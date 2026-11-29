import { mkdir, writeFile } from 'node:fs/promises'

import { addBuildPlugin, addNitroPlugin, addTemplate, createResolver as createLocalResolver, defineNuxtModule, resolvePath } from '@nuxt/kit'
import type { ResourceMeta } from 'vue-bundle-renderer'
import type { NuxtConfig } from '@nuxt/schema'
import { dirname, join, relative } from 'pathe'
import { withoutLeadingSlash, withoutBase } from 'ufo'

import defu from 'defu'
import { createResolver, resolveProviders, defaultOptions, generateFontFace, getFamilyOverride } from 'fontless'
import type { FontFamilyUsage, FontlessOptions, ManualFontDetails, PreloadOption, ProviderFontDetails, Resolver } from 'fontless'
import type { ConsolaInstance } from 'consola'
import type { FontFaceData } from 'unifont'
import { createFontStorage } from './cache.ts'
import { FontFamilyInjectionPlugin } from './plugins/transform.ts'
import { resolveInlineFontURLs, setupPublicAssetStrategy } from './assets.ts'
import { selectFontsToPreload } from './preload.ts'
import { logger } from './logger.ts'
import { hasNitroServer } from './nitro.ts'
import type { ModuleHooks, ModuleOptions } from './types.ts'
import { setupDevtools } from './devtools.ts'
import { minifyCSS } from './minify.ts'
import { toUnifontProvider } from './utils.ts'
import { createNpmProviderOptions } from './providers/npm.ts'
import { ensureSubsetter } from './subset.ts'
import { setupLocalProvider } from './providers/local.ts'

// extractable

export type {
  FontFaceData,
  FontFaceMeta,
  FontStyles,
  InitializedProvider,
  ResolveFontOptions,
  ResolveFontResult,
  LocalFontSource,
  RemoteFontSource,
  // for backwards compatibility
  FontFaceData as NormalizedFontFaceData,
  ResolveFontOptions as ResolveFontFacesOptions,
} from 'unifont'

export type {
  FontFallback,
  FontFamilyManualOverride,
  FontFamilyOverrides,
  FontFamilyProviderOverride,
  FontFormat,
  FontProviderName,
  FontSource,
  ProviderFamilyOptions,
} from 'fontless'

export type { FontProvider, ModuleOptions, ResolvedFontDetails, ResolvedFontFile } from './types.ts'

function getRoutePreloadOptions(routeRules: NuxtConfig['routeRules']) {
  const options = new Map<string, PreloadOption>()
  for (const rule of Object.values(routeRules || {})) {
    for (const [family, preload] of Object.entries(rule?.fonts?.preload || {})) {
      if (preload !== undefined && !options.has(family)) {
        // The config type marks the array items of a route rule as optional.
        options.set(family, preload as PreloadOption)
      }
    }
  }
  return options
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: '@nuxt/fonts',
    configKey: 'fonts',
  },
  defaults: nuxt => defu(
    {
      npm: createNpmProviderOptions(nuxt.options.rootDir),
      devtools: true,
    },
    defaultOptions,
  ),
  async setup(options, nuxt) {
    // Skip when preparing
    if (nuxt.options._prepare) return

    options.defaults ||= {}
    options.defaults.weights ||= ['400 700']

    if (options.experimental?.processCSSVariables !== undefined) {
      logger.warn('`fonts.experimental.processCSSVariables` is deprecated. Use `fonts.processCSSVariables` instead.')
    }

    // A project that asks for subsetting should hear about a missing subsetter now, rather
    // than when the first font is emitted at the end of a build.
    if (options.defaults?.glyphs || options.defaults?.variableAxis || options.families?.some(family => family.glyphs || family.variableAxis)) {
      await ensureSubsetter(nuxt.options.rootDir)
    }

    if (options.providers?.local === undefined) {
      options.providers = { local: setupLocalProvider(nuxt, options.local), ...options.providers }
    }

    const _providers = resolveProviders(options.providers, { root: nuxt.options.rootDir, alias: nuxt.options.alias })

    const storage = createFontStorage(options.cache, nuxt.options.rootDir)

    // A missing font in a production build is worse than a failed build, but in dev we
    // keep going so a flaky provider does not block work.
    options.throwOnError ??= !nuxt.options.dev

    const { normalizeFontData, buildAssets, resolveFontDetails } = await setupPublicAssetStrategy(storage, options.assets, { throwOnError: options.throwOnError })
    const devtools = nuxt.options.dev && options.devtools ? await setupDevtools(nuxt) : undefined

    const reportedFonts = new Set<string>()
    async function exposeFont(font: ManualFontDetails | ProviderFontDetails) {
      devtools?.exposeFont(font)
      const details = resolveFontDetails(font)
      const key = JSON.stringify([details.fontFamily, details.fonts])
      if (!reportedFonts.has(key)) {
        reportedFonts.add(key)
        await nuxt.callHook('fonts:resolved', details)
      }
    }

    let resolveFontFaceWithOverride: Resolver
    let resolvePromise: Promise<Resolver>

    // Allow registering and disabling providers
    nuxt.hook('modules:done', async () => {
      const providers = await _providers
      await nuxt.callHook('fonts:providers', providers)
      for (const key in providers) {
        const provider = providers[key]
        if (provider && typeof provider === 'object') {
          providers[key] = toUnifontProvider(key, provider)
        }
      }

      const resolverLogger = devtools
        ? Object.assign(Object.create(logger), {
            warn: (message: unknown, ...args: unknown[]) => {
              logger.warn(message, ...args)
              devtools.exposeWarning(String(message))
            },
          })
        : logger
      resolvePromise = createResolver({ options: options as FontlessOptions, logger: resolverLogger as ConsolaInstance, providers, storage, exposeFont, normalizeFontData })
    })

    const fontMap = new Map<string, Set<string>>()
    const globalFontsToPreload = new Set<string>()
    const fontPreloads = new Map<string, Set<string>>()
    const routePreloadOptions = new Map<string, PreloadOption>()

    const resolveFontsToPreload = (fontFamily: string, fonts: FontFaceData[]) => {
      const override = getFamilyOverride(options.families, fontFamily)
      const preload = routePreloadOptions.get(fontFamily) ?? override?.preload ?? options.defaults?.preload
      const subsets = (override && 'subsets' in override ? override.subsets : undefined) ?? options.defaults?.subsets
      const glyphs = (override && 'glyphs' in override ? override.glyphs : undefined) ?? options.defaults?.glyphs
      const selected = selectFontsToPreload(preload, fontFamily, fonts, { subsets, glyphs: !!glyphs })

      const urls = fontPreloads.get(fontFamily) || new Set<string>()
      for (const font of selected) {
        const url = font.src.find(s => 'url' in s)?.url
        if (url) {
          urls.add(url)
        }
      }
      fontPreloads.set(fontFamily, urls)

      return selected
    }

    // Nuxt's `inlineStyles` only inlines component styles by default, so `@font-face`
    // rules that land in global stylesheets are served via `<link>` while the rest of the
    // page's styles are inlined. We render those rules in the document head instead, and
    // strip them from the bundled stylesheet.
    const globalStylesheets = new Set<string>()
    const hoistedFontFaces = new Set<string>()
    let clientEntry: string | undefined
    const nitroServer = hasNitroServer()

    // Nuxt inlines global stylesheets itself when `inlineStyles` is enabled for the client
    // entry, in which case their `@font-face` rules are already server-rendered.
    const hoistsFontFaces = () => {
      const inline = nuxt.options.features.inlineStyles
      if (nuxt.options.dev || inline === false || !nitroServer) {
        return false
      }
      return typeof inline === 'function' ? !clientEntry || !inline(clientEntry) : inline !== true
    }

    nuxt.hook('modules:done', async () => {
      for (const file of nuxt.options.css) {
        globalStylesheets.add(await resolvePath(file))
      }
    })

    if (!nuxt.options.dev && nuxt.options.features.inlineStyles !== false && nitroServer) {
      const { resolve } = createLocalResolver(import.meta.url)
      addNitroPlugin({
        nitro2: resolve('./runtime/nitro/inline-font-faces.nitro2'),
        nitro3: resolve('./runtime/nitro/inline-font-faces.nitro3'),
      })
      nuxt.hook('nitro:config', (config) => {
        config.virtual ||= {}
        config.virtual['#nuxt-fonts-inline'] = () => {
          const css = hoistsFontFaces() ? [...hoistedFontFaces].join('').replace(/\s*\n\s*/g, '') : ''
          return [
            `export const css = ${JSON.stringify(buildAssets ? resolveInlineFontURLs(css, buildAssets) : css)}`,
            `export const applyRuntimeBase = ${!!buildAssets}`,
          ].join('\n')
        }
      })
    }

    // Rendered by the server, as font URLs are only known once the client build has run.
    nuxt.hook('modules:done', () => {
      const routePreloads = getRoutePreloadOptions(nuxt.options.routeRules)
      for (const family of routePreloads.keys()) {
        if (getFamilyOverride(options.families, family)?.preload !== undefined) {
          logger.warn(`The font family \`${family}\` has a \`preload\` option and is named in a route rule. It is preloaded on the routes that match the rule, with the option the rule gives for it, and on no others.`)
        }
      }
      if (nuxt.options.dev || routePreloads.size === 0) {
        return
      }
      if (!nitroServer) {
        logger.warn('Font preloads in route rules need a Nitro server, so they are ignored with this server builder.')
        return
      }
      const { resolve } = createLocalResolver(import.meta.url)
      addNitroPlugin({
        nitro2: resolve('./runtime/nitro/preload-fonts.nitro2'),
        nitro3: resolve('./runtime/nitro/preload-fonts.nitro3'),
      })
      for (const [family, preload] of routePreloads) {
        routePreloadOptions.set(family, preload)
      }
    })
    nuxt.hook('nitro:config', (config) => {
      if (routePreloadOptions.size === 0) {
        return
      }
      config.virtual ||= {}
      config.virtual['#nuxt-fonts-preload'] = () => {
        const preloads: Record<string, string[]> = {}
        for (const family of routePreloadOptions.keys()) {
          const urls = resolvePreloadURLs(fontPreloads.get(family) || [])
          if (urls.length > 0) {
            preloads[family] = urls
          }
        }
        return `export const preloads = ${JSON.stringify(preloads)}`
      }
    })

    function resolvePreloadURLs(urls: Iterable<string>) {
      const base = nuxt.options.runtimeConfig.app.baseURL || nuxt.options.app.baseURL || '/'
      // The base URL is applied at runtime, where it can be overridden.
      return [...new Set([...urls].map(url => withoutBase(buildAssets?.publicURLs.get(url) ?? url, base)))]
    }

    const globalFamilies = new Set((options.families || []).map(family => family.name).filter(name => getFamilyOverride(options.families, name)?.global))

    async function generateGlobalCSS() {
      let css = ''
      const usages: FontFamilyUsage[] = []
      const names = new Set(options.families?.map(f => f.name))
      for (const name of names) {
        if (!getFamilyOverride(options.families, name)?.global) continue
        resolveFontFaceWithOverride ||= await resolvePromise
        const result = await resolveFontFaceWithOverride(name)
        const usage: FontFamilyUsage = { fontFamily: name, resolved: !!result?.fonts?.length, fallbacks: [], preloads: [] }
        usages.push(usage)
        if (!result?.fonts?.length) continue

        // Global fonts are injected outside of the CSS transform plugin, so they
        // never reach `fontMap`. Their preloads are attached to the entry chunk as
        // the global CSS is loaded on every route.
        for (const font of resolveFontsToPreload(name, result.fonts)) {
          const url = font.src.find(s => 'url' in s)?.url
          if (url) {
            globalFontsToPreload.add(url)
            usage.preloads.push(url)
          }
        }

        // Fallback metric faces are emitted by the CSS transform instead, as they are only
        // useful where the usage site can be rewritten to name them.
        for (const font of result.fonts) {
          const fontFace = generateFontFace(name, font)
          hoistedFontFaces.add(nuxt.options.dev ? fontFace : await minifyCSS(fontFace, 'nuxt-fonts-global.css'))
          css += fontFace + '\n'
        }
      }
      devtools?.exposeUsage(undefined, usages)
      return css
    }

    let globalCSS: Promise<string> | undefined
    function generateGlobalCSSOnce() {
      return globalCSS ??= generateGlobalCSS()
    }

    // Builders read `nuxt.options.css` when the build starts, so whether the stylesheet
    // will contain any rules is settled here, before that.
    nuxt.hook('ready', async () => {
      if (globalFamilies.size === 0 || !(await generateGlobalCSSOnce())) {
        return
      }

      if (nuxt.options.builder === '@nuxt/vite-builder') {
        nuxt.options.css.push('#build/nuxt-fonts-global.css')
        addTemplate({
          filename: 'nuxt-fonts-global.css',
          // Seemingly necessary to allow vite to process file 🤔
          write: true,
          getContents: generateGlobalCSSOnce,
        })
      }
      else {
        // Nuxt's virtual module layer hands webpack and rspack a JavaScript module for a
        // `.css` request, so the stylesheet is written to disk for them instead.
        const file = join(nuxt.options.buildDir, 'nuxt-fonts-global.css')
        nuxt.options.css.push(file)
        nuxt.hook('build:before', async () => {
          await mkdir(dirname(file), { recursive: true })
          await writeFile(file, await generateGlobalCSSOnce(), 'utf8')
        })
      }
    })

    let viteEntry: string | undefined
    nuxt.hook('vite:extend', (ctx) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      clientEntry = (ctx as any).entry
      viteEntry = relative(ctx.config.root || nuxt.options.srcDir, clientEntry!)
    })
    nuxt.hook('build:manifest', (manifest) => {
      const unprocessedPreloads = new Set([...fontMap.keys()])
      const unrestrictedURLs = new Set([...fontPreloads].flatMap(([family, urls]) => routePreloadOptions.has(family) ? [] : [...urls]))
      const routePreloadURLs = new Set([...routePreloadOptions.keys()].flatMap(family => [...fontPreloads.get(family) || []]).filter(url => !unrestrictedURLs.has(url)))
      function addPreloadLinks(chunk: ResourceMeta, urls: Set<string>, id?: string) {
        chunk.assets ||= []
        if (id) {
          unprocessedPreloads.delete(id)
        }
        for (const _url of urls) {
          if (routePreloadURLs.has(_url)) {
            continue
          }
          const url = buildAssets?.publicURLs.get(_url) ?? _url
          if (!chunk.assets.includes(url)) {
            chunk.assets.push(url)
          }
          if (!manifest[url]) {
            manifest[url] = {
              file: relative(nuxt.options.app.buildAssetsDir, url),
              resourceType: 'font',
              preload: true,
            }
          }
        }
      }

      // CSS files in bundle
      let entry: ResourceMeta | undefined
      for (const chunk of Object.values(manifest)) {
        if (chunk.isEntry && chunk.src === viteEntry) {
          entry = chunk
        }
        if (!chunk.css || chunk.css.length === 0) continue
        for (const css of chunk.css) {
          const assetName = withoutLeadingSlash(join(nuxt.options.app.buildAssetsDir, css))
          if (fontMap.has(assetName)) {
            addPreloadLinks(chunk, fontMap.get(assetName)!, assetName)
          }
        }
      }

      // Source files in bundle
      for (const [id, urls] of fontMap) {
        const path = relative(nuxt.options.srcDir, id)
        // Style blocks are keyed by their module id, which carries a query
        // (`?vue&type=style&index=0&lang.css`, plus `?inline&used` when inlining
        // styles); the manifest is keyed by the component that owns them.
        const chunk = manifest[path] || manifest[path.replace(/\?.*$/, '')]
        if (!chunk) continue

        addPreloadLinks(chunk, urls, id)
      }

      if (entry) {
        addPreloadLinks(entry, new Set([...globalFontsToPreload, ...[...unprocessedPreloads].flatMap(v => [...fontMap.get(v) || []])]))
      }
      else if (globalFontsToPreload.size > 0 || unprocessedPreloads.size > 0) {
        logger.debug('Could not find the entry chunk in the build manifest, so some fonts will not be preloaded.')
      }
    })

    addBuildPlugin(FontFamilyInjectionPlugin({
      dev: nuxt.options.dev,
      buildAssets,
      hoistsFontFaces,
      hoistedFontFaces,
      isGlobalStylesheet: id => globalStylesheets.has(id),
      fontsToPreload: fontMap,
      processCSSVariables: options.experimental?.processCSSVariables ?? options.processCSSVariables,
      selectFontsToPreload: resolveFontsToPreload,
      exposeUsage: devtools?.exposeUsage,
      globalFamilies,
      async resolveFontFace(fontFamily, fallbackOptions) {
        // Declarations in bundled stylesheets may already have been transformed.
        if (fallbackOptions?.fallbacks.some(fallback => fallback.startsWith(`${fontFamily} Fallback: `))) {
          return
        }

        resolveFontFaceWithOverride ||= await resolvePromise
        const result = await resolveFontFaceWithOverride(fontFamily, undefined, fallbackOptions)

        if (result && getFamilyOverride(options.families, fontFamily)?.global) {
          // The `@font-face` and preload hints come from the global stylesheet.
          return { ...result, fallbacksOnly: true }
        }

        return result
      },
    }))
  },
})

declare module '@nuxt/schema' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface NuxtHooks extends ModuleHooks {}

  interface RouteRuleConfigExtensions {
    /** Font families to preload on the routes matching the rule, each with the faces to preload. */
    fonts?: {
      preload?: Record<string, PreloadOption>
    }
  }
}
