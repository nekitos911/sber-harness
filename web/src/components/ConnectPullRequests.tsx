import { GitPullRequest } from 'lucide-react'
import { openPrSettings } from '../lib/pr'
import { Button } from './ui'

export function ConnectPullRequests() {
  return (
    <section className="pr-connect">
      <GitPullRequest aria-hidden />
      <h2>Подключите пулл-реквесты</h2>
      <p>Следите за ревью и вливанием веток ваших задач в одном списке.</p>
      <Button variant="primary" onClick={openPrSettings}>Открыть настройки</Button>
    </section>
  )
}
