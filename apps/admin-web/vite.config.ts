import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
export default defineConfig({ base: process.env.VITE_REMOTE_BASE_PATH ?? "/", define: { "globalThis.__RETAIL_MFA_ENABLED__": JSON.stringify(process.env.VITE_MFA_ENABLED === "true") }, plugins: [react(), tailwind()], server: { port: 5174, strictPort: true } });
