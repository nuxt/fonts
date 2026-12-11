import { fileURLToPath, pathToFileURL } from 'node:url'
import fsp from 'node:fs/promises'

import type { Nitro, NitroOptions } from 'nitropack'
import type { Nuxt } from '@nuxt/schema'
import { describe, expect, it, vi } from 'vitest'
import { dirname, join } from 'pathe'
import { createUnifont } from 'unifont'

import { setupLocalProvider } from '../../src/providers/local.ts'
import type { LocalProviderOptions } from '../../src/providers/local.ts'

const mockWarn = vi.hoisted(() => vi.fn())
vi.mock('../../src/logger.ts', () => ({
  logger: { warn: mockWarn },
}))

describe('local font provider', () => {
  it('should scan for font files', async () => {
    const cleanup = await createFixture('scanning', [
      'font.ttf',
      'font.woff',
      'font.woff2',
      'font.eot',
      'font.otf',
      'font.txt',
    ].flatMap(l => [`public/${l}`, `layer/public/${l}`]))
    const provider = await setupFixture(['scanning/public', 'scanning/layer/public'])
    const faces = await provider.resolveFont('font', {
      weights: ['normal'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2', 'woff', 'ttf', 'otf', 'eot'],
    })
    expect(faces).toMatchInlineSnapshot(`
      {
        "fonts": [
          {
            "src": [
              {
                "format": "woff2",
                "originalURL": "file:///<fixtures>/scanning/public/font.woff2",
                "url": "/font.woff2",
              },
              {
                "format": "woff",
                "originalURL": "file:///<fixtures>/scanning/public/font.woff",
                "url": "/font.woff",
              },
              {
                "format": "truetype",
                "originalURL": "file:///<fixtures>/scanning/public/font.ttf",
                "url": "/font.ttf",
              },
              {
                "format": "opentype",
                "originalURL": "file:///<fixtures>/scanning/public/font.otf",
                "url": "/font.otf",
              },
              {
                "format": "embedded-opentype",
                "originalURL": "file:///<fixtures>/scanning/public/font.eot",
                "url": "/font.eot",
              },
            ],
            "style": "normal",
            "weight": "normal",
          },
        ],
        "provider": "local",
      }
    `)
    await cleanup()
  })

  it('should only scan the public directories of layers', async () => {
    const cleanup = await createFixture('module-assets', [
      'public/Barlow-700-normal.woff',
      '.nuxt/cache/og-image/static-fonts/Barlow-400-normal.woff',
    ])
    const provider = await setupFixture(['module-assets/public'], {
      modulePublicAssets: [{ dir: join(fixturePath, 'module-assets/.nuxt/cache/og-image/static-fonts'), baseURL: '/_og-static-fonts', maxAge: 1 }],
    })
    const fonts = await provider.resolveFont('Barlow', {
      weights: ['400 700'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2', 'woff'],
    }).then(r => r.fonts)
    expect(fonts).toMatchObject([{ weight: '700', src: [{ url: '/Barlow-700-normal.woff' }] }])
    await cleanup()
  })

  it('should resolve fonts scanned after the provider is initialised', async () => {
    const cleanup = await createFixture('init-before-scan', ['public/MyFont-400.woff2'])
    const { provider, initNitro } = createNuxtFixture()
    const unifont = await createUnifont([provider()])
    expect(await unifont.getFontProperties('MyFont')).toBeUndefined()

    await initNitro(['init-before-scan/public'])
    expect(await unifont.resolveFont('MyFont', {
      weights: ['400'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toMatchObject([{ weight: '400', src: [{ url: '/MyFont-400.woff2' }] }])

    await cleanup()
  })

  it('should resolve correct font weights, subsets and styles', async () => {
    const cleanup = await createFixture('resolve-weights', [
      'public/MyFont.woff',
      'public/MyFont-normal.woff2',
      'public/MyFont_bold.woff2',
      'public/MyFont_extra-light.woff2',
      'public/MyFont.700.eot',
      'public/MyFont.600-234987akd.woff2',
      'public/My-Font.200.woff2',
      'public/MyFontbold-latin.ttf',
      'public/MyFontbold-latin.woff',
    ])
    const provider = await setupFixture(['resolve-weights/public'])
    expect(await provider.resolveFont('MyFont', {
      weights: ['normal'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2', 'woff', 'ttf', 'otf', 'eot'],
    }).then(r => r.fonts)).toMatchInlineSnapshot(`
      [
        {
          "src": [
            {
              "format": "woff2",
              "originalURL": "file:///<fixtures>/resolve-weights/public/MyFont-normal.woff2",
              "url": "/MyFont-normal.woff2",
            },
            {
              "format": "woff",
              "originalURL": "file:///<fixtures>/resolve-weights/public/MyFont.woff",
              "url": "/MyFont.woff",
            },
          ],
          "style": "normal",
          "weight": "normal",
        },
      ]
    `)
    expect(await provider.resolveFont('MyFont', {
      weights: ['bold'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2', 'woff', 'ttf', 'otf', 'eot'],
    }).then(r => r.fonts)).toMatchInlineSnapshot(`
      [
        {
          "src": [
            {
              "format": "woff2",
              "originalURL": "file:///<fixtures>/resolve-weights/public/MyFont_bold.woff2",
              "url": "/MyFont_bold.woff2",
            },
            {
              "format": "woff",
              "originalURL": "file:///<fixtures>/resolve-weights/public/MyFontbold-latin.woff",
              "url": "/MyFontbold-latin.woff",
            },
            {
              "format": "truetype",
              "originalURL": "file:///<fixtures>/resolve-weights/public/MyFontbold-latin.ttf",
              "url": "/MyFontbold-latin.ttf",
            },
            {
              "format": "embedded-opentype",
              "originalURL": "file:///<fixtures>/resolve-weights/public/MyFont.700.eot",
              "url": "/MyFont.700.eot",
            },
          ],
          "style": "normal",
          "weight": "bold",
        },
      ]
    `)
    expect(await provider.resolveFont('MyFont', {
      weights: ['extra-light'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2', 'woff', 'ttf', 'otf', 'eot'],
    }).then(r => r.fonts)).toMatchInlineSnapshot(`
      [
        {
          "src": [
            {
              "format": "woff2",
              "originalURL": "file:///<fixtures>/resolve-weights/public/My-Font.200.woff2",
              "url": "/My-Font.200.woff2",
            },
            {
              "format": "woff2",
              "originalURL": "file:///<fixtures>/resolve-weights/public/MyFont_extra-light.woff2",
              "url": "/MyFont_extra-light.woff2",
            },
          ],
          "style": "normal",
          "weight": "extra-light",
        },
      ]
    `)
    await cleanup()
  })

  it('should resolve variable weight ranges declared in filenames', async () => {
    const cleanup = await createFixture('resolve-variable', [
      'public/Merriweather-400-700.ttf',
      'public/Satoshi-400-700.woff2',
      'public/Spaced-100 900.woff2',
      'public/Dotted.100-900.woff2',
    ])
    const provider = await setupFixture(['resolve-variable/public'])

    for (const family of ['Merriweather', 'Satoshi', 'Spaced', 'Dotted']) {
      const range = family === 'Merriweather' || family === 'Satoshi' ? '400 700' : '100 900'
      expect(await provider.resolveFont(family, {
        weights: [range],
        styles: ['normal'],
        subsets: ['latin'],
        formats: ['woff2', 'woff', 'ttf', 'otf', 'eot'],
      }).then(r => r.fonts), family).toMatchObject([{ weight: range }])
    }

    expect(await provider.resolveFont('Merriweather', {
      weights: ['400-700'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2', 'woff', 'ttf', 'otf', 'eot'],
    }).then(r => r.fonts)).toMatchInlineSnapshot(`
      [
        {
          "src": [
            {
              "format": "truetype",
              "originalURL": "file:///<fixtures>/resolve-variable/public/Merriweather-400-700.ttf",
              "url": "/Merriweather-400-700.ttf",
            },
          ],
          "style": "normal",
          "weight": "400-700",
        },
      ]
    `)

    expect(await provider.resolveFont('Satoshi', {
      weights: ['400'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2', 'woff', 'ttf', 'otf', 'eot'],
    }).then(r => r.fonts)).toMatchInlineSnapshot(`
      [
        {
          "src": [
            {
              "format": "woff2",
              "originalURL": "file:///<fixtures>/resolve-variable/public/Satoshi-400-700.woff2",
              "url": "/Satoshi-400-700.woff2",
            },
          ],
          "style": "normal",
          "weight": "400",
        },
      ]
    `)

    expect(await provider.resolveFont('Satoshi', {
      weights: ['900'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2', 'woff', 'ttf', 'otf', 'eot'],
    }).then(r => r.fonts)).toMatchInlineSnapshot(`[]`)

    await cleanup()
  })

  it('should not treat a trailing non-weight number as a variable range', async () => {
    const cleanup = await createFixture('resolve-variable-ambiguous', [
      'public/MyFont-100.woff2',
      'public/MyFont-300-234987akd.woff2',
      'public/Big-1100-9000.woff2',
      'public/Descending-900-100.woff2',
    ])
    const provider = await setupFixture(['resolve-variable-ambiguous/public'])

    expect(await provider.resolveFont('MyFont', {
      weights: ['thin'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toMatchObject([{ weight: 'thin', src: [{ url: '/MyFont-100.woff2' }] }])

    expect(await provider.resolveFont('MyFont', {
      weights: ['light'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toMatchObject([{ weight: 'light', src: [{ url: '/MyFont-300-234987akd.woff2' }] }])

    expect(await provider.resolveFont('Big', {
      weights: ['100 900'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toMatchInlineSnapshot(`[]`)

    expect(await provider.resolveFont('Descending', {
      weights: ['100 900'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toMatchInlineSnapshot(`
      [
        {
          "src": [
            {
              "format": "woff2",
              "originalURL": "file:///<fixtures>/resolve-variable-ambiguous/public/Descending-900-100.woff2",
              "url": "/Descending-900-100.woff2",
            },
          ],
          "style": "normal",
          "weight": "900",
        },
      ]
    `)

    expect(await provider.resolveFont('Descending', {
      weights: ['900'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toMatchObject([{ weight: '900', src: [{ url: '/Descending-900-100.woff2' }] }])

    await cleanup()
  })

  it('should resolve variable fonts named without a weight range', async () => {
    const cleanup = await createFixture('resolve-variable-keyword', [
      'public/Faro-Variable.woff2',
      'public/Inter-VF.woff2',
      'public/RobotoVariable.woff2',
      'public/CalSansVF.woff2',
    ])
    const provider = await setupFixture(['resolve-variable-keyword/public'])

    for (const [family, url] of [
      ['Faro Variable', '/Faro-Variable.woff2'],
      ['Faro', '/Faro-Variable.woff2'],
      ['Inter', '/Inter-VF.woff2'],
      ['RobotoVariable', '/RobotoVariable.woff2'],
      ['Roboto', '/RobotoVariable.woff2'],
      ['CalSansVF', '/CalSansVF.woff2'],
      ['CalSans', '/CalSansVF.woff2'],
    ] as const) {
      for (const weight of ['400', '700', '100 900']) {
        expect(await provider.resolveFont(family, {
          weights: [weight],
          styles: ['normal'],
          subsets: ['latin'],
          formats: ['woff2'],
        }).then(r => r.fonts), `${family} @ ${weight}`).toMatchObject([{ weight, src: [{ url }] }])
      }
    }

    await cleanup()
  })

  it('should scan known font packages without configuration', async () => {
    const cleanup = await createFixture('known-package', [
      'node_modules/geist/dist/fonts/geist-sans/Geist-Bold.woff2',
      'node_modules/cal-sans/fonts/webfonts/CalSans-SemiBold.woff2',
      'node_modules/allo-font/fonts/webfonts/AlloVariable.woff2',
      'node_modules/allo-font/fonts/webfonts/Allo-BoldOblique.woff2',
    ])
    const provider = await setupFixture([], { rootDir: join(fixturePath, 'known-package') })

    expect(await provider.resolveFont('Geist', {
      weights: ['bold'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts.map(f => f.src))).toEqual([[{
      format: 'woff2',
      url: pathToFileURL(join(fixturePath, 'known-package/node_modules/geist/dist/fonts/geist-sans/Geist-Bold.woff2')).href,
      contentHash: '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU',
    }]])

    expect(await provider.resolveFont('Cal Sans', {
      weights: ['600'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toHaveLength(1)

    expect(await provider.resolveFont('Allo', {
      weights: ['100 900'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toMatchObject([{
      weight: '100 900',
      style: 'normal',
      src: [{ url: pathToFileURL(join(fixturePath, 'known-package/node_modules/allo-font/fonts/webfonts/AlloVariable.woff2')).href }],
    }])

    expect(await provider.resolveFont('Allo', {
      weights: ['700'],
      styles: ['oblique'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toMatchObject([{
      weight: '700',
      style: 'oblique',
      src: [{ url: pathToFileURL(join(fixturePath, 'known-package/node_modules/allo-font/fonts/webfonts/Allo-BoldOblique.woff2')).href }],
    }])

    await cleanup()
  })

  it('should ignore known font packages that are not installed', async () => {
    const cleanup = await createFixture('no-package', ['public/MyFont-400.woff2'])
    const provider = await setupFixture(['no-package/public'], { rootDir: join(fixturePath, 'no-package') })

    expect(await provider.resolveFont('Geist', {
      weights: ['bold'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toEqual([])

    await cleanup()
  })

  it('should warn with the filenames it looked for when a local family cannot be resolved', async () => {
    const cleanup = await createFixture('warn-missing', ['public/something-else.woff2'])
    const provider = await setupFixture(['warn-missing/public'], {
      rootDir: fixturePath,
      fonts: { provider: 'local' },
    })
    mockWarn.mockClear()

    expect(await provider.resolveFont('Faro Variable', {
      weights: ['400'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toEqual([])

    expect(mockWarn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          "Could not find a local font file for \`Faro Variable\`. Looked for \`Faro-Variable[-<weight>][-<style>][-<subset>].[woff2|woff|ttf|otf|eot]\` within \`warn-missing/public\`, where \`<weight>\` is one of \`400\`, \`<style>\` one of \`normal\` and \`<subset>\` one of \`latin\`.",
        ],
      ]
    `)

    await cleanup()
  })

  it('should report the weights, styles and subsets it found for a family', async () => {
    const cleanup = await createFixture('properties', [
      'public/MyFont-bold.woff2',
      'public/MyFont-bold-italic.woff2',
      'public/MyFont-100-900.woff2',
      'public/MyFont-normal-cyrillic.woff2',
    ])
    const provider = await setupFixture(['properties/public'])

    const properties = await provider.getFontProperties('MyFont')
    expect(properties?.provider).toBe('local')
    expect(properties?.weights?.sort()).toEqual(['100 900', '400', '700'])
    expect(properties?.styles?.sort()).toEqual(['italic', 'normal'])
    expect(properties?.subsets?.sort()).toEqual(['cyrillic', 'latin'])
    expect(await provider.getFontProperties('Unknown Font')).toBeUndefined()

    await cleanup()
  })

  it('should normalise the casing of published metadata', async () => {
    const cleanup = await createFixture('metadata-casing', ['public/MyFont-Bold-Italic-Cyrillic.woff2'])
    const provider = await setupFixture(['metadata-casing/public'])

    expect(await provider.getFontProperties?.('MyFont')).toMatchObject({
      styles: ['italic'],
      subsets: ['cyrillic'],
    })

    await cleanup()
  })

  it('should report what a family publishes when the requested weight cannot be found', async () => {
    const cleanup = await createFixture('warn-available', ['public/MyFont-bold.woff2'])
    const provider = await setupFixture(['warn-available/public'], {
      rootDir: fixturePath,
      fonts: { provider: 'local' },
    })
    mockWarn.mockClear()

    expect(await provider.resolveFont('MyFont', {
      weights: ['300'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2'],
    }).then(r => r.fonts)).toEqual([])

    expect(mockWarn.mock.calls[0]![0]).toContain('Font files were found for this family, publishing weight `700`, style `normal` and subset `latin`.')

    await cleanup()
  })

  it('should scan additional directories, including within `node_modules`', async () => {
    const cleanup = await createFixture('npm-package', [
      'node_modules/geist/dist/fonts/Geist-Bold.woff2',
      'node_modules/geist/dist/fonts/Geist-Bold.ttf',
    ])
    const provider = await setupFixture([], {
      rootDir: join(fixturePath, 'npm-package'),
      providerOptions: { dirs: ['node_modules/geist/dist/fonts'] },
    })
    const fonts = await provider.resolveFont('Geist', {
      weights: ['bold'],
      styles: ['normal'],
      subsets: ['latin'],
      formats: ['woff2', 'woff', 'ttf', 'otf', 'eot'],
    }).then(r => r.fonts)

    expect(fonts).toHaveLength(1)
    expect(fonts[0]!.src.map(s => 'url' in s ? s.url : s)).toEqual([
      pathToFileURL(join(fixturePath, 'npm-package/node_modules/geist/dist/fonts/Geist-Bold.woff2')).href,
      pathToFileURL(join(fixturePath, 'npm-package/node_modules/geist/dist/fonts/Geist-Bold.ttf')).href,
    ])

    await cleanup()
  })

  it('should re-hash an emitted font after its file changes', async () => {
    const cleanup = await createFixture('watch-change', ['fonts/MyFont-400.woff2'])
    const rootDir = join(fixturePath, 'watch-change')
    const fontPath = join(rootDir, 'fonts/MyFont-400.woff2')
    await fsp.writeFile(fontPath, 'first')

    const { provider, initNitro, watchHooks } = createNuxtFixture({
      rootDir,
      srcDir: rootDir,
      providerOptions: { dirs: ['fonts'] },
    })
    await initNitro([])
    const unifont = await createUnifont([provider()])

    const resolveHash = async () => {
      const result = await unifont.resolveFont('MyFont', {
        weights: ['400'],
        styles: ['normal'],
        subsets: ['latin'],
        formats: ['woff2'],
      })
      return (result.fonts[0]!.src[0] as { contentHash?: string }).contentHash
    }

    const firstHash = await resolveHash()
    expect(firstHash).toBeDefined()

    await fsp.writeFile(fontPath, 'second')
    expect(await resolveHash()).toBe(firstHash)

    for (const watcher of watchHooks) {
      await watcher('change', 'fonts/MyFont-400.woff2')
    }
    expect(await resolveHash()).not.toBe(firstHash)

    await cleanup()
  })
})

/** test utilities */

const fixturePath = fileURLToPath(new URL('../../node_modules/.cache/test/fixtures', import.meta.url))
const fixtureURL = pathToFileURL(fixturePath).href

expect.addSnapshotSerializer({
  test: (value: unknown) => typeof value === 'string' && value.startsWith(fixtureURL),
  serialize: (value: string) => `"file:///<fixtures>${value.slice(fixtureURL.length)}"`,
})

async function createFixture(slug: string, files: string[]) {
  await fsp.rm(join(fixturePath, slug), { recursive: true, force: true })
  for (const file of files) {
    const path = join(fixturePath, slug, file)
    await fsp.mkdir(dirname(path), { recursive: true })
    await fsp.writeFile(path, '')
  }
  return () => fsp.rm(join(fixturePath, slug), { recursive: true, force: true })
}

interface FixtureOptions extends Record<string, unknown> {
  rootDir?: string
  providerOptions?: LocalProviderOptions
  /** Public asset directories registered by modules rather than by layers. */
  modulePublicAssets?: NitroOptions['publicAssets']
}

function createNuxtFixture(opts: FixtureOptions = {}) {
  const { providerOptions, modulePublicAssets = [], ...nuxtOptions } = opts
  const nitroInitHooks: Array<(nitro: Nitro) => unknown> = []
  const watchHooks: Array<(event: string, path: string) => unknown> = []
  const nuxt = {
    options: { ...nuxtOptions, rootDir: opts.rootDir || fixturePath, alias: {}, _layers: [] as Nuxt['options']['_layers'] },
    hook: (event: string, callback: unknown) => {
      if (event === 'nitro:init') {
        nitroInitHooks.push(callback as (nitro: Nitro) => unknown)
      }
      if (event === 'builder:watch') {
        watchHooks.push(callback as (event: string, path: string) => unknown)
      }
    },
  } as Partial<Nuxt> as Nuxt
  const provider = setupLocalProvider(nuxt, providerOptions)
  async function initNitro(publicDirs: string[]) {
    nuxt.options._layers = publicDirs.map((l) => {
      const root = dirname(join(fixturePath, l))
      return { cwd: root, config: { rootDir: root } } as Nuxt['options']['_layers'][number]
    })
    const nitro = {
      options: {
        publicAssets: [
          ...publicDirs.map(l => ({ dir: join(fixturePath, l), baseURL: '/', maxAge: 1 })),
          ...modulePublicAssets,
        ] satisfies NitroOptions['publicAssets'],
      },
    } as Partial<Nitro> as Nitro
    for (const callback of nitroInitHooks) {
      await callback(nitro)
    }
  }
  return { provider, initNitro, watchHooks }
}

async function setupFixture(publicAssetDirs: string[], opts: FixtureOptions = {}) {
  const { provider, initNitro } = createNuxtFixture(opts)
  await initNitro(publicAssetDirs)
  return createUnifont([provider()])
}
