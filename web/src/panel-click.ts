// What a click on a right-pane button changes. A task open over the pane closes first, so the button shows its pane
// (Tasks shows the list). With no task over it, the open pane's button hides the pane.

export interface PanelState {
  side: string
  sideShut?: boolean
  task: string | null
}

export interface Patch {
  side?: string
  sideShut: boolean
  task?: string | null
  inboxCard?: null
}

export function panelClick(ui: PanelState, id: string, covered: boolean): Patch {
  const inbox = id !== 'inbox' ? { inboxCard: null } : {}
  if (ui.side === id && !ui.sideShut && !covered) return { sideShut: true, inboxCard: null }
  return { side: id, sideShut: false, task: covered ? null : ui.task, ...inbox }
}
