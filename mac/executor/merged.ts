import { DeliveryError } from './delivery-config.ts'

export class EvaluationMergeConflict extends DeliveryError {}

/** 调用方只传专用的分离检出。合成的提交留在本机，不移动任何分支。 */
export async function mergedHead(git: (args: string[]) => Promise<string>, base: string, head: string): Promise<string> {
  await git(['checkout', '--detach', '--force', base])
  try { await git(['merge', '--no-edit', '--no-commit', head]) }
  catch (error) {
    if ((await git(['ls-files', '-u'])).trim()) throw new EvaluationMergeConflict('与最新默认分支有冲突，请解决后推送')
    throw error
  }
  const tree = (await git(['write-tree'])).trim()
  const synthetic = (await git(['-c', 'user.name=Bruma evaluator', '-c', 'user.email=bruma@localhost', 'commit-tree', tree, '-p', base, '-p', head, '-m', 'test: check merged head'])).trim()
  await git(['checkout', '--detach', synthetic])
  return synthetic
}
