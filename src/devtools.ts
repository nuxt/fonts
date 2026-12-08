import { pathToFileURL } from 'node:url'

import type { Nuxt } from '@nuxt/schema'
import type { DevframeDefinition } from 'devframe'
import { resolveModulePath } from 'exsolve'
import { joinURL } from 'ufo'

import { logger } from './logger.ts'

const DEVTOOLS_ID = 'nuxt-fonts'
const DEVTOOLS_TITLE = 'Fonts'
const DEVTOOLS_ICON = 'carbon:text-font'

interface DevtoolsReadyContext {
  install: (definition: DevframeDefinition, options?: { dock?: Record<string, unknown> }) => unknown
}

interface LegacyCustomTab {
  name: string
  title: string
  icon: string
  view: { type: 'iframe', src: string }
}

type Hook = <T extends unknown[]>(name: string, fn: (...args: T) => unknown) => void

/**
 * `devframe` only serves the Fonts tab in Nuxt DevTools v3; DevTools v4 brings its own. It is
 * an optional peer dependency because it depends on h3 v2, so as a dependency it gave every
 * Nuxt 4 (h3 v1) project a second copy of h3. Like `subset-font`, it is resolved from the
 * user's project first, so that it is found however their package manager lays out
 * `node_modules`.
 */
function resolveDevframe(rootDir: string) {
  return resolveModulePath('devframe/initiate', {
    from: [pathToFileURL(rootDir + '/'), import.meta.url],
    try: true,
  })
}

/** Nuxt DevTools v4 exposes the Vite DevTools context on `nuxt.devtools`; v3 does not. */
function isViteDevtools(nuxt: Nuxt) {
  const devtools = (nuxt as Nuxt & { devtools?: object }).devtools
  return !!devtools && 'devtoolsKit' in devtools
}

export async function setupDevtools(nuxt: Nuxt) {
  const { createFontlessDevframe } = await import('fontless/devtools')
  const { definition, exposeFont, exposeUsage, exposeWarning } = createFontlessDevframe({
    id: DEVTOOLS_ID,
    name: DEVTOOLS_TITLE,
    icon: DEVTOOLS_ICON,
    reportsUsage: true,
    ui: {
      primaryColor: '#00dc82',
      familiesOption: 'fonts.families',
      docsURL: 'https://nuxt.com/modules/fonts',
    },
  })

  const hook = nuxt.hook as Hook

  hook('devtools:ready', (ctx: DevtoolsReadyContext) => ctx.install(definition, {
    dock: { groupId: 'nuxt', category: 'modules' },
  }))

  let legacyDevtools = false
  hook('devtools:initialized', () => {
    legacyDevtools = !isViteDevtools(nuxt)
  })

  // Loaded once, and only for DevTools v3: projects on v4 never need the package. Both the tab
  // and its middleware wait for the load, so a `devframe` that fails to load shows no tab.
  let devframe: Promise<typeof import('devframe/initiate').initDevframe | undefined> | undefined
  function loadDevframe() {
    return devframe ??= (async () => {
      const path = resolveDevframe(nuxt.options.rootDir)
      if (!path) {
        logger.warn('The Fonts tab in Nuxt DevTools v3 needs the `devframe` package, so it is not shown. Add `devframe` to your dev dependencies to see it, or update to Nuxt DevTools v4, which does not need it.')
        return undefined
      }
      try {
        const { initDevframe }: typeof import('devframe/initiate') = await import(pathToFileURL(path).href)
        return initDevframe
      }
      catch (error) {
        // e.g. `devframe` installed but `h3` pinned to v1: the tab is not worth the dev server
        logger.warn('The Fonts tab in Nuxt DevTools v3 could not load `devframe`, so it is not shown.', error)
        return undefined
      }
    })()
  }

  const base = joinURL(nuxt.options.app.baseURL || '/', `/__${DEVTOOLS_ID}/`)

  hook('devtools:customTabs', async (tabs: LegacyCustomTab[]) => {
    if (legacyDevtools && await loadDevframe()) {
      tabs.push({ name: DEVTOOLS_ID, title: DEVTOOLS_TITLE, icon: DEVTOOLS_ICON, view: { type: 'iframe', src: base } })
    }
  })

  let instance: { close: () => Promise<void> } | undefined
  nuxt.hook('close', () => instance?.close())
  nuxt.hook('vite:serverCreated', async (server, { isClient }) => {
    if (!isClient || !legacyDevtools) {
      return
    }
    const initDevframe = await loadDevframe()
    if (!initDevframe) {
      return
    }
    await instance?.close()
    const created = initDevframe(definition, { base: '/', ws: false, auth: false })
    server.middlewares.use(base, created.nodeMiddleware)
    instance = created
  })

  return { exposeFont, exposeUsage, exposeWarning }
}
