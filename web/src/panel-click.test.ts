import { expect, test } from 'bun:test'
import { panelClick } from './panel-click.ts'

// Right-pane buttons with a task open over the pane (covered) and without.
const ui = (over: object) => ({ side: 'tasks', sideShut: false, task: 'T-1', ...over })

test('a pane button closes the open task and shows its pane', () => {
  for (const id of ['artifacts', 'inbox', 'needs', 'files', 'changes']) {
    const p = panelClick(ui({}), id, true)
    expect(p.task).toBeNull()
    expect(p.side).toBe(id)
    expect(p.sideShut).toBe(false)
  }
})

test('Tasks with a task open shows the task list instead of hiding the pane', () => {
  const p = panelClick(ui({ side: 'tasks' }), 'tasks', true)
  expect(p.task).toBeNull()
  expect(p.side).toBe('tasks')
  expect(p.sideShut).toBe(false)
})

test('the open pane with no task over it still hides on a second click', () => {
  expect(panelClick(ui({ task: null, side: 'artifacts' }), 'artifacts', false).sideShut).toBe(true)
})

test('a task in the middle stays open when a pane button is clicked', () => {
  expect(panelClick(ui({ side: 'tasks', sideShut: true }), 'artifacts', false).task).toBe('T-1')
})
