export default defineNuxtConfig({
  modules: ['../../../src/module.ts'],
  compatibilityDate: '2024-08-19',
  fonts: {
    families: [
      { name: 'MyFont', provider: 'none', global: true },
    ],
  },
})
