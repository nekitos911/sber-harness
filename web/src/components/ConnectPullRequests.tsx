import { GitPullRequest } from 'lucide-react'
import { openPrSettings } from '../lib/pr'
import { Button } from './ui'

export function ConnectPullRequests() {
  return (
    <section className="pr-connect">
      <GitPullRequest aria-hidden />
      <h2>Подключите пулл-реквесты</h2>
      <p>Укажите сервис Git в настройках, чтобы видеть свои PR и запросы на ревью.</p>
      <Button variant="primary" onClick={openPrSettings}>Настроить подключение</Button>
    </section>
  )
}
