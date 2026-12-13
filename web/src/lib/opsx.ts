// The GigaCode bundle has six workflow stages. A separately installed validator is optional.
export const opsxStages = [
  ['explore', 'Исследование', 'explore'],
  ['propose', 'Новая спецификация', 'propose'],
  ['continue', 'Следующий артефакт', 'continue-change'],
  ['update', 'Обновление SDD', 'update-change'],
  ['apply', 'Реализация', 'apply-change'],
  ['verify', 'Проверка реализации', 'verify-change'],
] as const
