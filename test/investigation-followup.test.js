import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorizesInvestigationEdit, investigationFollowup } from '../server/workflow-intent.js';

function check(expected, requests) {
  for (const text of requests) {
    assert.equal(investigationFollowup(text), expected, text);
    assert.equal(authorizesInvestigationEdit(text), expected === 'edit', text);
  }
}

test('явная правка после исследования допускает короткий ответ, путь и несколько инструкций', () => {
  check('edit', [
    'теперь поправь', 'ок, исправь это', 'Да, исправь это', 'Пожалуйста, теперь поправь код.',
    'Теперь поправь формат даты в README.md', 'ОК, поправь `sample/README.md`',
    'Исправь формат даты в README.md. Добавь тест.', 'Исправь формат даты в README.md\nСохрани API',
    'Исправь формат даты в README.md, не меняй API', 'Внеси правки в код.', 'Сделай правку в README.md',
    'Now fix the date in README.md', 'Please fix the date in README.md',
  ]);
});

test('выводы, объяснение и прямой запрет правок оставляют исследование на чтении', () => {
  check('read', [
    'Только объясни, как исправить', 'Только объяснение', 'Сделай выводы', 'Сделай краткий отчёт в чате',
    'Сделай выводы, ничего не меняй', 'Сделай выводы без изменений', 'Сделай список, не меняй файлы',
    'Сделай краткий отчёт в чате, не меняй код. https://tracker.example.invalid/issue/DEMO-71',
    'Не меняй', 'Не меняй этот файл', 'Код не трогай', 'Исправь опечатку в ответе', 'Only explain, do not edit files',
  ]);
});

test('только неоднозначное действие или конфликт с запретом требуют выбора', () => {
  check('ask', [
    'Сделай это', 'Теперь внеси изменения', 'Ок, сделай', 'Примени это', 'Сделай как предложил', 'Сделай что-нибудь',
    'Не меняй файлы. Теперь исправь README.md', 'Исправь README.md, но ничего не меняй',
    'Исправь README.md, не меняй README.md', 'Только чтение и исправь код',
    'Не меняй код, а теперь поправь', 'Только объясни. Исправь формат даты в README.md',
  ]);
});

test('вопрос, продолжение, пример и чужой текст не инициируют переход или уточнение', () => {
  const paste = '[[harness-paste:s_chat:' + 'a'.repeat(36) + ':' + 'b'.repeat(64) + ']]';
  check(null, [
    '', 'да', 'ок', 'Продолжай', 'статус', '/fix README.md', 'Почему дата неверная?', 'Исправь формат даты?',
    '«Теперь поправь»', '> Исправь README.md', 'Пример:\nНе меняй файлы. Исправь README.md',
    'Сделай «теперь поправь»', 'Исправь файл. Это цитата.', 'Исправь https://tracker.example.invalid/issue/DEMO-71',
    'Исправь файл.\nЭто пример команды для справки.', 'Fix the code. This is a quote.',
    '```text\nок, исправь это\n```', '~~~\nТеперь поправь', 'да\r\n\r\nВложения:\r\n1. Исправь README.md',
    paste, 'испр' + paste + 'авь файл',
  ]);
});
