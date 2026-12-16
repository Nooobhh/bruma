import { defineConfig } from 'vitest/config'

// 核心域的测试用 vitest 跑；boxci、拦截、同步这些 .mjs 的测试仍是 node --test（test/**/*.test.mjs）。
export default defineConfig({ test: { include: ['test/**/*.spec.ts'] } })
