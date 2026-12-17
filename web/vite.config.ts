import { testEndpointDefine } from '../shared/test-endpoints.ts';
import { withApiEnvironment } from '../shared/api-environment.ts';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, normalizePath } from 'vite';
import { storagePrefix } from './src/store/preferences.ts';
import { DEFAULT_OPENTV_PORT } from '../shared/ports.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = __dirname;
const apiDir = normalizePath(path.resolve(rootDir, 'src/api')) + '/';
const sharedDir = path.resolve(__dirname, '../shared');

const isTest = process.env.OPENTV_TEST_MODE === '1' || !!process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test';
const apiPort = process.env.OPENTV_PORT || process.env.PORT || DEFAULT_OPENTV_PORT;
const apiOrigin = `http://127.0.0.1:${apiPort}`;

export default defineConfig({
  root: rootDir,
  define: testEndpointDefine(process.env),
  base: '/',
  plugins: [
    react(),
    { name: 'opentv:api-environment', apply: 'serve', transformIndexHtml: withApiEnvironment },
    {
      name: 'opentv:theme-storage',
      transformIndexHtml: (html) => html.replace('__OPENTV_STORAGE_PREFIX__', storagePrefix),
    },
  ],
  resolve: {
    alias: {
      '@/data/examplePreviews': path.resolve(rootDir, 'src/data/standaloneExamplePreviews.ts'),
      // Standalone retains synchronous registration for the stage and project menu.
      '@/components/chrome/ProjectSwitcherEntry': path.resolve(rootDir, 'src/components/chrome/ProjectSwitcher.tsx'),
      '@/components/canvas/nodes/Stage3DEntry': path.resolve(rootDir, 'src/components/canvas/nodes/Stage3DNode.tsx'),
      '@shared': sharedDir,
      '@': path.resolve(rootDir, 'src'),
    },
  },
  optimizeDeps: {
    // Keep pure-ESM open-design-ui (including 100+ open-design-ui/icons/* subpaths) out of
    // Vite's dev pre-bundler so lazy routes never trigger repeated dep re-optimization / 504s.
    exclude: ['open-design-ui'],
    include: [
      'open-design-ui > @base-ui/react/menu',
      'open-design-ui > @base-ui/react/popover',
      'open-design-ui > @base-ui/react/slider',
      'open-design-ui > @base-ui/react/tabs',
    ],
  },
  server: {
    host: '127.0.0.1',
    port: isTest ? 0 : 5173,
    ...(isTest && { hmr: false, ws: false, watch: null }),
    strictPort: false,
    proxy: {
      '^/(?:api|mcp)(?:/|$)': {
        target: apiOrigin,
        changeOrigin: true,
        configure(proxy) {
          // Translate only requests from this Vite listener, including fallback ports.
          proxy.on('proxyReq', (outgoing, incoming) => {
            const { origin, host, referer } = incoming.headers;
            const port = incoming.socket.localPort;
            if (!port || (host !== '127.0.0.1:' + port && host !== 'localhost:' + port)) return;
            const uiOrigin = 'http://' + host;
            if (origin === uiOrigin) outgoing.setHeader('Origin', apiOrigin);
            if (origin === undefined && referer && URL.parse(referer)?.origin === uiOrigin) {
              outgoing.setHeader('Referer', apiOrigin + '/');
            }
          });
        },
      },
    },
  },
  build: {
    outDir: path.resolve(rootDir, 'dist'),
    emptyOutDir: true,
    sourcemap: process.env.OPENTV_DESKTOP_SOURCEMAPS === '1' ? 'hidden' : false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          // Keep Vite's preload helper in the eager React vendor chunk so lazy chunks
          // with internal dynamic imports (such as @powerformer/lens) never get eagerly preloaded.
          if (normalized.includes('vite/preload-helper')) {
            return 'vendor-react';
          }
          if (normalized.includes('/web/src/platform/') || normalized.endsWith('/shared/model-presets.ts')) {
            return 'model-catalog';
          }
          // Keep the store's framework-independent canvas code out of the entry bundle.
          if (
            normalized.endsWith('/shared/canvas-graph.ts') ||
            normalized.endsWith('/shared/canvas-ports.ts') ||
            normalized.endsWith('/web/src/store/canvasSaves.ts') ||
            // Keep discard confirmation available if the sidecar goes offline.
            normalized.endsWith('/web/src/store/discardCanvas.ts') ||
            normalized.endsWith('/web/src/store/writeCanvas.ts') ||
            normalized.endsWith('/web/src/store/reconcileCanvas.ts')
          ) {
            return 'canvas-core';
          }
          if (normalized.startsWith(apiDir)) {
            return 'opentv-api';
          }
          if (!normalized.includes('/node_modules/')) {
            return undefined;
          }
          if (
            normalized.includes('/node_modules/react/') ||
            normalized.includes('/node_modules/react-dom/') ||
            normalized.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react';
          }
          if (
            normalized.includes('/node_modules/react-router/') ||
            normalized.includes('/node_modules/react-router-dom/') ||
            normalized.includes('/node_modules/@remix-run/') ||
            normalized.includes('/node_modules/cookie/') ||
            normalized.includes('/node_modules/set-cookie-parser/')
          ) {
            return 'vendor-router';
          }
          if (
            normalized.includes('/node_modules/@xyflow/') ||
            normalized.includes('/node_modules/d3-') ||
            normalized.includes('/node_modules/internmap/') ||
            normalized.includes('/node_modules/delaunator/') ||
            normalized.includes('/node_modules/robust-predicates/')
          ) {
            return 'vendor-xyflow';
          }
          if (
            normalized.includes('/node_modules/zustand/') ||
            normalized.includes('/node_modules/use-sync-external-store/')
          ) {
            return 'vendor-state';
          }
          if (normalized.includes('/node_modules/open-design-ui/dist/icons/')) {
            return 'vendor-icons';
          }
          if (
            normalized.includes('/node_modules/open-design-ui/') ||
            normalized.includes('/node_modules/@base-ui/') ||
            normalized.includes('/node_modules/@floating-ui/')
          ) {
            return 'vendor-ui';
          }
          if (normalized.includes('/node_modules/three/examples/')) {
            return 'vendor-three-addons';
          }
          if (normalized.includes('/node_modules/three/build/three.core')) {
            return 'vendor-three-core';
          }
          if (normalized.includes('/node_modules/three/')) {
            return 'vendor-three';
          }
          if (
            normalized.includes('/node_modules/lexical/') ||
            normalized.includes('/node_modules/@lexical/')
          ) {
            return 'vendor-lexical';
          }
          if (
            normalized.includes('/node_modules/@powerformer/lens/') ||
            normalized.includes('/node_modules/@powerformer/tracert/') ||
            normalized.includes('/node_modules/web-vitals/')
          ) {
            return 'vendor-tracking';
          }
          return undefined;
        },
      },
    },
  },
});
