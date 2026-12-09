import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const bottom = (on: On) => {
  on('agent.register', () => ({ value: { agent: 'swarm:worker' } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__swarm__${e.name}` } }))
  on('command.register', () => ({ value: { command: 'swarm' } }))
  on('agent.limits', () => ({ value: { concurrent: 20, depth: 3, isBackgroundEnabled: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  mock.clock(on, { now: 1_000_000 })
  mock.store(on)
}

test('facts written to the brain are read back, deduped by key, stronger one kept', async ($, on) => {
  bottom(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  const wrote = await $.tool.call({
    tool: 'mcp__swarm__brain_write',
    facts: [
      { k: 'Auth Flow', v: 'login goes through src/auth/session.ts', c: 3 },
      { k: 'db-schema', v: 'tables in prisma/schema.prisma', c: 2 },
    ],
  })
  expect(wrote.deny).toBeUndefined()
  expect(String(wrote.result)).toContain('stored 2')

  // A weaker fact under the same key does not replace a verified one.
  await $.tool.call({
    tool: 'mcp__swarm__brain_write',
    facts: [{ k: 'auth-flow', v: 'probably in middleware', c: 1 }],
  })

  const all = await $.tool.call({ tool: 'mcp__swarm__brain_read' })
  const text = String(all.result)
  expect(text).toContain('2 facts')
  expect(text).toContain('auth-flow (c3): login goes through src/auth/session.ts')
  expect(text).not.toContain('middleware')

  const some = await $.tool.call({ tool: 'mcp__swarm__brain_read', query: 'prisma' })
  expect(String(some.result)).toContain('db-schema')
  expect(String(some.result)).not.toContain('auth-flow')
})

test('/swarm with no task prints help with the worker count; /swarm brain lists facts', async ($, on) => {
  bottom(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  const help = await $.command.run({ command: 'swarm', args: '' } as never)
  expect(help.text).toContain('workers now')
  expect(help.text).toContain('/swarm <task>')

  await $.tool.call({ tool: 'mcp__swarm__brain_write', facts: [{ k: 'entry', v: 'main.ts boots the app', c: 2 }] })
  const brain = await $.command.run({ command: 'swarm', args: 'brain' } as never)
  expect(brain.text).toContain('1 facts')
  expect(brain.text).toContain('entry (c2)')

  const forgot = await $.command.run({ command: 'swarm', args: 'forget' } as never)
  expect(forgot.text).toContain('cleared')
  const empty = await $.command.run({ command: 'swarm', args: 'brain' } as never)
  expect(empty.text).toContain('0 facts')
})

test('the pane draws before any run, on every surface', async ($, on) => {
  bottom(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({
      plugin: 'swarm',
      surface,
      component: 'Pane',
      requestId: 'swarm',
      props: { title: 'Swarm', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
    })
    expect(await ui.find({ type: 'Text', text: /No run yet/ })).toBeDefined()
    await ui.unmount()
  }
})
