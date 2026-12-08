import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const CLOUDFLARE_MAX_ASSET_BYTES = 24 * 1024 * 1024; // Strictly under Cloudflare Pages 25 MiB limit

/**
 * Strips oversized ONNX Runtime .wasm binaries from Rollup/Rolldown output bundles
 * so deployment artifacts never exceed Cloudflare Pages' 25 MiB single-file limit.
 * Runtime loads and caches the matching WASM binary from jsDelivr CDN.
 */
function excludeOversizedOrtWasm(): Plugin {
  return {
    name: 'exclude-oversized-ort-wasm',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const [fileName, item] of Object.entries(bundle)) {
        if (item.type !== 'asset') continue;
        const byteSize =
          typeof item.source === 'string'
            ? Buffer.byteLength(item.source, 'utf8')
            : item.source.byteLength;

        if (/ort-wasm.*\.wasm$/i.test(fileName) || /\.onnx$/i.test(fileName) || byteSize >= CLOUDFLARE_MAX_ASSET_BYTES) {
          delete bundle[fileName];
        }
      }
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    excludeOversizedOrtWasm(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'pwa-icon.svg', 'pwa-192x192.png', 'pwa-512x512.png'],
      manifest: {
        name: 'F2R – Field-to-Record',
        short_name: 'F2R',
        description: 'Offline paramedic voice-to-record medication logger with cryptographic audit trail',
        theme_color: '#0E7C86',
        background_color: '#F7FAFC',
        display: 'standalone',
        orientation: 'portrait',
        icons: [
          {
            src: 'pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
        globIgnores: ['**/ort-wasm*.wasm', '**/*.onnx'],
        runtimeCaching: [
          {
            urlPattern:
              /^https:\/\/cdn\.jsdelivr\.net\/npm\/(?:onnxruntime-web|@xenova\/transformers|@huggingface\/transformers)@.*\/dist\/.*\.(?:wasm|mjs|js)$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'f2r-onnx-wasm-runtime-v1',
              expiration: {
                maxEntries: 12,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
      },
    }),
  ],
  preview: {
    allowedHosts: true,
    host: true,
    port: 4173,
  },
  server: {
    allowedHosts: true,
  },
  worker: {
    format: 'es',
    plugins: () => [excludeOversizedOrtWasm()],
  },
});
