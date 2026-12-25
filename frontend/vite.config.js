import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        // The address the gateway listens on; `localhost` may resolve to ::1.
        target: 'http://127.0.0.1:3001',
        changeOrigin: true
      }
    }
  }
})
