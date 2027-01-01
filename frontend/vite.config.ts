import { defineConfig } from 'vite'
import tailwind from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  plugins: [tailwind()],
  server: {
    port: 5173, strictPort: true,
    fs: { allow: [fileURLToPath(new URL('../', import.meta.url))] },
    proxy: { '^/api(?:/|$)': 'http://localhost:3000' }
  }
})
