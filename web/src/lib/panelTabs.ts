export type PanelTab = 'files' | 'changes' | 'verdicts' | 'history' | 'overview'

export function resolvePanelTab(preferred: PanelTab | undefined, available: PanelTab[], hasOverview: boolean): PanelTab {
  if (preferred === 'verdicts' && available.includes('overview')) return 'overview'
  if (preferred) return available.includes(preferred) ? preferred : 'changes'
  return hasOverview && available.includes('overview') ? 'overview' : 'changes'
}
