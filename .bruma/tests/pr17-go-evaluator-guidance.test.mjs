import assert from 'node:assert/strict'
import test from 'node:test'
import { EVALUATOR_SYSTEM } from '../../mac/executor/evaluator.ts'

test('PR17 evaluator explains Go test identity execution constraints and assertion output', () => {
  const prompt = EVALUATOR_SYSTEM
  assert.match(prompt, /Go[\s\S]*top-level\s+TestXxx/i)
  assert.match(prompt, /\*_test\.go/)
  assert.match(prompt, /cases\[\]\.name[\s\S]{0,100}match[\s\S]{0,80}function name/i)
  assert.match(prompt, /never a subtest path/i)
  assert.match(prompt, /\/\/go:build/)
  assert.match(prompt, /\/\/ \+build/)
  assert.match(prompt, /t\.SkipNow/)
  assert.match(prompt, /got\/want/i)
})
