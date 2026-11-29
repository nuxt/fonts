import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { $fetch, setup } from '@nuxt/test-utils'

await setup({
  rootDir: fileURLToPath(new URL('./fixtures/no-global-font-faces', import.meta.url)),
})

describe('a global family that generates no font faces', () => {
  it('does not emit a global stylesheet', async () => {
    const html = await $fetch<string>('/')

    expect(html).toMatch(/<style>[^<]*\.parent/)
    expect(html).not.toMatch(/<link[^>]+rel="stylesheet"/)
  })
})
