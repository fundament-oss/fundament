import { defineConfig, passthroughImageService } from 'astro/config';
import asciidoc from 'astro-asciidoc';
import { ShikiHighlighter } from './shiki-highlighter.js';
import { fileURLToPath } from 'node:url';
import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';
import { umamiScriptAttrs } from './src/analytics';
import linksValidator from './src/links-validator';
import sidebarMetaPlugin from './src/sidebar-meta-plugin';

export default defineConfig({
  // Use 'never' to prevent trailing slashes on URLs, see https://docs.astro.build/en/reference/configuration-reference/#trailingslash
  trailingSlash: 'never',

  // Disable Astro's built-in image optimization in favor of passthrough, see https://docs.astro.build/en/reference/errors/missing-sharp/
  image: {
    service: passthroughImageService(),
  },
  // No inline <style> elements and, with assetsInlineLimit below, no inlined
  // bundles: the Content-Security-Policy in nginx.conf allows scripts and styles
  // from this origin, and inline ones only by a hash listed there.
  build: {
    inlineStylesheets: 'never',
  },
  vite: {
    build: {
      assetsInlineLimit: 0,
    },
    css: {
      postcss: './postcss.config.mjs',
    },

    plugins: [tailwindcss()],

    server: {
      allowedHosts: ['docs.fundament.localhost'],
    },
  },
  integrations: [
    asciidoc({
      options: {
        safe: 'server',
        attributes: {
          'source-highlighter': 'shiki',
          'page-layout': fileURLToPath(
            new URL('src/layouts/StarlightAsciidoc.astro', import.meta.url)
          ),
          icons: 'font',
          'icon-set': 'fas', // Use the newer Font Awesome 5+ icon set instead of the deprecated 4 set, see https://docs.asciidoctor.org/pdf-converter/latest/icons/#font
        },
      },
      highlighters: [
        await ShikiHighlighter.create('shiki', {
          themes: ['solarized-light'],
          langs: ['javascript', 'bash', 'asciidoc'],
        }),
      ],
    }),
    starlight({
      title: 'Fundament Docs',
      // Page first, site last, with the middle dot the design guidelines name:
      // a browser full of tabs is read by its first words. Starlight's own
      // default is a pipe.
      titleDelimiter: '·',
      description:
        'Fundament documentation - Open-source platform for deploying and managing Kubernetes clusters with bare-metal provisioning',
      logo: {
        src: '/public/img/favicon.svg',
      },
      head: [
        {
          tag: 'link',
          attrs: {
            rel: 'icon',
            type: 'image/png',
            href: '/img/favicon-96x96.png',
            sizes: '96x96',
          },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'icon',
            type: 'image/svg+xml',
            href: '/img/favicon.svg',
          },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'shortcut icon',
            href: '/img/favicon.ico',
          },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'apple-touch-icon',
            sizes: '180x180',
            href: '/img/apple-touch-icon.png',
          },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'manifest',
            href: '/site.webmanifest',
          },
        },
        {
          tag: 'script',
          attrs: umamiScriptAttrs,
        },
      ],
      components: {
        PageTitle: './src/components/overrides/PageTitle.astro',
        // Adds the test-environment banner above the header.
        PageFrame: './src/components/overrides/PageFrame.astro',
        // Keep the theme choice in the cookie the other Fundament frontends
        // share, instead of Starlight's per-origin localStorage.
        ThemeProvider: './src/components/overrides/ThemeProvider.astro',
        ThemeSelect: './src/components/overrides/ThemeSelect.astro',
      },
      plugins: [sidebarMetaPlugin()],
      sidebar: [
        {
          label: 'User documentation',
          items: [{ autogenerate: { directory: 'docs/user' } }],
        },
        {
          label: 'Developer documentation',
          items: [{ autogenerate: { directory: 'docs/developer' } }],
        },
        {
          label: 'Fundament Update Notes',
          items: [{ autogenerate: { directory: 'funs' } }],
        },
        {
          label: 'Architecture Decision Records',
          items: [{ autogenerate: { directory: 'adr' } }],
        },
      ],
      customCss: [
        './src/styles/starlight-custom.css',
        // Icon fonts for Asciidoctor Font Icons
        '@fortawesome/fontawesome-free/css/fontawesome.css',
        '@fortawesome/fontawesome-free/css/solid.css',
      ],
    }),

    // Must come after starlight() so it sees the finished output. Set
    // DOCS_CHECK_EXTERNAL=1 to also verify http(s) links over the network.
    linksValidator({
      exclude: [
        // Local-dev URLs and the placeholder hostnames the architecture docs
        // use in examples: illustrations, not links anyone can follow.
        'https://*.localhost/**',
        'https://*.localhost:*/**',
        'https://*\\.fundament\\.io',
        'https://*.fundament.io/**',
      ],
    }),
  ],
});
