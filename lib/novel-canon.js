'use strict';

// 世界规则 / 正典事件：几乎是纯转发。
//
// 为什么单独一个模块：这段只有 45 行，却夹在 2800 行的 handlers-misc 正中。
// 它的语义很清楚——「表是缓存，设定文件是真相源，改完立刻物化」，
// 任何人要动这条链路都得先越过两千行无关代码。抽出来之后，
// 这一段可以单独读、单独测，也不会被批量生成的改动牵连。

const { one } = require('./db');
const longform = require('./longform-memory');

function requireBook(bookId) {
  if (!bookId) throw new Error('缺少 bookId');
  const book = one(`SELECT id FROM books WHERE id=?`, bookId);
  if (!book) throw new Error('作品不存在');
  return bookId;
}

function getWorldRules({ bookId } = {}) {
  return { rules: longform.listWorldRules(requireBook(bookId)) };
}

function saveWorldRule(args = {}) {
  const bookId = requireBook(args.bookId);
  longform.upsertWorldRule(bookId, args);
  longform.materializeWorldRules(bookId);
  return { ok: true, rules: longform.listWorldRules(bookId) };
}

function deleteWorldRule(args = {}) {
  const bookId = requireBook(args.bookId);
  longform.deleteWorldRule(bookId, args.ruleKey);
  longform.materializeWorldRules(bookId);
  return { ok: true, rules: longform.listWorldRules(bookId) };
}

function getCanonEvents({ bookId } = {}) {
  return { events: longform.listCanonEvents(requireBook(bookId)) };
}

function saveCanonEvent(args = {}) {
  const bookId = requireBook(args.bookId);
  longform.upsertCanonEvent(bookId, args);
  longform.materializeCanonEvents(bookId);
  return { ok: true, events: longform.listCanonEvents(bookId) };
}

function deleteCanonEvent(args = {}) {
  const bookId = requireBook(args.bookId);
  longform.deleteCanonEvent(bookId, args.eventKey);
  longform.materializeCanonEvents(bookId);
  return { ok: true, events: longform.listCanonEvents(bookId) };
}

module.exports = {
  requireBook,
  getWorldRules, saveWorldRule, deleteWorldRule,
  getCanonEvents, saveCanonEvent, deleteCanonEvent,
};
