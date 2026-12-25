import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';

// 后端在 4318 端口（pocketagent serve）
// 这些路径全部转发到后端
const backendPaths = [
  '/ingest', '/webhook', '/retry', '/events', '/tasks', '/threads',
  '/models', '/model', '/usage', '/persona', '/memories',
  '/todos', '/goals', '/logs', '/schedules', '/sessions', '/sync',
  '/approvals', '/briefing', '/proactive', '/connection', '/providers',
  '/vaults', '/mcp', '/fs', '/upload-doc', '/health',
];

export default defineConfig({
  plugins: [solid()],
  server: {
    port: 5432,
    proxy: Object.fromEntries(
      backendPaths.map((p) => [
        p,
        { target: 'http://127.0.0.1:4318', changeOrigin: true },
      ]),
    ),
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    sourcemap: false,
    minify: 'esbuild',
  },
});
