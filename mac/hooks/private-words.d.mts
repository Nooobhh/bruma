/** private-words.mjs 的类型：推送前查私有词。 */
export interface Hit { word: string; line: string }
export interface PushHit extends Hit { commit: string; where: string }
export function wordsFile(home?: string): string
export const MARKER: string
export function hookScript(node: string, script: string): string
export function readWords(home?: string): string[] | null
export function findWords(words: string[], text: string | null | undefined): Hit[]
export function scanPush(git: (args: string[]) => string, remote: string, input: string, words: string[]): PushHit[]
export function report(hits: PushHit[], file?: string): string
