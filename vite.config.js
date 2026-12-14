import { resolve } from 'path';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    // The path tracer uses modern JS (top-level await, WebGPU APIs).
    target: 'es2022',
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        ar: resolve(__dirname, 'ar.html'),
        render: resolve(__dirname, 'render.html')
      }
    }
  },
  worker: {
    // The BVH builder worker is an ES module.
    format: 'es'
  },
  optimizeDeps: {
    // Keep the worker's `new URL(..., import.meta.url)` intact in dev mode.
    exclude: ['three-mesh-bvh', 'three-gpu-pathtracer', 'oidn-webgpu']
  }
});
