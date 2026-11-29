import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { $fetch, setup } from '@nuxt/test-utils'

await setup({
  rootDir: fileURLToPath(new URL('./fixtures/no-global-css', import.meta.url)),
})

describe('projects without web fonts', () => {
  it('does not emit a global stylesheet', async () => {
    const html = await $fetch<string>('/')

    expect(html).toMatch(/<style>[^<]*\.parent/)
    expect(html).not.toMatch(/<link[^>]+rel="stylesheet"/)
  })
})
