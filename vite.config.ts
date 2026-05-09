import { defineConfig } from 'vite'
import { tanstackConfig } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { viteTsConfigPaths } from 'vite-tsconfig-paths'

export default defineConfig({
  plugins: [
    tanstackConfig(),
    react(),
    viteTsConfigPaths(),
  ],
})
