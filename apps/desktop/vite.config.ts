import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The engine is the WebView2 of Windows, which keeps itself up to date.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { target: 'esnext', chunkSizeWarningLimit: 1500 },
});
