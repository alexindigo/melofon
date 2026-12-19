import solid from '@solidjs/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  plugins: [
    solid({ compiler: 'native', hot: false, solid: { delegateEvents: false } }),
  ],
  build: {
    outDir: 'dist',
    assetsDir: '_ui/assets',
    manifest: 'manifest.json',
    emptyOutDir: true,
    assetsInlineLimit: 0,
  },
});
