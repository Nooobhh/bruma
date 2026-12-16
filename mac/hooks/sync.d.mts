/** sync.mjs 的类型：执行方（TypeScript）只用到认开发项目这一条，和同步 hook 用同一份规则。 */
export function projectOf(root: string, settings: { projects: string; owners: string[]; exclude: string[] }, origin: string | null | undefined): { name: string; path: string } | null
