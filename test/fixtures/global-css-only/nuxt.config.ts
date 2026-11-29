export default defineNuxtConfig({
  modules: ['../../../src/module.ts'],
  features: {
    inlineStyles: false,
  },
  compatibilityDate: '2024-08-19',
  fonts: {
    families: [
      { name: 'CustomGlobal', global: true, src: '/custom-font.woff2' },
    ],
  },
})
