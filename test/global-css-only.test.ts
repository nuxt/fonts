import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { $fetch, setup } from '@nuxt/test-utils'

import { extractFontFaces } from './utils.ts'

await setup({
  rootDir: fileURLToPath(new URL('./fixtures/global-css-only', import.meta.url)),
})

describe('projects whose only global stylesheet is the module\'s own', () => {
  it('emits the stylesheet with the font faces of global families', async () => {
    const html = await $fetch<string>('/')
    const stylesheets = Array.from(html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g), m => m[1]!)
    expect(stylesheets).toHaveLength(1)
    const css = await $fetch<string>(stylesheets[0]!)

    expect(extractFontFaces('CustomGlobal', css)).toMatchInlineSnapshot(`
      [
        "@font-face{font-display:swap;font-family:CustomGlobal;src:url(../custom-font.woff2) format(woff2)}",
      ]
    `)
  })
})
