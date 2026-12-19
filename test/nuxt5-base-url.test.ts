import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import { setup, $fetch } from '@nuxt/test-utils'

const nuxtVersion: string = createRequire(new URL('../playgrounds/nuxt5/package.json', import.meta.url))('nuxt/package.json').version
const isNuxt5 = Number.parseInt(nuxtVersion, 10) >= 5

await setup({
  rootDir: fileURLToPath(new URL('../playgrounds/nuxt5', import.meta.url)),
  env: {
    NUXT_APP_BASE_URL: '/foo',
  },
})

describe('nuxt 5 custom base URL', () => {
  // nitro v3 does not apply `app.baseURL` to server routing, so the app is served at `/`
  const test = isNuxt5 ? it.fails : it
  test('serves the app under the base URL', async () => {
    const html = await $fetch<string>('/foo/providers/bunny')
    expect(html).toContain('Abel')
  })
})
