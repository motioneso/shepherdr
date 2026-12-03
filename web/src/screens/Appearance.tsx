// Settings › Appearance: System (the device's own light or dark), Light or Dark. It is the web app's own look, kept on
// this device only; the Herdr window keeps following Herdr's theme.
import { Tab, Tabs } from '../ui.tsx'
import { APPEARANCES, setAppearance, useAppearance, type Appearance } from '../theme.ts'

export const APPEARANCE_ABOUT = 'The web app’s look on this device. System follows the device’s own light or dark. The Herdr window keeps its own theme.'
const WORDS: Record<Appearance, string> = { system: 'System', light: 'Light', dark: 'Dark' }

export function AppearancePage({ phone }: { phone: boolean }) {
  const now = useAppearance()
  return (
    <div className={phone ? 'px-4' : undefined}>
      <Tabs label="Appearance" className="flex! w-full max-w-[420px]">
        {APPEARANCES.map((a) => (
          <Tab key={a} fill on={a === now} onClick={() => a !== now && setAppearance(a)}>
            {WORDS[a]}
          </Tab>
        ))}
      </Tabs>
    </div>
  )
}
