/** settings.mjs 的类型：Mac 上你自己的设置（executor.json 里的几项）。 */
export interface EvaluationModel { env: string; model: string }
export interface LocalSettings { projects: string; owners: string[]; exclude: string[]; production: string[]; evaluate: EvaluationModel[]; evaluationBox: string; confirmPaths: string[] }
export function settingsFile(home: string): string
export function parseSettings(raw: unknown, home?: string): LocalSettings
export function localSettings(home?: string): LocalSettings
export function ownedBy(origin: string | null | undefined, owners: string[]): boolean
export function excluded(dir: string, settings: { projects: string; exclude: string[] }): boolean
