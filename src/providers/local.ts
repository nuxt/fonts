import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

import { glob } from 'tinyglobby'
import { join, extname, relative, resolve } from 'pathe'
import { filename } from 'pathe/utils'
import { anyOf, createRegExp, not, wordBoundary } from 'magic-regexp'
import { defineFontProvider } from 'unifont'
import { hasProtocol, withLeadingSlash, withTrailingSlash } from 'ufo'
import { getLayerDirectories } from '@nuxt/kit'
import type { Nuxt } from '@nuxt/schema'
import type { FontFaceData, FontProperties, FontStyles, RemoteFontSource, ResolveFontResult } from 'unifont'

import { getFamilyOverride, parseFont } from 'fontless'
import type { ModuleOptions } from '../types.ts'
import { logger } from '../logger.ts'
import { onPublicAssetDirs } from '../nitro.ts'
import { weightNames } from '../utils.ts'
import { resolvePackageDir } from './resolve.ts'

export interface LocalProviderOptions {
  /**
   * Additional directories to scan for font files, in addition to your `public/` directories.
   *
   * Relative paths are resolved from your project root, which means fonts distributed within an
   * npm package can be used, for example `node_modules/geist/dist/fonts/geist-sans`.
   *
   * Fonts found in these directories are emitted as build assets rather than served from
   * `public/`.
   */
  dirs?: string[]
  /**
   * npm packages to scan for font files, in addition to the packages that are scanned
   * automatically when installed. Packages that are not installed are ignored.
   */
  packages?: string[]
}

/**
 * Packages whose fonts the `npm` provider cannot resolve, or cannot resolve from disk: `geist`
 * ships no stylesheet for it to read, and `cal-sans` and `allo-font` are only detected there when
 * they are a declared dependency of the project root, resolving to CDN URLs rather than the
 * installed files. Scanned automatically when installed, so that fonts distributed this way need
 * no configuration.
 */
const knownFontPackages = [
  'geist',
  'cal-sans',
  'allo-font',
]

/**
 * Register the Nuxt hooks that scan for local font files, and create the `local` provider
 * resolving fonts from them. Must be called during module setup.
 */
export function setupLocalProvider(nuxt: Nuxt, options: LocalProviderOptions = {}) {
  const providerContext = {
    rootPaths: [] as string[],
    registry: {} as Record<string, string[]>,
    /** What each registered file publishes, keyed by family slug and then by path. */
    published: {} as Record<string, Map<string, PublishedProperties>>,
    emittedPaths: new Set<string>(),
    /** Content hashes of emitted fonts, keyed by absolute path, so names change when files do. */
    contentHashes: new Map<string, string>(),
    /** Bumped when a file changes, so a read that was already in flight is not written back. */
    contentHashVersions: new Map<string, number>(),
  }

  async function hashFile(path: string) {
    const cached = providerContext.contentHashes.get(path)
    if (cached) {
      return cached
    }
    const version = providerContext.contentHashVersions.get(path) ?? 0
    const hash = createHash('sha256').update(await readFile(path)).digest('base64url')
    if ((providerContext.contentHashVersions.get(path) ?? 0) === version) {
      providerContext.contentHashes.set(path, hash)
    }
    return hash
  }

  function invalidateContentHash(path: string) {
    providerContext.contentHashes.delete(path)
    providerContext.contentHashVersions.set(path, (providerContext.contentHashVersions.get(path) ?? 0) + 1)
  }

  function registerFont(path: string) {
    const { slugs, families, ...published } = parseFontFile(path)
    for (const slug of slugs) {
      providerContext.registry[slug] ||= []
      providerContext.registry[slug]!.push(path)
    }
    for (const family of families) {
      providerContext.published[family] ||= new Map()
      providerContext.published[family]!.set(path, published)
    }
  }

  function unregisterFont(path: string) {
    const { slugs, families } = parseFontFile(path)
    for (const slug of slugs) {
      providerContext.registry[slug] ||= []
      providerContext.registry[slug] = providerContext.registry[slug]!.filter(p => p !== path)
    }
    for (const family of families) {
      providerContext.published[family]?.delete(path)
    }
  }

  function publishedProperties(fontFamily: string): FontProperties | undefined {
    const published = providerContext.published[fontFamilyToSlug(fontFamily)]
    if (!published || published.size === 0) {
      return
    }
    const weights = new Set<string>()
    const styles = new Set<FontStyles>()
    const subsets = new Set<string>()
    for (const { weight, style, subset } of published.values()) {
      weights.add(weight)
      styles.add(style)
      subsets.add(subset)
    }
    return { weights: [...weights], styles: [...styles], subsets: [...subsets] }
  }

  function isExplicitlyLocal(fontFamily: string) {
    const options = (nuxt.options as { fonts?: ModuleOptions } | undefined)?.fonts
    if (!options) {
      return false
    }
    const family = getFamilyOverride(options.families, fontFamily)
    return (family && 'provider' in family ? family.provider : options.provider) === 'local'
  }

  const extensionPriority = ['.woff2', '.woff', '.ttf', '.otf', '.eot']
  function lookupFont(family: string, suffixes: Array<string | number>): ResolvedFontFile[] {
    const slug = [fontFamilyToSlug(family), ...suffixes].join('-')
    const paths = providerContext.registry[slug]
    if (!paths || paths.length === 0) {
      return []
    }

    const fonts = new Map<string, ResolvedFontFile>()
    for (const path of paths) {
      const base = providerContext.rootPaths.find(root => path.startsWith(root))
      const url = base
        ? withLeadingSlash(relative(base, path))
        : providerContext.emittedPaths.has(path) ? pathToFileURL(path).href : path
      if (!fonts.has(url)) {
        fonts.set(url, { url, path })
      }
    }

    return [...fonts.values()].sort((a, b) => {
      const extA = extname(a.url)
      const extB = extname(b.url)

      return extensionPriority.indexOf(extA) - extensionPriority.indexOf(extB)
    })
  }

  // TODO: rework when providers can respond with font metric data
  // Scan for font files in the `public/` directories of each layer, but not in public assets
  // that other modules register for their own use
  onPublicAssetDirs(nuxt, async (publicAssets) => {
    const publicDirs = new Set(getLayerDirectories(nuxt).map(dirs => dirs.public))
    for (const assetsDir of publicAssets) {
      if (!publicDirs.has(withTrailingSlash(assetsDir.dir))) {
        continue
      }
      const possibleFontFiles = await glob(['**/*.{ttf,woff,woff2,eot,otf}'], {
        absolute: true,
        cwd: assetsDir.dir,
      })
      providerContext.rootPaths.push(withTrailingSlash(assetsDir.dir))
      for (const file of possibleFontFiles) {
        registerFont(file.replace(assetsDir.dir, join(assetsDir.dir, assetsDir.baseURL || '/')))
      }
    }

    const dirs = [...options.dirs || []]

    for (const name of [...knownFontPackages, ...options.packages || []]) {
      const dir = resolvePackageDir(name, nuxt.options.rootDir)
      if (dir) {
        dirs.push(dir)
      }
    }

    for (const dir of dirs) {
      const cwd = resolve(nuxt.options.rootDir, dir)
      const files = await glob(['**/*.{ttf,woff,woff2,eot,otf}'], { absolute: true, cwd })
      for (const file of files) {
        providerContext.emittedPaths.add(file)
        registerFont(file)
      }
    }

    // Sort rootPaths so we resolve to most specific path first
    providerContext.rootPaths = providerContext.rootPaths.sort((a, b) => b.length - a.length)
  })

  // Update registry when files change
  nuxt.hook('builder:watch', (event, relativePath) => {
    relativePath = relative(nuxt.options.srcDir, resolve(nuxt.options.srcDir, relativePath))
    const path = resolve(nuxt.options.srcDir, relativePath)
    if (event === 'add' && isFontFile(path)) {
      registerFont(path)
    }
    if (event === 'unlink' && isFontFile(path)) {
      unregisterFont(path)
      invalidateContentHash(path)
    }
    if (event === 'change' && isFontFile(path)) {
      invalidateContentHash(path)
    }
  })

  return defineFontProvider('local', () => ({
    getFontProperties(fontFamily) {
      return publishedProperties(fontFamily)
    },

    async resolveFont(fontFamily, options): Promise<ResolveFontResult | undefined> {
      const fonts: FontFaceData[] = []

      // Resolve font files for each combination of weight, style and subset
      for (const weight of options.weights) {
        for (const style of options.styles) {
          for (const subset of options.subsets) {
            for (const candidate of weightCandidates(weight)) {
              const resolved = lookupFont(fontFamily, [normaliseWeight(candidate), style, subset])
              if (resolved.length === 0) {
                continue
              }
              fonts.push({
                src: await Promise.all(resolved.map(file => toFontSource(file, hashFile))),
                weight: candidate,
                style,
              })
              // A file covering the whole requested range makes its endpoints redundant
              if (candidate === weight) {
                break
              }
            }
          }
        }
      }

      if (fonts.length > 0) {
        return {
          fonts,
        }
      }

      if (isExplicitlyLocal(fontFamily)) {
        const base = fontFamily.replace(/\s+/g, '-')
        const dirs = providerContext.rootPaths.map(root => relative(nuxt.options?.rootDir || '', root) || root)
        const list = (values: Array<string | number>) => values.map(value => `\`${value}\``).join(', ')
        const published = publishedProperties(fontFamily)
        logger.warn([
          `Could not find a local font file for \`${fontFamily}\`.`,
          ` Looked for \`${base}[-<weight>][-<style>][-<subset>].[${extensionPriority.map(ext => ext.slice(1)).join('|')}]\``,
          dirs.length > 0 ? ` within ${dirs.map(dir => `\`${dir}\``).join(', ')}` : '',
          `, where \`<weight>\` is one of ${list(options.weights)}`,
          `, \`<style>\` one of ${list(options.styles)}`,
          ` and \`<subset>\` one of ${list(options.subsets)}.`,
          published
            ? ` Font files were found for this family, publishing ${describe('weight', published.weights)}, ${describe('style', published.styles)} and ${describe('subset', published.subsets)}.`
            : '',
        ].join(''))
      }
    },
  }))
}

interface ResolvedFontFile {
  /** The URL the font is served from, or a `file:` URL for fonts emitted as build assets. */
  url: string
  /** Absolute path of the font file on disk. */
  path: string
}

/**
 * Build a font source for a scanned file, recording the file's location on disk as
 * `originalURL` so that font metrics can be read from it.
 *
 * Fonts served from a public directory keep their public URL, which is not a location
 * anything can read metrics from at build time. `originalURL` is only set for those, as
 * an absolute path in a source that is hashed into an emitted asset filename would make
 * the filename differ between machines.
 *
 * Fonts emitted as build assets are tagged with a hash of their contents, which `fontless`
 * includes in the filename it emits them under, so replacing a file changes its URL.
 */
async function toFontSource({ url, path }: ResolvedFontFile, getContentHash?: (path: string) => Promise<string>) {
  const source = parseFont(url)
  if ('url' in source) {
    if (!hasProtocol(source.url)) {
      source.originalURL = pathToFileURL(path).href
    }
    else if (getContentHash) {
      const hashed = source as RemoteFontSource & { contentHash: string }
      hashed.contentHash = await getContentHash(path)
    }
  }
  return source
}

function describe(label: string, values: string[] = []) {
  return `${label}${values.length === 1 ? '' : 's'} ${values.map(value => `\`${value}\``).join(', ')}`
}

const FONT_RE = /\.(?:ttf|woff|woff2|eot|otf)(?:\?[^.]+)?$/
const NON_WORD_RE = /\W+/g

export const isFontFile = (id: string) => FONT_RE.test(id)

// TODO: support without hyphen
// TODO: support reading font metrics
const weightMap: Record<string, string> = {
  100: 'thin',
  200: 'extra-light',
  300: 'light',
  400: 'normal',
  500: 'medium',
  600: 'semi-bold',
  700: 'bold',
  800: 'extra-bold',
  900: 'black',
}

const numericWeights = Object.keys(weightMap).map(Number)

/**
 * Variable weight ranges in filenames, e.g. `MyFont-100 900.woff2`, `MyFont-100-900.woff2`
 * or `MyFont.100-900.woff2`. Both bounds must be recognised CSS weights (multiples of 100
 * between 100 and 900), so `MyFont-300-234987akd.woff2` is still read as a single `300`
 * weight.
 */
const WEIGHT_RANGE_RE = /(?<!\d)(?<min>[1-9]00)[\s._-](?<max>[1-9]00)(?!\d)/

function matchWeightRange(value: string) {
  const match = value.match(WEIGHT_RANGE_RE)
  if (!match || Number(match.groups!.min) >= Number(match.groups!.max)) {
    return
  }
  return match
}

const VARIABLE_RE = /(?:^|[\W_])(?:variable|vf)(?:$|[\W_])/i
/** A variable marker appended to a camel-cased family name, e.g. `InterVariable` or `CalSansVF`. */
const CAMEL_VARIABLE_RE = /(?<=\p{Ll})(?:Variable|VF)(?=[\W_]*$)/u

/**
 * Names a filename can use for a weight, longest first so that `extrabold` wins over `bold`.
 * `normal` and `regular` are left out: they are the default weight and are more often part of
 * a family name than a weight marker.
 */
const weightFileNames = Object.keys(weightNames)
  .filter(name => name !== 'normal' && name !== 'regular')
  .sort((a, b) => b.length - a.length)

const weights = [...Object.keys(weightMap), ...weightFileNames]
const WEIGHT_RE = createRegExp(anyOf(...new Set(weights)).groupedAs('weight').after(not.digit).before(not.digit.or(wordBoundary)), ['i'])

const styles = ['italic', 'oblique'] as const
const STYLE_RE = createRegExp(anyOf(...styles).groupedAs('style').before(not.wordChar.or(wordBoundary)), ['i'])

const subsets = [
  'cyrillic-ext',
  'cyrillic',
  'greek-ext',
  'greek',
  'vietnamese',
  'latin-ext',
  'latin',
] as const
const SUBSET_RE = createRegExp(anyOf(...subsets).groupedAs('subset').before(not.wordChar.or(wordBoundary)), ['i'])

/**
 * Every weight key a variable font covering `min` to `max` should answer to: each named weight
 * within the range, plus every sub-range a user might declare in their config.
 */
function variableWeightKeys(min: number, max: number) {
  const covered = numericWeights.filter(weight => weight >= min && weight <= max)
  const keys = covered.map(weight => weightMap[weight]!)
  for (const from of covered) {
    for (const to of covered) {
      if (from < to) {
        keys.push(`${from}-${to}`)
      }
    }
  }
  return keys
}

interface PublishedProperties {
  /** A discrete weight (`'400'`) or a variable range (`'100 900'`). */
  weight: string
  style: FontStyles
  subset: string
}

interface ParsedFontFile extends PublishedProperties {
  /** Registry keys the file answers to. */
  slugs: string[]
  /** Family slugs the file could belong to. */
  families: string[]
}

function parseFontFile(path: string): ParsedFontFile {
  let name = filename(path) || path

  const range = matchWeightRange(name)
  const weight = range ? undefined : name.match(WEIGHT_RE)?.groups?.weight || 'normal'
  const style = name.match(STYLE_RE)?.groups?.style || 'normal'
  const subset = name.match(SUBSET_RE)?.groups?.subset || 'latin'

  for (const slug of [range?.[0], weight, style, subset]) {
    if (slug) {
      name = name.replace(slug, '')
    }
  }

  const isVariable = VARIABLE_RE.test(name) || CAMEL_VARIABLE_RE.test(name)
  const weightKeys = range
    ? variableWeightKeys(Number(range.groups!.min), Number(range.groups!.max))
    : isVariable
      ? variableWeightKeys(100, 900)
      : [normaliseWeight(weight!)]

  const slugs = new Set<string>()
  const families = new Set<string>()

  for (const slug of [name.replace(/\.\w*$/, ''), name.replace(/[._-]\w*$/, ''), name.replace(CAMEL_VARIABLE_RE, '')]) {
    const family = fontFamilyToSlug(slug.replace(/[\W_]+$/, ''))
    families.add(family)
    for (const weightKey of weightKeys) {
      slugs.add([
        family,
        weightKey,
        style,
        subset,
      ].join('-').toLowerCase())
    }
  }

  return {
    slugs: [...slugs],
    families: [...families],
    weight: publishedWeight(range, isVariable, weight),
    style: style.toLowerCase() as FontStyles,
    subset: subset.toLowerCase(),
  }
}

/**
 * The weight a file publishes, as a discrete CSS weight or a variable range. A file whose name
 * marks it as variable without bounding the range is assumed to cover every weight.
 */
function publishedWeight(range: RegExpMatchArray | undefined, isVariable: boolean, weight: string | undefined) {
  if (range) {
    return `${range.groups!.min} ${range.groups!.max}`
  }
  if (isVariable) {
    return '100 900'
  }
  const name = (weight || 'normal').toLowerCase()
  return String(weightNames[name] ?? name)
}

function fontFamilyToSlug(family: string) {
  return family.toLowerCase().replace(NON_WORD_RE, '')
}

/**
 * The weights to look for a file under, in order, when a family is requested at `weight`.
 *
 * A requested variable range is served by a file covering the whole range where one exists,
 * and otherwise by static files at the range's endpoints, matching how remote providers fall
 * back for families that publish no variable font.
 */
function weightCandidates(weight: string | number): Array<string | number> {
  const range = matchWeightRange(String(weight))
  if (!range) {
    return [weight]
  }
  return [weight, range.groups!.min!, range.groups!.max!]
}

function normaliseWeight(weight: string | number) {
  const range = matchWeightRange(String(weight))
  if (range) {
    return `${range.groups!.min}-${range.groups!.max}`
  }
  const name = String(weight).toLowerCase()
  return weightMap[weightNames[name] ?? weight] || name
}
