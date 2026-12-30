import assert from 'node:assert/strict'
import test from 'node:test'
import { infoPlist, launchAgent } from '../../mac/cli/app.mjs'

test('PR31 generated app and LaunchAgent configuration retain interactive background scheduling', () => {
  const app = infoPlist()
  const agent = launchAgent({ program: '/Users/test/Applications/Bruma.app/Contents/MacOS/Bruma.app', log: '/Users/test/Library/Logs/bruma.log' })
  assert.match(app, /<key>NSAppSleepDisabled<\/key>\s*<true\s*\/>/, 'Installed app should opt out of App Nap')
  assert.match(app, /<key>LSUIElement<\/key>\s*<true\s*\/>/, 'App should remain a menu-bar application')
  assert.match(agent, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/, 'LaunchAgent should preserve interactive scheduling')
  assert.match(agent, /<key>RunAtLoad<\/key>\s*<true\s*\/>/)
  assert.equal((app.match(/<key>NSAppSleepDisabled<\/key>/g) ?? []).length, 1, 'Conflicting App Nap declarations must not be emitted')
})
