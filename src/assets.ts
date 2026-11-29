import fsp from 'node:fs/promises'
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { fileURLToPath } from 'node:url'
import { styleText } from 'node:util'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { addVitePlugin, extendRouteRules, useNuxt } from '@nuxt/kit'
import type { NitroConfig } from '@nuxt/schema'
import { createEvent, createError, sendWebResponse, toWebRequest } from 'h3'
import { defu } from 'defu'
import type { ViteDevServer } from 'vite'
import { decodePath, hasProtocol, joinURL, parseURL, withoutBase, withoutLeadingSlash } from 'ufo'
import { isAbsolute, join, relative } from 'pathe'

import { normalizeFontData } from 'fontless'
import type { ManualFontDetails, NormalizeFontDataContext, ProviderFontDetails, RenderedFont } from 'fontless'
import type { FontStorage } from './cache.ts'
import { downloadFont } from './download.ts'
import { assertSubsetter, subsetFont } from './subset.ts'
import { logger } from './logger.ts'
import { hasNitroServer, onPublicAssetDirs } from './nitro.ts'
import type { ModuleOptions, ResolvedFontDetails, ResolvedFontFile } from './types.ts'
import { ROOT_RELATIVE_URL_RE } from './runtime/shared/urls.ts'

interface PublicAssetStrategyOptions {
  /** Whether a font that cannot be downloaded should fail the build. */
  throwOnError?: boolean
}

/** Hands a font file to Vite's asset pipeline, returning a placeholder Vite rewrites into a URL. */
export const assetEmitter = new AsyncLocalStorage<(file: string) => string>()

let pendingFontDownloads: Promise<unknown> = Promise.resolve()

/** Resolves once the fonts rendered so far have been written to the cache directory. */
export function whenFontDownloadsSettled() {
  return pendingFontDownloads
}

export interface BuildAssetStrategy {
  /** The bundle file name a font file is emitted as, relative to the client output root. */
  fileName: (file: string) => string
  /** The bundle file names of the font files rendered so far in the current build. */
  emitted: Set<string>
  /**
   * The path each generated font URL is served from, keyed by the URL embedded in CSS.
   *
   * Vite rewrites asset placeholders only within the bundle, so preload links are resolved here.
   */
  publicURLs: Map<string, string>
  /** The bundle file name each emitted asset placeholder stands for. */
  placeholders: Map<string, string>
  /**
   * Read the emitted font files that could be downloaded, by file name. Only provided when
   * the client bundle carries the font files, as no Nitro build copies them into the output.
   */
  readFonts?: () => Promise<Map<string, Buffer>>
}

const VITE_ASSET_RE = /__VITE_ASSET__[\w$-]+__/g

/**
 * Resolve the font URLs of `@font-face` rules rendered in the document head, which never
 * pass through the bundle, to root-relative paths. The base URL is applied at runtime.
 */
export function resolveInlineFontURLs(css: string, { placeholders, publicURLs }: Pick<BuildAssetStrategy, 'placeholders' | 'publicURLs'>) {
  return css
    .replace(ROOT_RELATIVE_URL_RE, (_, quote: string, url: string) => `url(${quote}${publicURLs.get(url) ?? url}${quote})`)
    .replace(VITE_ASSET_RE, placeholder => resolvePlaceholder(placeholder, '/', placeholders))
}

function resolvePlaceholder(url: string, base: string, placeholders: Map<string, string>) {
  const fileName = placeholders.get(url)
  return fileName ? joinURL(base, fileName) : url
}

// TODO: replace this with nuxt/assets when it is released
export async function setupPublicAssetStrategy(storage: FontStorage, options: ModuleOptions['assets'] = {}, { throwOnError = true }: PublicAssetStrategyOptions = {}) {
  const nuxt = useNuxt()

  const buildAssets = !nuxt.options.dev && nuxt.options.builder === '@nuxt/vite-builder'

  const assetsBaseURL = buildAssets
    ? joinURL(nuxt.options.app.buildAssetsDir, options.prefix || 'fonts')
    : options.prefix || '/_fonts'

  const context: NormalizeFontDataContext = {
    dev: nuxt.options.dev,
    renderedFontURLs: new Map(),
    assetsBaseURL,
    resolveAssetURL: buildAssets ? file => assetEmitter.getStore()?.(file) : undefined,
    baseURL: nuxt.options.runtimeConfig.app.baseURL || nuxt.options.app.baseURL,
    root: nuxt.options.rootDir,
  }
  nuxt.hook('modules:done', () => nuxt.callHook('fonts:public-asset-context', context))

  async function readFont(filename: string, font: RenderedFont) {
    const key = 'data:fonts:' + filename
    // Use storage to cache the font data between requests
    let res = await storage.getItemRaw<Buffer>(key)
    if (!res) {
      if (font.subset) {
        await assertSubsetter(nuxt.options.rootDir, [font.url])
      }
      res = await readFontData(font, nuxt.options.rootDir)
      await storage.setItemRaw(key, res)
    }
    return res
  }

  // Register font proxy URL for development
  async function serveFont(request: Request) {
    const filename = new URL(request.url).pathname.split('/').pop()!
    const font = context.renderedFontURLs.get(filename)
    if (!font) {
      return new Response(null, { status: 404 })
    }
    const res = await readFont(filename, font)
    return new Response(new Uint8Array(res), {
      headers: {
        // Set immutable cache headers to prevent font flashes during development
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Content-Length': String(res.byteLength),
      },
    })
  }

  const devRoute = joinURL(nuxt.options.runtimeConfig.app.baseURL || nuxt.options.app.baseURL, context.assetsBaseURL)
  // Nitro serves the cache directory as a public asset directory in both dev and build, but
  // a dev server handler cannot be used for fonts: Nitro v3 runs the dev server in a worker,
  // where it drops inline function handlers and cannot read this module's state. So in dev we
  // download each rendered font into that directory instead, and Nitro serves it from there.
  if (nuxt.options.dev) {
    const set = context.renderedFontURLs.set.bind(context.renderedFontURLs)
    context.renderedFontURLs.set = (filename, font) => {
      const result = set(filename, font)
      pendingFontDownloads = flush().catch(error => logger.warn(`Failed to download fonts in development: ${error?.message || error}`))
      return result
    }
  }

  // the vite dev server answers requests for paths that look like static files itself, before
  // nitro serves its public assets, so fonts are served from here too. the plugin
  // is registered for every environment as `configureServer` is only called for plugins
  // that are not scoped to a single one
  addVitePlugin({
    name: 'nuxt-fonts-public-assets',
    async configureServer(server: ViteDevServer) {
      const handler = async (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => {
        try {
          const h3evt = createEvent(req, res)
          const response = await serveFont(toWebRequest(h3evt))
          if (response.status === 404) {
            return next(createError({ statusCode: 404 }))
          }
          await sendWebResponse(h3evt, response)
        }
        catch (error) {
          next(error)
        }
      }
      // the app base URL is not stripped from the request before vite middleware runs,
      // so requests arrive at the prefixed path when a base URL is configured
      for (const route of new Set([context.assetsBaseURL, devRoute])) {
        server.middlewares.use(route, handler)
      }
    },
  })

  if (nuxt.options.dev) {
    extendRouteRules(joinURL(context.assetsBaseURL, '**'), {
      cache: {
        maxAge: ONE_YEAR_IN_SECONDS,
      },
    })
  }

  nuxt.options.nitro.publicAssets ||= []
  const cacheDir = join(nuxt.options.buildDir, 'cache', 'fonts')

  const publicURLs = new Map<string, string>()
  const emitted = new Set<string>()
  const toFileName = (file: string) => withoutLeadingSlash(joinURL(assetsBaseURL, file))

  await fsp.mkdir(cacheDir, { recursive: true })
  if (!nuxt.options.dev) {
    // each bundler environment transforms the same styles, so a font may already have been
    // downloaded by the time a later environment renders it again
    context.callback = (filename, url) => {
      const path = join(cacheDir, filename)
      if (!existsSync(path)) {
        writeFileSync(path, '')
      }
      emitted.add(toFileName(filename))
      publicURLs.set(url, joinURL('/', assetsBaseURL, filename))
    }
  }

  nuxt.options.nitro = defu(nuxt.options.nitro, {
    publicAssets: [{
      dir: cacheDir,
      maxAge: ONE_YEAR_IN_SECONDS,
      baseURL: context.assetsBaseURL,
    }],
    ignore: [`!${join(cacheDir, '**/*')}`],
    prerender: {
      ignore: [context.assetsBaseURL],
    },
  } satisfies NitroConfig)

  const downloaded = new Set<string>()
  let queue = Promise.resolve()
  const flush = () => {
    const pass = queue.then(downloadFonts)
    // a failed pass must not stop later passes from downloading fonts
    queue = pass.catch(() => {})
    return pass
  }

  // TODO: refactor to use nitro storage when it can be cached between builds
  async function downloadFonts() {
    const needsSubsetting = [...context.renderedFontURLs].filter(([filename, font]) => font.subset && !downloaded.has(filename))
    if (needsSubsetting.length > 0) {
      await assertSubsetter(nuxt.options.rootDir, needsSubsetting.map(([, font]) => font.url))
    }

    let banner = false
    const failures: { font: RenderedFont, error: Error }[] = []
    for (const [filename, font] of context.renderedFontURLs) {
      if (downloaded.has(filename)) {
        continue
      }
      const key = 'data:fonts:' + filename
      try {
        // Use storage to cache the font data between builds
        let res = await storage.getItemRaw<Buffer>(key)
        if (!res) {
          if (!banner) {
            banner = true
            logger.info('Downloading fonts...')
          }
          logger.log(styleText('gray', '  ├─ ' + font.url))
          res = await readFontData(font, nuxt.options.rootDir)
          await storage.setItemRaw(key, res)
        }
        await fsp.writeFile(join(cacheDir, filename), res)
        downloaded.add(filename)
      }
      catch (error) {
        // one font failing must not keep the others out of the cache
        failures.push({ font, error: error as Error })
      }
    }
    if (banner) {
      logger.success('Fonts downloaded and cached.')
    }
    if (failures.length > 0) {
      if (throwOnError) {
        throw failures[0]!.error
      }
      for (const { font, error } of failures) {
        logger.warn(`${error.message} This font will be missing from your build. Set \`fonts.throwOnError\` to \`true\` to fail the build instead. (${font.url})`)
      }
    }
  }

  if (!nuxt.options.dev) {
    // synchronous, so that no font is rendered between being checked and being removed
    const removeUnusedFonts = () => {
      for (const filename of readdirSync(cacheDir)) {
        if (!context.renderedFontURLs.has(filename)) {
          rmSync(join(cacheDir, filename), { recursive: true, force: true })
        }
      }
    }

    const flushBundle = () => {
      removeUnusedFonts()
      return flush()
    }

    // font URLs are only known once styles have been transformed, and the bundler output
    // must be complete before nitro copies public assets into the build output
    addVitePlugin({
      name: 'nuxt-fonts-download-assets',
      apply: 'build',
      closeBundle: flushBundle,
    })
    nuxt.hook('webpack:compiled', flushBundle)
    nuxt.hook('rspack:compiled', flushBundle)
    nuxt.hook('nitro:init', (nitro) => {
      // Nitro v3 replaces `rollup:before` with `build:config`; its compat shim warns
      // and is skipped entirely for the `rspack` and `bun` builders
      if ((nitro.meta?.majorVersion ?? 2) >= 3) {
        nitro.hooks.hook('build:config' as 'rollup:before', flush)
      }
      else {
        nitro.hooks.hook('rollup:before', flush)
      }
    })
  }

  const placeholders = new Map<string, string>()

  const publicAssetDirs: Array<{ dir: string, baseURL?: string }> = []
  onPublicAssetDirs(nuxt, (dirs) => {
    publicAssetDirs.push(...dirs)
  })

  async function readEmittedFonts() {
    await flush()
    const sources = new Map<string, Buffer>()
    for (const fileName of emitted) {
      const filename = fileName.split('/').pop()!
      if (downloaded.has(filename)) {
        sources.set(fileName, await fsp.readFile(join(cacheDir, filename)))
      }
    }
    return sources
  }

  function resolvePublicFile(url: string) {
    const pathname = decodePath(parseURL(url).pathname)
    for (const dir of publicAssetDirs) {
      const path = withoutBase(pathname, dir.baseURL || '/')
      if (path === pathname && dir.baseURL && dir.baseURL !== '/') {
        continue
      }
      const candidate = join(dir.dir, path)
      const relativePath = relative(dir.dir, candidate)
      if (relativePath === '..' || relativePath.startsWith('../') || isAbsolute(relativePath)) {
        continue
      }
      if (existsSync(candidate)) {
        return candidate
      }
    }
  }

  function resolveFontDetails(font: ManualFontDetails | ProviderFontDetails): ResolvedFontDetails {
    const base = context.baseURL || '/'
    const files = new Map<string, ResolvedFontFile>()
    const fonts = font.fonts.map(face => ({
      ...face,
      src: face.src.map((source) => {
        if (!('url' in source)) {
          return source
        }
        const resolved = resolvePlaceholder(source.url, base, placeholders)
        const filename = resolved.split('/').pop()!
        const rendered = source.originalURL ? context.renderedFontURLs.get(filename) : undefined
        if (rendered) {
          const url = joinURL(base, assetsBaseURL, filename)
          files.set(url, { url, readFont: () => readFont(filename, rendered) })
          return { ...source, url }
        }
        if (hasProtocol(resolved, { acceptRelative: true })) {
          return source
        }
        const url = joinURL(base, resolved)
        const path = resolvePublicFile(resolved)
        if (path) {
          files.set(url, { url, readFont: () => fsp.readFile(path) })
        }
        return { ...source, url }
      }),
    }))
    return { ...font, fonts, files: [...files.values()] }
  }

  return {
    normalizeFontData: normalizeFontData.bind(null, context),
    resolveFontDetails,
    buildAssets: buildAssets
      ? {
        emitted,
        publicURLs,
        placeholders,
        fileName: (file: string) => {
          const fileName = toFileName(file)
          emitted.add(fileName)
          return fileName
        },
        readFonts: hasNitroServer() ? undefined : readEmittedFonts,
      } satisfies BuildAssetStrategy
      : undefined,
  }
}

async function readFontData({ url, init, subset, variationAxes }: RenderedFont, rootDir: string) {
  const data = url.startsWith('file://')
    ? await fsp.readFile(fileURLToPath(url))
    : await downloadFont(url, { init })

  return subset ? await subsetFont(data, subset, url, rootDir, variationAxes) : data
}

const ONE_YEAR_IN_SECONDS = 60 * 60 * 24 * 365
